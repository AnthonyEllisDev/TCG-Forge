/*
 * Top bar, card setup, insert tools, view toolbar and status bar wiring.
 */

import { $, $$, activatable, el, isHex, on, setDisabled, slugify, toHex } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { api } from '../core/api.js';
import { assets } from '../core/assets.js';
import { CARD_PRESETS, state, presetSize } from '../core/state.js';
import { editor } from '../core/editor.js';
import { history } from '../core/history.js';
import {
  exportImage,
  newProject,
  openProjectData,
  openProjectPath,
  projectTarget,
  saveProject,
  wouldReplace,
} from '../core/project.js';
import { cardList, exportCards, matchingCards } from '../core/cards.js';
import { isRendering } from '../core/batch.js';
import { bleedPixels } from '../core/bleed.js';

const MAX_BLEED_MM = 10;
import { confirmDialog, openModal, promptDialog, toast } from './dialogs.js';

export function initToolbar() {
  bindActions();
  bindInsert();
  bindCardSetup();
  bindViewToolbar();
  bindStatus();
}

/* ------------------------------------------------------------- actions -- */

function bindActions() {
  on(document, 'click', async (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;

    switch (action) {
      case 'new-project': return handleNew();
      case 'open-project': return openProjectDialog();
      case 'save-project': return handleSave();
      case 'save-project-as': return handleSaveAs();
      case 'undo': return history.undo();
      case 'redo': return history.redo();
      case 'export': return openExportDialog();
      case 'shortcuts': return openShortcuts();
      default: break;
    }
  });

  on($('#projectName'), 'change', commitProjectName);
}

/**
 * Take the name box's text into the project. The box only reports on
 * `change`, which fires when it loses focus, so a save started from the
 * keyboard while the caret is still in it has to take the name itself — or
 * the file goes out under the name the box had before.
 */
function commitProjectName() {
  const input = $('#projectName');
  if (!input) return;
  const name = input.value.trim() || 'Untitled Card';
  if (name === state.project.name) return;
  state.project.name = name;
  state.setDirty(true);
}

async function handleNew() {
  if (state.dirty) {
    const go = await confirmDialog({
      title: 'Start a new card?',
      message: 'The current card has unsaved changes.',
      confirmLabel: 'Discard and start new',
      danger: true,
    });
    if (!go) return;
  }
  await newProject({});
  toast('New card ready.', 'ok');
}

/** Ask before a save lands on a file that belongs to another project. */
async function mayReplace(target) {
  if (!(await wouldReplace(target))) return true;
  return confirmDialog({
    title: 'Replace an existing project?',
    message: `${target} already holds another project. Saving replaces it; the file it replaces is kept once as a .bak beside it.`,
    confirmLabel: 'Replace',
    danger: true,
  });
}

export async function handleSave() {
  commitProjectName();
  try {
    const { opened } = state.project;
    const path = state.project.path || projectTarget();
    if (!state.project.path && !(await mayReplace(path))) return;
    // The answer was about this project, and this file.
    if (state.project.opened !== opened) return;
    const res = await saveProject({ path });
    toast(res.saved === 'workspace' ? `Saved to ${res.path}` : 'Downloaded project file.', 'ok');
  } catch (err) {
    toast(`Save failed: ${err.message}`, 'err');
  }
}

async function handleSaveAs() {
  const name = await promptDialog({
    title: 'Save project as',
    label: 'Project name',
    value: state.project.name,
    confirmLabel: 'Save',
    hint: api.online ? 'Saved into workspace/projects as a .json file.' : 'Downloaded to your browser downloads folder.',
  });
  if (!name) return;
  const { opened } = state.project;
  try {
    if (!(await mayReplace(projectTarget(name)))) return;
    if (state.project.opened !== opened) return;
    const res = await saveProject({ name, path: null });
    $('#projectName').value = state.project.name;
    toast(res.saved === 'workspace' ? `Saved to ${res.path}` : 'Downloaded project file.', 'ok');
  } catch (err) {
    toast(`Save failed: ${err.message}`, 'err');
  }
}

