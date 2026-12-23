/*
 * Card Fields panel — the form view of a template.
 *
 * Every layer carrying a `tcgSlot` shows up here, so filling in a card is
 * typing into labelled boxes instead of hunting for text layers on canvas.
 */

import { $, el, fillChoices, on, setDisabled } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { assets } from '../core/assets.js';
import { editor } from '../core/editor.js';
import { history } from '../core/history.js';
import { state } from '../core/state.js';
import {
  choicesOf,
  clearFieldImage,
  fieldValue,
  frameFieldImage,
  isPlacedArt,
  matchChoice,
  MAX_ZOOM,
  MIN_ZOOM,
  projectFields,
  readFraming,
  setFieldImage,
  setFieldText,
} from '../core/templates.js';
import {
  activeIndex,
  cardList,
  describeOwnChanges,
  forgetMissingArt,
  isSwitching,
  notesOf,
  ownChanges,
  placeArt,
  resetOwnChanges,
  setCardNotes,
  settled,
} from '../core/cards.js';
import { labelOf } from '../core/objects.js';
import { collapseIcons } from '../core/icons.js';
import { toast } from './dialogs.js';
import { expandTyped } from './iconPalette.js';

let signature = '';
let shownFor = null;   // the card whose words the boxes hold
let artInput = null;

export function initFieldsPanel() {
  bus.on(EVT.TEMPLATE_APPLIED, () => render(true));
  bus.on(EVT.OBJECTS, () => render(false));
  bus.on(EVT.PROJECT, () => render(false));
  bus.on(EVT.CARDS, () => {
    syncOwn();
    // A box is not redrawn under the caret — unless the card changed beneath
    // it, when the next key would write the last card's words onto this one.
    if (shownFor !== currentCardId()) syncValues(currentFields(), { force: true });
  });
  // An undo step announces the card setup it restored. Whatever has the focus
  // has to follow it: a Zoom slider left at 200% jumped back there on the next
  // arrow key.
  bus.on(EVT.CARD, () => syncValues(currentFields(), { force: true }));
  on($('#cardOverflowSelect'), 'click', () => {
    const crowded = editor.overflowing();
    if (crowded.length) editor.select(crowded[0]);
  });
  on($('#cardSoftSelect'), 'click', () => {
    const [first] = editor.softPictures();
    if (!first) return;
    // A picture inside a group is chosen by choosing its group.
    const layers = editor.objects();
    let layer = first.obj;
    while (!layers.includes(layer) && layer.group) layer = layer.group;
    editor.select(layer);
  });
  on($('#cardOwnReset'), 'click', () => {
    const reset = resetOwnChanges();
    if (reset) toast(`Back to the layout: ${describeOwnChanges(reset)}. Ctrl+Z brings them back.`, 'ok');
    else toast('Nothing to reset on this card just now.', 'warn');
  });
  initNotes();
  render(true);
}

/*
 * The card's notes. Kept on the record as each key is typed, like Copies, so
 * a Ctrl+S before the box loses focus saves them. The box remembers whose
 * notes it shows: while it has focus it is not redrawn under the typing, but
 * if the card on screen changed meanwhile (a Page Down from elsewhere, a
 * sheet update) the next keystroke must not land on the new card.
 */
let notesShownFor = null;

function initNotes() {
  const box = $('#cardNotes');
  if (!box) return;
  on(box, 'beforeinput', (e) => {
    if (!isSwitching() && notesShownFor === currentCardId()) return;
    e.preventDefault();
    settled().then(() => syncNotes({ force: true }));
  });
  on(box, 'input', () => {
    if (notesShownFor !== currentCardId()) {
      syncNotes({ force: true });
      return;
    }
    setCardNotes(activeIndex(), box.value);
  });
  on(box, 'change', () => syncNotes({ force: true }));
  bus.on(EVT.CARDS, () => syncNotes());
  bus.on(EVT.PROJECT, () => syncNotes());
  syncNotes({ force: true });
}

const currentCardId = () => cardList()[activeIndex()]?.id ?? null;

function syncNotes({ force = false } = {}) {
  const box = $('#cardNotes');
  if (!box) return;
  const id = currentCardId();
  if (!force && document.activeElement === box && notesShownFor === id) return;
  box.value = notesOf(cardList()[activeIndex()]);
  notesShownFor = id;
}