export async function openProjectDialog() {
  // Ctrl+O can arrive while the name is still being typed.
  commitProjectName();
  // New and "load template" both ask first; opening a project replaces the
  // canvas just as completely, and used to do it without a word.
  if (state.dirty) {
    const go = await confirmDialog({
      title: 'Open another project?',
      message: 'The current card has unsaved changes. Opening a project replaces it.',
      confirmLabel: 'Discard and open',
      danger: true,
    });
    if (!go) return;
  }

  const body = el('div', { class: 'stack' });
  const list = el('div', { class: 'list' });
  body.append(list);

  // The question above was asked before the file was read. Until the project
  // is open the dialog stays up, or the card could be edited again meanwhile
  // and the edit replaced without a word.
  let opening = false;
  const openWith = async (read, failed) => {
    if (opening) return;
    opening = true;
    try {
      const { name, missingArt } = await read();
      $('#projectName').value = state.project.name;
      close();
      toastOpened(name, missingArt);
    } catch (err) {
      toast(`${failed}: ${err.message}`, 'err');
    } finally {
      opening = false;
    }
  };

  const fileInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
  body.append(
    el('div', { class: 'btn-row' }, [
      el('button', { class: 'btn', text: 'Load from file…', onClick: () => fileInput.click() }),
      el('span', { class: 'hint', text: 'Project files are plain JSON — easy to diff and share.' }),
    ]),
    fileInput
  );

  on(fileInput, 'change', async () => {
    const file = fileInput.files?.[0];
    // Cleared, so the same file can be chosen again once it is put right.
    fileInput.value = '';
    if (!file) return;
    await openWith(async () => {
      const data = JSON.parse(await file.text());
      return { name: file.name, ...(await openProjectData(data)) };
    }, 'Could not open file');
  });

  const close = openModal({
    title: 'Open project',
    body,
    canClose: () => !opening || 'Opening the project — a moment.',
    buttons: [{ label: 'Close', onClick: (c) => c() }],
  });

  if (!api.online) {
    list.append(el('div', { class: 'grid-empty', text: 'Start the app with run.sh / run.bat to browse saved projects.' }));
    return;
  }

  try {
    const projects = await api.listProjects();
    if (!projects.length) {
      list.append(el('div', { class: 'grid-empty', text: 'No saved projects yet.' }));
      return;
    }
    for (const project of projects) {
      const item = el('div', { class: 'list-item' }, [
        el('div', { class: 'li-title', text: project.name }),
        el('div', { class: 'li-sub', text: `${project.path} · ${project.modified.replace('T', ' ').replace('+00:00', ' UTC')}` }),
      ]);
      const open = () => openWith(
        async () => ({ name: project.name, ...(await openProjectPath(project.path)) }),
        'Could not open'
      );
      on(item, 'click', open);
      activatable(item, open, { label: `Open ${project.name}` });
      list.append(item);
    }
  } catch (err) {
    list.append(el('div', { class: 'grid-empty', text: `Could not list projects: ${err.message}` }));
  }
}

/** Say a project opened — and which of its pictures could not be found. */
function toastOpened(name, missingArt = []) {
  if (!missingArt.length) {
    toast(`Opened ${name}.`, 'ok');
    return;
  }
  const list = missingArt.slice(0, 3).join(', ') + (missingArt.length > 3 ? ', …' : '');
  toast(`Opened ${name}, but its art is missing: ${list}. The cards keep the path — Card Fields → Relink… points them at where the file is now.`, 'warn', 6000);
}

/* -------------------------------------------------------------- export -- */

export function openExportDialog() {
  const scale = el('select', {}, []);
  for (const value of [1, 2, 3, 4]) {
    scale.append(el('option', { value: String(value), text: `${value}× (${state.card.width * value} × ${state.card.height * value} px)` }));
  }
  scale.value = String(state.settings.lastExportScale || 2);

  const format = el('select');
  format.append(el('option', { value: 'png', text: 'PNG (lossless, supports transparency)' }));
  format.append(el('option', { value: 'jpeg', text: 'JPEG (smaller, no transparency)' }));

  const transparent = el('input', { type: 'checkbox' });
  const bleed = bleedInput('exportBleed');
  const bleedHint = el('p', { class: 'hint', id: 'exportBleedHint' });
  const syncBleed = () => {
    bleedHint.textContent = bleedSummary(Number(bleed.value), Number(scale.value));
  };
  on(bleed, 'input', syncBleed);
  on(scale, 'change', syncBleed);
  syncBleed();
  const toWorkspace = el('input', { type: 'checkbox', checked: api.online });
  toWorkspace.disabled = !api.online;

  const cardCount = cardList().length;
  const everyCard = el('input', { type: 'checkbox', id: 'exportEveryCard' });
  const folderName = slugify(state.project.name, 'cards');
  const everyRow = el('label', { class: 'check' }, [
    everyCard,
    api.online
      ? ` Every card in this project (${cardCount}) into workspace/exports/${folderName}`
      : ` Every card in this project (${cardCount}), one download each`,
  ]);
  everyRow.hidden = cardCount < 2;
  // A page of the whole set beside the images: only for every card, and only
  // where there is a folder to put it in.
  const setList = el('input', { type: 'checkbox', id: 'exportSetList', disabled: true });
  const setListRow = el('label', { class: 'check' }, [
    setList,
    ' Also write a set list page (index.html) showing every card with its text',
  ]);
  setListRow.hidden = everyRow.hidden || !api.online;
  // Part of the set, when the strip is filtered to it: the cards just fixed,
  // drawn again into the folder without waiting on the rest. Never by
  // default — a filter left on must not quietly export half a set.
  const filterText = $('#cardFilter')?.value || '';
  const shownCount = matchingCards(filterText)?.length ?? 0;
  const onlyShown = el('input', { type: 'checkbox', id: 'exportOnlyShown', disabled: true });
  const onlyShownRow = el('label', { class: 'check' }, [
    onlyShown,
    shownCount === 1
      ? ' Only the card the strip filter shows, under its number in the set'
      : ` Only the ${shownCount} cards the strip filter shows, under their numbers in the set`,
  ]);
  onlyShownRow.hidden = everyRow.hidden || !shownCount || shownCount >= cardCount;
  const syncEvery = () => {
    toWorkspace.disabled = !api.online || everyCard.checked;
    onlyShown.disabled = !everyCard.checked;
    // A set list page is a page of the whole set.
    setList.disabled = !everyCard.checked || onlyShown.checked;
    if (setList.disabled) setList.checked = false;
  };
  on(onlyShown, 'change', syncEvery);
  on(everyCard, 'change', syncEvery);

  // Offered only when some layer carries a finish, and then ticked: marking a
  // layer foil is asking for the mask.
  const masks = el('input', { type: 'checkbox', id: 'exportMasks', checked: true });
  const masksRow = el('label', { class: 'check' }, [
    masks,
    ' Also write a finish mask per card (foil, spot gloss)',
  ]);
  masksRow.hidden = !editor.hasFinishLayers();

  const body = el('div', { class: 'stack' }, [
    el('label', { class: 'field' }, [el('span', { text: 'Resolution' }), scale]),
    el('label', { class: 'field' }, [el('span', { text: 'Format' }), format]),
    el('label', { class: 'check' }, [transparent, ' Transparent background']),
    el('label', { class: 'field' }, [el('span', { text: 'Bleed (mm, mirrored from the edges)' }), bleed]),
    bleedHint,
    el('label', { class: 'check' }, [toWorkspace, api.online ? ' Also save into workspace/exports' : ' Save to workspace (needs the local server)']),
    everyRow,
    onlyShownRow,
    setListRow,
    masksRow,
    el('p', { class: 'hint', text: 'Print tip: 300 dpi at 2.5 × 3.5 in is 750 × 1050 px. Export at 1× if your card is already sized for print.' }),
  ]);

  let exporting = false;
  openModal({
    title: 'Export card',
    body,
    // Rendering every card borrows the canvas; let the run finish first. The
    // Export button closes the dialog itself once it has.
    canClose: () => !isRendering() || 'Exporting every card — this closes itself when they are done.',
    buttons: [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: 'Export',
        primary: true,
        onClick: async (close) => {
          // A double click is one export, not two files.
          if (exporting) return;
          exporting = true;
          try {
            state.set('lastExportScale', Number(scale.value));
            const bleedMm = readBleed(bleed);
            state.set('lastExportBleed', bleedMm);
            if (everyCard.checked) {
              // Read again as Export is pressed, and kept by id.
              const shown = !onlyShownRow.hidden && onlyShown.checked ? matchingCards(filterText) : null;
              const cards = cardList();
              await exportEveryCard({
                onlyIds: shown ? shown.map((index) => cards[index].id) : null,
                multiplier: Number(scale.value),
                format: format.value,
                transparent: transparent.checked,
                bleedMm,
                finishMasks: !masksRow.hidden && masks.checked,
                setList: !setListRow.hidden && setList.checked,
              });
              close();
              return;
            }
            const res = await exportImage({
              multiplier: Number(scale.value),
              format: format.value,
              transparent: transparent.checked,
              bleedMm,
              toWorkspace: toWorkspace.checked,
              finishMasks: !masksRow.hidden && masks.checked,
            });
            close();
            const withMasks = res.masks?.length ? ` with ${describeMasks(res.masks.length)}` : '';
            if (res.saved === 'workspace') {
              toast(`Exported to ${res.path}${withMasks}`, 'ok', 4200);
            } else {
              toast('Exported — check your downloads.', 'ok');
            }
          } catch (err) {
            toast(`Export failed: ${err.message}`, 'err');
          } finally {
            exporting = false;
          }
        },
      },
    ],
  });
}