/*
 * A card that moves, resizes or recolours a layer for itself, or frames its
 * art its own way, says so here, with a way back to the layout — without
 * hunting through the Layers panel for the "this card" badges and the art
 * for its zoom.
 */
function syncOwn() {
  const box = $('#cardOwn');
  if (!box) return;
  const words = describeOwnChanges(ownChanges());
  box.hidden = !words;
  $('#cardOwnText').textContent = words ? `This card's own: ${words}` : '';
}

/*
 * Words that do not fit their box even at the smallest size they may shrink
 * to are named here for the card on screen; the canvas outlines them, and an
 * export of every card lists the others.
 */
function syncOverflow() {
  const box = $('#cardOverflow');
  if (!box) return;
  const crowded = editor.overflowing().map(labelOf);
  box.hidden = !crowded.length;
  $('#cardOverflowText').textContent = crowded.length
    ? `Too long to fit at the smallest size: ${crowded.join(', ')}`
    : '';
}

/**
 * Pictures stretched past the pixels they have print soft, and on screen
 * nothing shows it: the canvas is drawn at the zoom, not at the card's dpi.
 * Named here for the card on screen; an export of every card lists the
 * others.
 */
function syncSoft() {
  const box = $('#cardSoft');
  if (!box) return;
  const soft = editor.softPictures().map(({ obj, ppi }) => `${labelOf(obj)} (${ppi} ppi)`);
  box.hidden = !soft.length;
  $('#cardSoftText').textContent = soft.length ? `Will print soft: ${soft.join(', ')}` : '';
}

const currentFields = () => projectFields();

/**
 * Which control a field gets. A one-line box drops line breaks, so words that
 * have them need a text area whatever the template says. The box being typed
 * in keeps its shape until the caret has left it.
 */
function shapeOf(field) {
  if (field.type === 'image') return 'image';
  if (choicesOf(field.id).length) return 'choice';
  const node = document.getElementById(`ff_${field.id}`);
  if (node && node === document.activeElement) return node.matches('textarea') ? 'multiline' : 'text';
  return field.type === 'multiline' || fieldValue(field.id).includes('\n') ? 'multiline' : 'text';
}

/** What the form is built from; a field's words are not part of it. */
function signatureOf(fields) {
  // Only a template's own placeholder: one read off the canvas is the words.
  const described = new Map((state.project.fields || []).map((f) => [f.id, f.placeholder || '']));
  return JSON.stringify(fields.map((f) => [f.id, shapeOf(f), f.label || '', described.get(f.id) || '', choicesOf(f.id)]));
}