/* Bleed is shared by the export and batch dialogs: the same box, the same
   arithmetic, the same remembered value. */
export function bleedInput(id) {
  return el('input', {
    type: 'number', id, min: '0', max: String(MAX_BLEED_MM), step: '0.5',
    value: String(state.settings.lastExportBleed || 0),
  });
}

export function readBleed(input) {
  const value = Number(input.value);
  return value > 0 ? Math.min(value, MAX_BLEED_MM) : 0;
}

export function bleedSummary(mm, multiplier) {
  const dpi = state.card.dpi || 300;
  const each = bleedPixels(Math.min(mm, MAX_BLEED_MM), dpi, multiplier);
  if (!each) return 'No bleed: the image stops at the trim line. Print shops usually ask for 3 mm (⅛ in).';
  const w = state.card.width * multiplier + each * 2;
  const h = state.card.height * multiplier + each * 2;
  return `${each} px added on every side → ${w} × ${h} px, with square corners for the shop to cut.`;
}

/** Render the whole project — the other end of it is the print dialog's folder source. */
async function exportEveryCard(options) {
  const status = $('#statusMsg');
  let done = 0;
  let result;
  try {
    result = await exportCards({
      ...options,
      onProgress: ({ status: step, total }) => {
        if (step !== 'done' && step !== 'failed') return;
        done += 1;
        if (status) status.textContent = `Exporting cards… ${done} / ${total}`;
      },
    });
  } finally {
    if (status) status.textContent = 'Ready.';
  }
  const where = result.rendered[0]?.path?.split('/').slice(0, -1).join('/');
  const failed = result.failed.length ? ` · ${result.failed.length} failed: ${result.failed[0].error}` : '';
  const which = options.onlyIds
    ? `${result.rendered.length} of ${result.wanted} filtered cards (${result.total} in the set)`
    : `${result.rendered.length} of ${result.total} cards`;
  toast(
    `Exported ${which}${where ? ` to ${where}` : ''}` +
      (result.masks.length ? `, ${describeMasks(result.masks.length)} beside them` : '') +
      (result.setListPath ? `, set list page ${result.setListPath}` : '') +
      (options.setList && !result.setListPath ? ' · the set list page could not be written' : '') + failed +
      describeOverflow(result.overflow) + describeSoft(result.soft),
    result.failed.length || result.overflow.length || result.soft.length || (options.setList && !result.setListPath) ? 'warn' : 'ok',
    result.overflow.length || result.soft.length ? 9000 : 5200
  );
}

function describeMasks(count) {
  return count === 1 ? '1 finish mask' : `${count} finish masks`;
}

/**
 * The cards whose words ran out of their box, by their number in the strip,
 * which is where they are found and fixed.
 */
function describeOverflow(overflow = []) {
  return describeCards(overflow, 'text too long to fit on');
}

/** The cards with a picture that will print soft, the same way. */
function describeSoft(soft = []) {
  return describeCards(soft, 'pictures will print soft on');
}

function describeCards(list, what) {
  if (!list.length) return '';
  const shown = list.slice(0, 6).map(({ index }) => `#${index + 1}`).join(', ');
  const more = list.length > 6 ? ` and ${list.length - 6} more` : '';
  return ` · ${what} ${list.length === 1 ? 'card' : 'cards'} ${shown}${more}`;
}

/* -------------------------------------------------------------- insert -- */

function bindInsert() {
  on(document, 'click', (e) => {
    const kind = e.target.closest('[data-insert]')?.dataset.insert;
    if (!kind) return;
    if (kind === 'image') {
      $('#imageFileInput').click();
      return;
    }
    editor.insert(kind);
  });

  on($('#imageFileInput'), 'change', async (e) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) {
      try {
        const source = await assets.sourceForFile(file, 'art');
        await editor.addImage(source.url, {
          assetPath: source.path,
          tcgName: file.name.replace(/\.[^.]+$/, ''),
        });
      } catch (err) {
        toast(`Could not load ${file.name}: ${err.message}`, 'err');
      }
    }
    e.target.value = '';
  });

  const embed = $('#embedImages');
  embed.checked = !!state.settings.embedImages;
  on(embed, 'change', () => state.set('embedImages', embed.checked));
}

/* ---------------------------------------------------------- card setup -- */