function render(force) {
  const host = $('#fieldForm');
  const hint = $('#fieldHint');
  if (!host) return;

  syncOwn();
  syncOverflow();
  syncSoft();
  const fields = currentFields();
  const sig = signatureOf(fields);
  if (!force && sig === signature) {
    syncValues(fields);
    return;
  }
  signature = sig;
  // Mid-switch the pointer names the incoming card and the words are not its.
  shownFor = isSwitching() ? null : currentCardId();
  const shapes = new Map(fields.map((f) => [f.id, shapeOf(f)]));
  const focused = host.contains(document.activeElement) ? document.activeElement : null;
  host.innerHTML = '';

  if (!fields.length) {
    hint.hidden = false;
    hint.textContent =
      'No fields yet. Load a template, or give any text layer a slot name in Properties → Typography → Field slot.';
    return;
  }
  hint.hidden = true;

  for (const field of fields) {
    const item = el('div', { class: 'ff-item' });
    item.append(el('label', { text: field.label || field.id, for: `ff_${field.id}` }));

    if (shapes.get(field.id) === 'image') {
      const objs = editor.findBySlot(field.id);
      const current = objs[0]?.tcgAsset;
      const row = el('div', { class: 'btn-row' }, [
        el('button', {
          class: 'btn tiny',
          text: 'Choose image…',
          dataset: { pickSlot: field.id },
          onClick: () => pickArt(field.id),
        }),
        el('button', {
          class: 'btn tiny',
          text: 'Select layer',
          onClick: () => editor.select(editor.findBySlot(field.id)[0]),
        }),
        el('button', {
          class: 'btn tiny',
          text: 'Clear',
          title: 'Take the artwork out and put the placeholder back',
          disabled: !isPlacedArt(objs[0]),
          dataset: { clearSlot: field.id },
          onClick: () => {
            clearFieldImage(field.id);
            forgetMissingArt(field.id);
          },
        }),
      ]);
      item.append(row);
      item.append(framingRow(field));
      item.append(el('div', { class: 'hint', id: `ffh_${field.id}`, text: artHint(current) }));
    } else if (shapes.get(field.id) === 'choice') {
      const select = el('select', { id: `ff_${field.id}` });
      showChoice(select, field.id);
      on(select, 'change', () => {
        // A list has no beforeinput to refuse, so a pick made while the next
        // card is being drawn is put back once it is there.
        if (heldBySwitch(field.id)) return;
        setFieldText(field.id, select.value);
      });
      item.append(select);
    } else if (shapes.get(field.id) === 'multiline') {
      const area = el('textarea', {
        id: `ff_${field.id}`, rows: '3', placeholder: field.placeholder || '', dataset: { iconTarget: '' },
        title: 'Ctrl+B / Ctrl+I: bold or italic words (<b>…</b>, <i>…</i>)',
      });
      area.value = fieldValue(field.id);
      guardSwitch(area, field.id);
      on(area, 'input', (e) => {
        if (heldBySwitch(field.id)) return;
        expandTyped(area, e);
        setFieldText(field.id, area.value);
      });
      item.append(area);
    } else {
      const input = el('input', {
        type: 'text', id: `ff_${field.id}`, placeholder: field.placeholder || '', dataset: { iconTarget: '' },
      });
      input.value = fieldValue(field.id);
      guardSwitch(input, field.id);
      on(input, 'input', (e) => {
        if (heldBySwitch(field.id)) return;
        expandTyped(input, e);
        setFieldText(field.id, input.value);
      });
      item.append(input);
    }

    host.append(item);
  }
  if (focused?.id) returnFocus(focused);
}

/** Put the caret back in the box that took the place of `old`. */
function returnFocus(old) {
  const node = document.getElementById(old.id);
  if (!node) return;
  node.focus();
  if (typeof old.selectionStart === 'number') node.setSelectionRange(old.selectionStart, old.selectionEnd);
}

/*
 * While a card switch is drawing the incoming card, the box still shows the
 * card being left and the switch is about to write every slot. Typing then
 * landed on the old card's words and was wiped a moment later, so it is
 * refused for that moment and the box shows the new card once it is there.
 * An undo step still loading its pictures is the same: it is about to put
 * every layer back, and words typed meanwhile stayed in the box but not on
 * the card.
 */
const canvasTaken = () => isSwitching() || history.locked;

const canvasBack = () => history.settled().then(settled);

function guardSwitch(node, slot) {
  on(node, 'beforeinput', (e) => {
    if (!canvasTaken()) return;
    e.preventDefault();
    resyncAfterSwitch(slot);
  });
}

/** For input that skips `beforeinput` (the icon palette sets the value). */
function heldBySwitch(slot) {
  if (!canvasTaken()) return false;
  resyncAfterSwitch(slot);
  return true;
}

function resyncAfterSwitch(slot) {
  canvasBack().then(() => {
    // Looked up now: the form may have been built again meanwhile, when the
    // art slot stood empty between one card's picture and the next.
    const node = document.getElementById(`ff_${slot}`);
    if (node?.matches('select')) showChoice(node, slot);
    else if (node) node.value = fieldValue(slot);
  });
}

/** Show a field's words in its list, whether or not they are one of its choices. */
function showChoice(select, slot) {
  const value = fieldValue(slot);
  fillChoices(select, choicesOf(slot), value, matchChoice(slot, value), collapseIcons);
}

/*
 * How this card's picture sits in its window. Moving it is a drag on the
 * card; the zoom is here because Ctrl + wheel on the canvas already zooms the
 * view. Both are kept per card.
 */
function framingRow(field) {
  const slot = field.id;
  const zoom = el('input', {
    type: 'range',
    id: `ffz_${slot}`,
    min: String(MIN_ZOOM * 100),
    max: String(MAX_ZOOM * 100),
    step: '5',
    value: '100',
    'aria-label': `Zoom the ${field.label || slot} artwork`,
  });
  const readout = el('output', { id: `ffzo_${slot}`, for: `ffz_${slot}`, text: '100%' });
  const refit = el('button', {
    class: 'btn tiny',
    text: 'Refit',
    title: 'Fill the window with the whole picture again',
    dataset: { refitSlot: slot },
    onClick: () => frameFieldImage(slot, null),
  });
  on(zoom, 'input', () => {
    // Mid-switch the slot is about to hold the next card's picture.
    if (canvasTaken()) {
      canvasBack().then(() => syncFraming(slot, { force: true }));
      return;
    }
    readout.textContent = `${zoom.value}%`;
    frameFieldImage(slot, Number(zoom.value) / 100);
  });
  const row = el('div', { class: 'ff-frame' }, [el('span', { text: 'Zoom' }), zoom, readout, refit]);
  syncFraming(slot, { zoom, readout, refit });
  return row;
}

function syncFraming(slot, { force = false, ...nodes } = {}) {
  const zoom = nodes.zoom || document.getElementById(`ffz_${slot}`);
  const readout = nodes.readout || document.getElementById(`ffzo_${slot}`);
  const refit = nodes.refit || document.querySelector(`[data-refit-slot="${CSS.escape(slot)}"]`);
  if (!zoom) return;
  const target = editor.findBySlot(slot)[0];
  const placed = isPlacedArt(target);
  const framing = placed ? readFraming(target) : null;
  const percent = Math.round((framing?.zoom ?? 1) * 100);
  zoom.disabled = !placed;
  if (force || zoom !== document.activeElement) {
    // A picture shrunk below the cover fit on the canvas: the slider reaches
    // down to it, so it shows where it is and steps from there.
    zoom.min = String(Math.min(MIN_ZOOM * 100, Math.floor(percent / 5) * 5));
    zoom.value = String(percent);
  }
  if (readout) readout.textContent = `${percent}%`;
  setDisabled(refit, !framing);
}

const artHint = (path) => path || 'Drop art from the Asset Library, or use Choose image.';

function syncValues(fields, { force = false } = {}) {
  if (force) shownFor = isSwitching() ? null : currentCardId();
  for (const field of fields) {
    if (field.type === 'image') {
      // Placing, clearing and switching cards all change what is in the slot
      // without changing which fields there are.
      const target = editor.findBySlot(field.id)[0];
      const hint = document.getElementById(`ffh_${field.id}`);
      if (hint) hint.textContent = artHint(target?.tcgAsset);
      const clear = document.querySelector(`[data-clear-slot="${CSS.escape(field.id)}"]`);
      setDisabled(clear, !isPlacedArt(target));
      syncFraming(field.id, { force });
      continue;
    }
    const node = document.getElementById(`ff_${field.id}`);
    if (!node || (!force && node === document.activeElement)) continue;
    if (node.matches('select')) {
      showChoice(node, field.id);
      continue;
    }
    const value = fieldValue(field.id);
    if (node.value !== value) node.value = value;
  }
}

function pickArt(slot) {
  if (!artInput) {
    artInput = el('input', { type: 'file', accept: 'image/*', hidden: true });
    document.body.append(artInput);
  }
  artInput.onchange = async () => {
    const file = artInput.files?.[0];
    if (!file) return;
    if (isSwitching()) {
      toast('The card is still changing — try again in a moment.', 'err');
      artInput.value = '';
      return;
    }
    // The upload is part of the placement, so a card switch started while it
    // is under way waits for it; uploading first and placing after let the
    // switch finish in between, and the picture went onto the next card.
    const card = cardList()[activeIndex()]?.id;
    try {
      await placeArt(async () => {
        const source = await assets.sourceForFile(file, 'art');
        if (cardList()[activeIndex()]?.id !== card) throw new Error('the card changed before the picture arrived');
        await setFieldImage(slot, source.url, { assetPath: source.path });
        forgetMissingArt(slot);
      });
      toast(`Placed ${file.name} in “${slot}”.`, 'ok');
    } catch (err) {
      toast(`Could not place image: ${err.message}`, 'err');
    }
    artInput.value = '';
  };
  artInput.click();
}