function bindCardSetup() {
  const preset = $('#cardPreset');
  const width = $('#cardWidth');
  const height = $('#cardHeight');
  const dpi = $('#cardDpi');
  const radius = $('#cardRadius');
  const bg = $('#cardBg');
  const bgHex = $('#cardBgHex');

  const syncPreset = () => {
    if (preset.value === 'custom') return;
    const size = presetSize(preset.value, Number(dpi.value));
    if (!size) return;
    width.value = size.width;
    height.value = size.height;
  };

  on(preset, 'change', syncPreset);
  on(dpi, 'change', syncPreset);
  for (const node of [width, height]) {
    on(node, 'input', () => {
      preset.value = 'custom';
    });
  }

  on($('#applyCardSetup'), 'click', () => {
    editor.setCard({
      width: Math.max(64, Number(width.value) || state.card.width),
      height: Math.max(64, Number(height.value) || state.card.height),
      dpi: Number(dpi.value) || 300,
      radius: Math.max(0, Number(radius.value) || 0),
      preset: preset.value,
    });
    editor.fitToWindow();
    toast(`Card set to ${state.card.width} × ${state.card.height} px.`, 'ok');
  });

  on(radius, 'change', () => editor.setCard({ radius: Math.max(0, Number(radius.value) || 0) }));

  on(bg, 'input', () => {
    bgHex.value = bg.value;
    editor.setCard({ background: bg.value });
  });
  on(bgHex, 'change', () => {
    if (!isHex(bgHex.value)) return;
    bg.value = toHex(bgHex.value);
    editor.setCard({ background: bgHex.value });
  });
  on($('#cardBgClear'), 'click', () => {
    editor.setCard({ background: '' });
    toast('Card background is now transparent.', 'ok');
  });

  const safe = $('#showSafeZone');
  const bleed = $('#showBleed');
  safe.checked = !!state.settings.safeZone;
  bleed.checked = !!state.settings.bleed;
  on(safe, 'change', () => {
    state.set('safeZone', safe.checked);
    editor.canvas.requestRenderAll();
  });
  on(bleed, 'change', () => {
    state.set('bleed', bleed.checked);
    editor.canvas.requestRenderAll();
  });

  bus.on(EVT.CARD, (card) => {
    width.value = card.width;
    height.value = card.height;
    radius.value = card.radius;
    // dpi and preset have to come back too. Left stale, the next press of
    // Apply pushes whatever the boxes happened to be showing onto a card that
    // has since been replaced by a template, a project or an undo step.
    if (card.dpi && [...dpi.options].some((o) => o.value === String(card.dpi))) {
      dpi.value = String(card.dpi);
    }
    preset.value = CARD_PRESETS[card.preset] ? card.preset : 'custom';
    if (card.background) {
      bg.value = toHex(card.background, '#12161f');
      bgHex.value = toHex(card.background, '#12161f');
    }
    const stat = $('#statCard');
    if (stat) stat.textContent = `${card.width} × ${card.height} px @ ${card.dpi}dpi`;
  });
}

/* --------------------------------------------------------- view toolbar -- */

/** Delete the selected layers, and say why when a lock kept them. */
export function deleteSelection() {
  if (!editor.selection().length) return;
  if (!editor.remove()) toast('Locked layers are kept — unlock a layer to delete it.', 'warn');
}

/** Shared by the Layers panel button and Ctrl+G. */
export function groupSelection() {
  if (editor.toggleGroup()) return;
  toast('Card fields, card numbers and layers with a condition or a print finish cannot go in a group — group the layers around them instead.', 'warn', 5200);
}

/** Shared by the toolbar buttons and Alt+Shift+H / V. */
export function distributeSelection(axis) {
  if (!editor.distribute(axis)) toast('Select three or more unlocked layers to distribute.', 'warn');
}

function bindViewToolbar() {
  on(document, 'click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'zoom-in') editor.setZoom(editor.zoom * 1.15);
    else if (action === 'zoom-out') editor.setZoom(editor.zoom / 1.15);
    else if (action === 'zoom-fit') editor.fitToWindow();

    const align = e.target.closest('[data-align]')?.dataset.align;
    if (align) editor.align(align);
    const axis = e.target.closest('[data-distribute]')?.dataset.distribute;
    if (axis) distributeSelection(axis);
  });

  // Distributing needs three layers; say so on the buttons rather than after.
  bus.on(EVT.SELECTION, (selection) => {
    const few = (selection?.length || 0) < 3;
    $$('[data-distribute]').forEach((btn) => { btn.disabled = few; });
  });

  // A readout that resets the zoom when clicked has to be reachable without a
  // mouse as well.
  const zoomLabel = $('#zoomLabel');
  on(zoomLabel, 'click', () => editor.setZoom(1));
  activatable(zoomLabel, () => editor.setZoom(1));

  const snap = $('#snapToggle');
  const guides = $('#guideToggle');
  const checker = $('#checkerToggle');
  snap.checked = state.settings.snap;
  guides.checked = state.settings.guides;
  checker.checked = state.settings.checker;
  $('#canvasStage').classList.toggle('checker', checker.checked);

  on(snap, 'change', () => state.set('snap', snap.checked));
  on(guides, 'change', () => state.set('guides', guides.checked));
  on(checker, 'change', () => {
    state.set('checker', checker.checked);
    $('#canvasStage').classList.toggle('checker', checker.checked);
  });

  bus.on(EVT.ZOOM, (zoom) => {
    const label = $('#zoomLabel');
    if (label) label.textContent = `${Math.round(zoom * 100)}%`;
  });
}

/* --------------------------------------------------------------- status -- */

function bindStatus() {
  bus.on(EVT.STATUS, ({ online, info }) => {
    const pill = $('#serverPill');
    if (!pill) return;
    pill.className = `pill ${online ? 'pill-ok' : 'pill-off'}`;
    pill.textContent = online ? `local server · ${info.version}` : 'browser only';
    pill.title = online
      ? `Reading and writing files in ${info.workspace}`
      : 'No backend detected — saving falls back to downloads.';
    const ws = $('#statWorkspace');
    if (ws) ws.textContent = online ? info.workspace : 'no workspace';
  });

  bus.on('editor:pointer', ({ x, y }) => {
    const stat = $('#statPointer');
    if (stat) stat.textContent = `${x}, ${y}`;
  });

  bus.on(EVT.PROJECT, () => {
    $('#dirtyDot').classList.toggle('on', state.dirty);
    const name = $('#projectName');
    if (name && document.activeElement !== name) name.value = state.project.name;
  });

  bus.on(EVT.HISTORY, (status) => {
    $$('[data-action="undo"]').forEach((b) => setDisabled(b, !status.canUndo));
    $$('[data-action="redo"]').forEach((b) => setDisabled(b, !status.canRedo));
  });
}

/* ------------------------------------------------------------ shortcuts -- */

export function openShortcuts() {
  const rows = [
    ['Ctrl/⌘ + Z', 'Undo'],
    ['Ctrl/⌘ + Shift + Z', 'Redo'],
    ['Ctrl/⌘ + S', 'Save project'],
    ['Ctrl/⌘ + E', 'Export card'],
    ['Ctrl/⌘ + B', 'Batch generate a set'],
    ['Ctrl/⌘ + B / I in a text box', 'Bold / italic the selected words (<b>…</b>, <i>…</i>)'],
    ['Ctrl/⌘ + P', 'Print sheet'],
    ['Ctrl/⌘ + O', 'Open project'],
    ['Ctrl/⌘ + D', 'Duplicate selection'],
    ['Ctrl/⌘ + C / V', 'Copy / paste'],
    ['Ctrl/⌘ + Alt + C / V', 'Copy a layer\'s style / paste it onto the selection'],
    ['Ctrl/⌘ + A', 'Select all layers'],
    ['Ctrl/⌘ + G', 'Group / ungroup'],
    ['Delete / Backspace', 'Delete selection'],
    ['Arrow keys', 'Nudge 1 px (Shift = 10 px)'],
    ['[ / ]', 'Send backward / bring forward'],
    ['Alt + Shift + H / V', 'Distribute three or more layers evenly'],
    ['Page Up / Down', 'Previous / next card (of the filtered cards, while filtering)'],
    ['/', 'Filter the cards; Enter / Shift+Enter step through the matches'],
    ['Ctrl/⌘ + 0', 'Fit card to window'],
    ['Ctrl/⌘ + ;', 'Show / hide rulers and guides'],
    ['Ctrl/⌘ + + / −', 'Zoom in / out'],
    ['Ctrl/⌘ + wheel', 'Zoom at pointer'],
    ['Space + drag', 'Pan the work area'],
    ['Escape', 'Deselect / close dialog'],
  ];
  const kv = el('div', { class: 'kv' });
  for (const [key, description] of rows) {
    kv.append(el('kbd', { text: key }), el('span', { text: description }));
  }
  openModal({
    title: 'Keyboard shortcuts',
    body: kv,
    buttons: [{ label: 'Close', primary: true, onClick: (close) => close() }],
  });
}
