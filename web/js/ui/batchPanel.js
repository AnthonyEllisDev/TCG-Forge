/*
 * Batch panel — the UI over core/batch.js.
 *
 * Load a spreadsheet, map its columns onto the current template's slots,
 * preview a row, then render the whole set into workspace/exports.
 */

import { el, on, readFileAsText } from '../util/dom.js';
import { api } from '../core/api.js';
import { state } from '../core/state.js';
import { editor } from '../core/editor.js';
import { collectFields } from '../core/templates.js';
import {
  fillPattern,
  guessQtyColumn,
  isRendering,
  listDataFiles,
  parseAny,
  renderRow,
  resolveAsset,
  runBatch,
  tableFromRecords,
} from '../core/batch.js';
import { WORKBOOK_FILE, readWorkbook } from '../core/workbook.js';
import { addRows, cardList } from '../core/cards.js';
import { readQuantity } from '../core/printSheet.js';
import { openModal, toast } from './dialogs.js';
import { bleedInput, readBleed } from './toolbar.js';

let table = { columns: [], rows: [] };
let mapping = {};
// Columns the user set to "ignore" by hand, as opposed to ones nothing matched.
let ignored = new Set();
let sourceName = '';
// The workbook a table came from, kept so another of its sheets can be read
// without loading the file again: `{name, sheets, index}`, or null for CSV.
let workbook = null;
let qtyChoice = '';
let running = false;
// Rows going into the project; when they update the card on screen, it is
// redrawn, and a run or preview started meanwhile would snapshot it half-done.
let adding = false;
let cancelRequested = false;

const nodes = {};

export function initBatchPanel() {
  on(document, 'click', (e) => {
    if (e.target.closest('[data-action="batch"]')) openBatchDialog();
  });
}

/* --------------------------------------------------------------- helpers -- */

function availableSlots() {
  const fromTemplate = (state.project.fields || []).map((f) => f.id);
  const fromCanvas = collectFields().map((f) => f.id);
  return Array.from(new Set([...fromTemplate, ...fromCanvas]));
}

/**
 * Match the columns of `wanted` to slots: the same name first, then one name
 * inside the other. A slot goes to one column. "subtitle" contains "title",
 * and matched on its own it took the slot from the title column beside it; so
 * a slot some column is named after is never guessed for another, even when
 * the user has set that column to ignore. `kept` are slots already in use.
 */
function guessSlots(wanted, slots, kept = []) {
  const plain = (name) => name.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const taken = new Set(kept);
  const out = {};
  // `_id`, `_qty`… are the app's own bookkeeping, never a slot.
  const usable = (column) => !column.trim().startsWith('_') && plain(column);
  const named = new Set(table.columns.filter(usable).map(plain));
  for (const column of wanted) {
    out[column] = '-';
    if (!usable(column)) continue;
    const exact = slots.find((slot) => plain(slot) === plain(column) && !taken.has(slot));
    if (!exact) continue;
    out[column] = exact;
    taken.add(exact);
  }
  for (const column of wanted) {
    if (out[column] !== '-' || !usable(column)) continue;
    const key = plain(column);
    const near = slots.find((slot) => !taken.has(slot) && !named.has(plain(slot)) &&
      (plain(slot).includes(key) || key.includes(plain(slot))));
    if (!near) continue;
    out[column] = near;
    taken.add(near);
  }
  return out;
}

/** Slots the user has given more than one column; the last one fills them. */
function describeClashes() {
  const bySlot = new Map();
  for (const column of table.columns) {
    const slot = mapping[column];
    if (slot && slot !== '-') bySlot.set(slot, [...(bySlot.get(slot) || []), column]);
  }
  return [...bySlot].filter(([, columns]) => columns.length > 1)
    .map(([slot, columns]) => `“${slot}” gets ${columns.map((c) => `“${c}”`).join(' and ')}; the last one wins.`)
    .join(' ');
}

function setStatus(message, kind = '') {
  if (nodes.status) {
    nodes.status.textContent = message;
    nodes.status.className = `hint ${kind}`;
  }
}

function setProgress(done, total) {
  if (!nodes.bar) return;
  const pct = total ? Math.round((done / total) * 100) : 0;
  nodes.bar.style.width = `${pct}%`;
  nodes.count.textContent = total ? `${done} / ${total}` : '';
}

/**
 * A run or an add reads the table it started with; a table loaded meanwhile
 * would leave its progress and summary describing rows it never drew.
 */
function heldByRun() {
  if (!running && !adding) return false;
  toast('Wait for the run to finish, or cancel it, before loading another table.', 'warn');
  return true;
}

function logLine(text, kind = '') {
  if (!nodes.log) return;
  nodes.log.append(el('div', { class: `log-line ${kind}`, text }));
  nodes.log.scrollTop = nodes.log.scrollHeight;
}

/* ---------------------------------------------------------------- dialog -- */

export function openBatchDialog() {
  const slots = availableSlots();

  /* --- data source --- */
  const fileInput = el('input', { type: 'file', accept: '.csv,.tsv,.txt,.json,.xlsx', hidden: true });
  const workspaceSelect = el('select', { id: 'batchWorkspaceFile', 'aria-label': 'Spreadsheet in workspace/batch' });
  workspaceSelect.append(el('option', { value: '', text: 'workspace/batch …' }));

  const summary = el('div', { class: 'hint', id: 'batchSummary', text: 'No data loaded yet.' });
  const sheetSelect = el('select', { id: 'batchSheet' });
  const sheetRow = el('label', { class: 'field', hidden: true }, [el('span', { text: 'Sheet' }), sheetSelect]);
  on(sheetSelect, 'change', () => {
    if (!workbook) return;
    if (heldByRun()) {
      sheetSelect.value = String(workbook.index);
      return;
    }
    const index = Number(sheetSelect.value);
    const sheet = workbook.sheets[index];
    const parsed = tableFromRecords(sheet?.records || []);
    if (!parsed.rows.length) {
      // Keep the sheet that has cards rather than leave the dialog empty.
      sheetSelect.value = String(workbook.index);
      setStatus(`“${sheet?.name}” has no rows below its header — still reading “${workbook.sheets[workbook.index].name}”.`, 'warn');
      return;
    }
    loadParsed(parsed, workbook.name, slots, { sheets: workbook.sheets, index });
  });

  const source = el('div', { class: 'stack' }, [
    el('div', { class: 'field-row' }, [
      el('button', { class: 'btn', text: 'Load file…', onClick: () => fileInput.click() }),
      workspaceSelect,
      el('button', {
        class: 'btn',
        id: 'batchOpenFile',
        text: 'Open',
        onClick: async () => {
          if (!workspaceSelect.value || heldByRun()) return;
          const path = workspaceSelect.value;
          const name = path.split('/').pop();
          try {
            if (WORKBOOK_FILE.test(name)) {
              // A workbook is bytes, which /api/read (text) would garble.
              const res = await fetch(api.fileURL(path));
              if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
              await loadWorkbook(await res.arrayBuffer(), name, slots);
            } else {
              const res = await api.request(`/api/read?path=${encodeURIComponent(path)}`);
              loadData(res.content, name, slots);
            }
          } catch (err) {
            toast(`Could not read file: ${err.message}`, 'err');
          }
        },
      }),
    ]),
    summary,
    sheetRow,
    fileInput,
  ]);

  on(fileInput, 'change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (heldByRun()) {
      fileInput.value = '';
      return;
    }
    try {
      if (WORKBOOK_FILE.test(file.name)) await loadWorkbook(await file.arrayBuffer(), file.name, slots);
      else loadData(await readFileAsText(file), file.name, slots);
    } catch (err) {
      toast(`Could not parse ${file.name}: ${err.message}`, 'err');
    }
    fileInput.value = '';
  });

  /* --- mapping --- */
  const mapTable = el('div', { class: 'map-table' });

  /* --- output options --- */
  const pattern = el('input', { type: 'text', id: 'batchPattern', value: '{n:3}-{title}', spellcheck: 'false' });
  const subfolder = el('input', { type: 'text', value: '', placeholder: 'e.g. core-set', spellcheck: 'false' });
  const format = el('select');
  format.append(el('option', { value: 'png', text: 'PNG' }), el('option', { value: 'jpeg', text: 'JPEG' }));
  const scale = el('select');
  for (const value of [1, 2, 3, 4]) {
    scale.append(el('option', { value: String(value), text: `${value}×  (${state.card.width * value} × ${state.card.height * value})` }));
  }
  scale.value = String(state.settings.lastExportScale || 2);
  const bleed = bleedInput('batchBleed');
  const saveProjects = el('input', { type: 'checkbox' });
  const masks = el('input', { type: 'checkbox', id: 'batchMasks', checked: true });
  const masksRow = el('label', { class: 'check' }, [
    masks, ' Also write a finish mask per card (foil, spot gloss) into a folder beside the cards',
  ]);
  masksRow.hidden = !editor.hasFinishLayers();
  const qtyColumn = el('select', { id: 'batchQtyColumn' });

  /* --- progress --- */
  nodes.bar = el('div', { class: 'progress-fill' });
  nodes.count = el('span', { class: 'readout' });
  nodes.status = el('div', { class: 'hint', id: 'batchStatus', text: 'Load a spreadsheet to begin.' });
  nodes.log = el('div', { class: 'batch-log' });
  nodes.preview = el('div', { class: 'batch-preview' });

  const body = el('div', { class: 'stack' }, [
    el('div', { class: 'subgroup' }, [el('h3', { text: '1 · Data' }), source]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '2 · Map columns to slots' }),
      mapTable,
      el('p', {
        class: 'hint',
        text: 'Text columns fill text layers. Columns mapped to an art or icon slot are looked up in the Asset Library by name, or can hold a workspace path like assets/art/dragon.png.',
      }),
    ]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '3 · Output' }),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Filename pattern' }), pattern]),
        el('label', { class: 'field' }, [el('span', { text: 'Subfolder in exports/' }), subfolder]),
      ]),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Format' }), format]),
        el('label', { class: 'field' }, [el('span', { text: 'Resolution' }), scale]),
        el('label', { class: 'field' }, [el('span', { text: 'Bleed (mm)' }), bleed]),
        el('label', { class: 'field' }, [el('span', { text: 'Quantity column' }), qtyColumn]),
      ]),
      el('label', { class: 'check' }, [saveProjects, ' Also save an editable project file per card']),
      masksRow,
      el('p', { class: 'hint', text: 'Pattern tokens: {column} for any column, {n} for the row number, {n:3} to pad it to 3 digits.' }),
      el('p', {
        class: 'hint',
        text: 'A quantity column says how many of each card the deck wants. Each card is still '
          + 'rendered once; the counts go into a deck.json beside the images, which the print '
          + 'sheet builder reads to lay out the right number of copies. Add rows as cards '
          + 'takes it as each card\'s Copies.',
      }),
    ]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '4 · Render' }),
      el('div', { class: 'field-row' }, [
        el('button', {
          class: 'btn',
          id: 'batchPreview',
          text: 'Preview first row',
          onClick: () => preview(options()),
        }),
        el('button', {
          class: 'btn',
          id: 'batchAddCards',
          text: 'Add rows as cards',
          title: 'Add every row to this project as a card you can go on editing, without rendering anything. '
            + 'Rows from a sheet saved by the card strip\'s CSV button update their own cards instead.',
          onClick: () => addAsCards(),
        }),
        nodes.count,
      ]),
      el('div', { class: 'progress' }, [nodes.bar]),
      nodes.status,
      nodes.preview,
      nodes.log,
    ]),
  ]);

  const options = () => ({
    multiplier: Number(scale.value),
    format: format.value,
    bleedMm: readBleed(bleed),
    pattern: pattern.value.trim() || '{n:3}',
    subfolder: subfolder.value.trim(),
    saveProjects: saveProjects.checked,
    toWorkspace: api.online,
    qtyColumn: qtyColumn.value,
    finishMasks: !masksRow.hidden && masks.checked,
  });

  const close = openModal({
    title: 'Batch generate a set',
    wide: true,
    body,
    // Escape and the ✕ bypass the Close button, so without this a run carries
    // on against a dialog that is off screen and can no longer be stopped.
    onClosed: () => {
      if (running) cancelRequested = true;
    },
    // The run owns the canvas until it has put the card back, so a dismiss
    // while it is going asks it to stop and keeps the dialog up until it has.
    // A preview borrows the canvas too, for a moment; it only has to finish.
    canClose: () => {
      if (running) {
        cancelRequested = true;
        setStatus('Stopping after this card…', 'warn');
        return false;
      }
      if (adding) return 'Updating the cards — close again in a moment.';
      return !isRendering() || 'Finishing the preview — close again in a moment.';
    },
    buttons: [
      { label: 'Close', onClick: (close) => close() },
      {
        label: 'Render set',
        primary: true,
        onClick: async (_c, _bodyEl) => start(options()),
      },
    ],
  });

  nodes.renderButton = document.querySelector('#modalFoot .btn.primary');
  nodes.mapTable = mapTable;
  nodes.summary = summary;
  nodes.sheetSelect = sheetSelect;
  nodes.sheetRow = sheetRow;
  nodes.qtyColumn = qtyColumn;
  nodes.slots = slots;

  // The spreadsheet outlives the dialog. A reopened dialog that does not show
  // it again looks empty while Render set still has the whole table behind it
  // — against a mapping aimed at slots this card may no longer have.
  showSheets();
  showTable(slots);

  if (!slots.length) {
    setStatus('The current card has no slots, so there is nothing to fill. Load a template first.', 'warn');
  }
  if (!api.online) {
    setStatus('Without the local server each card downloads separately — start run.sh / run.bat for folder output.', 'warn');
  }

  /* populate the workspace file list lazily */
  listDataFiles().then((files) => {
    for (const file of files) {
      workspaceSelect.append(el('option', { value: file.path, text: file.name }));
    }
    if (files.length) workspaceSelect.value = files[0].path;
  });

  /* keep a reference so the render button can be relabelled */
  nodes.close = close;
}

/* ----------------------------------------------------------------- data --- */

function loadData(text, filename, slots) {
  loadParsed(parseAny(text, filename), filename, slots);
}

/**
 * Read a workbook and take its first sheet that has rows — a front sheet of
 * notes or an empty Sheet1 left in front is common.
 */
async function loadWorkbook(data, filename, slots) {
  const { sheets } = await readWorkbook(data);
  const index = sheets.findIndex((sheet) => tableFromRecords(sheet.records).rows.length);
  if (index < 0) throw new Error('no data rows found on any sheet');
  loadParsed(tableFromRecords(sheets[index].records), filename, slots, { sheets, index });
}

function loadParsed(parsed, filename, slots, book = null) {
  // Validate before replacing anything: a headers-only file used to discard
  // the spreadsheet that was already loaded and then report the error.
  if (!parsed.rows.length) throw new Error('no data rows found');

  table = parsed;
  workbook = book ? { name: filename, ...book } : null;
  sourceName = workbook && workbook.sheets.length > 1
    ? `${filename}, sheet “${workbook.sheets[workbook.index].name}”`
    : filename;
  ignored = new Set();
  mapping = guessSlots(table.columns, slots);
  qtyChoice = guessQtyColumn(table.columns, slotColumns());

  showSheets();
  showTable(slots);
}

/** The sheet list, shown only for a workbook with more than one sheet. */
function showSheets() {
  if (!nodes.sheetSelect) return;
  const several = !!workbook && workbook.sheets.length > 1;
  nodes.sheetRow.hidden = !several;
  nodes.sheetSelect.innerHTML = '';
  if (!several) return;
  workbook.sheets.forEach((sheet, index) => {
    nodes.sheetSelect.append(el('option', { value: String(index), text: sheet.name }));
  });
  nodes.sheetSelect.value = String(workbook.index);
}

/** The columns the mapping sends to a slot. */
function slotColumns() {
  return new Set(Object.keys(mapping).filter((column) => mapping[column] && mapping[column] !== '-'));
}

/**
 * Draw whatever table is loaded, and say how well it matches this card.
 *
 * Called both when a file is read and when the dialog is reopened, because the
 * module keeps the table between the two.
 */
function showTable(slots) {
  if (!table.rows.length) return;

  // Slots come from the card that is open now, which need not be the one that
  // was open when the file was read. A column the user set to "ignore" is a
  // choice, not a gap to fill: guessing it again put an ignored column back
  // into every card on the next opening.
  const available = new Set(slots);
  const open = table.columns.filter((column) => !ignored.has(column) && !available.has(mapping[column]));
  const kept = table.columns.filter((column) => !open.includes(column)).map((column) => mapping[column]);
  Object.assign(mapping, guessSlots(open, slots, kept));
  if (!table.columns.includes(qtyChoice)) qtyChoice = guessQtyColumn(table.columns, slotColumns());

  const unsaved = workbook?.sheets[workbook.index]?.unsaved || 0;
  nodes.summary.textContent =
    `${table.rows.length} rows × ${table.columns.length} columns from ${sourceName}` +
    (unsaved
      ? ` · ${unsaved} ${unsaved === 1 ? 'formula has' : 'formulas have'} no saved result and ${unsaved === 1 ? 'reads' : 'read'} as empty — open the workbook in a spreadsheet program and save it`
      : '');
  nodes.summary.classList.toggle('warn', !!unsaved);
  renderMapping(slots);
  renderQtyChoice();

  const mapped = Object.values(mapping).filter((s) => s && s !== '-').length;
  const copies = qtyChoice ? totalCopies() : 0;
  const clashes = describeClashes();
  setStatus(
    `${mapped} of ${table.columns.length} columns matched a slot automatically.` +
      (qtyChoice ? ` Quantities from “${qtyChoice}”: ${copies} cards in the deck.` : '') +
      (clashes ? ` ${clashes}` : ''),
    mapped && !clashes ? '' : 'warn'
  );
}

function renderQtyChoice() {
  const select = nodes.qtyColumn;
  if (!select) return;
  select.innerHTML = '';
  select.append(el('option', { value: '', text: '— one of each —' }));
  for (const column of table.columns) select.append(el('option', { value: column, text: column }));
  select.value = qtyChoice || '';
  select.onchange = () => {
    qtyChoice = select.value;
    setStatus(
      qtyChoice
        ? `Quantities from “${qtyChoice}”: ${totalCopies()} cards in the deck.`
        : 'One of each card.'
    );
  };
}

function totalCopies() {
  return table.rows.reduce((sum, row) => sum + readQuantity(row[qtyChoice]), 0);
}

function renderMapping(slots) {
  const host = nodes.mapTable;
  host.innerHTML = '';
  if (!table.columns.length) return;

  for (const column of table.columns) {
    const select = el('select', { 'aria-label': `Slot for column ${column}` });
    select.append(el('option', { value: '-', text: '— ignore —' }));
    for (const slot of slots) select.append(el('option', { value: slot, text: slot }));
    select.value = mapping[column] || '-';
    on(select, 'change', () => {
      mapping[column] = select.value;
      if (select.value === '-') ignored.add(column);
      else ignored.delete(column);
      const clashes = describeClashes();
      setStatus(clashes || 'Columns mapped.', clashes ? 'warn' : '');
    });

    const sample = String(table.rows[0]?.[column] ?? '').slice(0, 40);
    host.append(
      el('div', { class: 'map-row' }, [
        el('span', { class: 'map-col', text: column }),
        el('span', { class: 'map-sample', text: sample }),
        select,
      ])
    );
  }
}

/* -------------------------------------------------------------- actions --- */

async function preview({ pattern, bleedMm }) {
  // A preview borrows the canvas just as a run does; inside a run it would
  // take its snapshot of a spreadsheet row and unlock history under it.
  if (running || adding) return;
  if (!table.rows.length) {
    toast('Load a spreadsheet first.', 'warn');
    return;
  }
  setStatus('Rendering preview…');
  try {
    const url = await renderRow(table.rows[0], mapping, {
      multiplier: 1, number: { n: 1, total: table.rows.length }, bleedMm,
    });
    nodes.preview.innerHTML = '';
    nodes.preview.append(el('img', { src: url, alt: 'First row preview' }));
    setStatus(`Preview of row 1 → ${fillPattern(pattern, table.rows[0], 0)}`);
  } catch (err) {
    setStatus(`Preview failed: ${err.message}`, 'warn');
  }
}

/**
 * Turn the table into cards in this project. Nothing is drawn, so this is
 * instant, and the set can then be edited card by card and rendered with
 * Export → every card. Rows carrying the `_id` of a card already here (a
 * sheet written by the card strip's CSV button) update that card instead.
 */
async function addAsCards() {
  if (running || adding) return;
  if (isRendering()) {
    toast('Wait for the preview to finish first.', 'warn');
    return;
  }
  if (!table.rows.length) {
    toast('Load a spreadsheet first.', 'warn');
    return;
  }
  if (!Object.values(mapping).some((s) => s && s !== '-')) {
    toast('Map at least one column to a slot.', 'warn');
    return;
  }
  adding = true;
  try {
    // A copy: the mapping lists stay live while the rows are added.
    const { added, updated, missing } = await addRows(table.rows, { ...mapping }, resolveAsset, { qtyColumn: qtyChoice });
    const done = [
      updated ? `Updated ${updated} ${updated === 1 ? 'card' : 'cards'}` : '',
      added || !updated ? `${updated ? 'added' : 'Added'} ${added} ${added === 1 ? 'card' : 'cards'}` : '',
    ].filter(Boolean).join(' and ');
    setStatus(
      `${done} — the project now holds ${cardList().length}. ` +
        'Switch between them in the strip under the card.' +
        (qtyChoice ? ` Each card's Copies came from “${qtyChoice}”.` : '') +
        (missing.length ? ` No asset named ${missing.map((m) => `"${m}"`).join(', ')}; those slots were left empty.` : ''),
      missing.length ? 'warn' : ''
    );
  } catch (err) {
    setStatus(`Could not add the rows: ${err.message}`, 'warn');
  } finally {
    adding = false;
  }
}

async function start(options) {
  if (adding) return;
  if (running) {
    cancelRequested = true;
    return;
  }
  if (!table.rows.length) {
    toast('Load a spreadsheet first.', 'warn');
    return;
  }
  const mapped = Object.values(mapping).filter((s) => s && s !== '-');
  if (!mapped.length) {
    toast('Map at least one column to a slot.', 'warn');
    return;
  }

  // The run keeps what it started with: the mapping lists stay live, and a
  // column switched to another slot mid-run must not change the cards still
  // to come.
  const { rows } = table;
  const runMapping = { ...mapping };
  const runSource = sourceName;

  running = true;
  cancelRequested = false;
  nodes.log.innerHTML = '';
  nodes.renderButton.textContent = 'Cancel';
  state.set('lastExportScale', options.multiplier);
  state.set('lastExportBleed', options.bleedMm);
  setProgress(0, rows.length);
  setStatus(`Rendering ${rows.length} cards…`);

  const started = performance.now();
  let done = 0;

  try {
    const result = await runBatch({
      rows,
      mapping: runMapping,
      options,
      shouldCancel: () => cancelRequested,
      onProgress: ({ status, name, error, overflow, soft }) => {
        if (status === 'done') {
          done += 1;
          setProgress(done, rows.length);
          if (overflow?.length) logLine(`! ${name} — text too long to fit: ${overflow.join(', ')}`, 'warn');
          if (soft?.length) logLine(`! ${name} — will print soft: ${soft.join(', ')}`, 'warn');
          if (!overflow?.length && !soft?.length) logLine(`✓ ${name}`);
        } else if (status === 'failed') {
          done += 1;
          setProgress(done, rows.length);
          logLine(`✕ ${name} — ${error}`, 'err');
        }
      },
    });

    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const where = options.toWorkspace
      ? `workspace/exports${result.folder ? `/${result.folder}` : ''}`
      : 'your downloads folder';
    const copies = result.rendered.reduce((sum, card) => sum + (card.qty || 1), 0);
    setStatus(
      `${result.rendered.length} cards rendered in ${seconds}s → ${where}` +
        (result.deckPath ? ` · deck list of ${copies} copies → ${result.deckPath}` : '') +
        (result.masks.length ? ` · ${result.masks.length} finish mask${result.masks.length === 1 ? '' : 's'}` : '') +
        (result.failed.length ? ` · ${result.failed.length} failed` : '') +
        (result.overflow.length ? ` · ${result.overflow.length} with text too long to fit (marked in the log)` : '') +
        (result.soft.length ? ` · ${result.soft.length} with pictures that will print soft (marked in the log)` : '') +
        (cancelRequested ? ' · cancelled' : ''),
      result.failed.length || result.overflow.length || result.soft.length ? 'warn' : ''
    );
    toast(`Batch complete: ${result.rendered.length} of ${rows.length} cards from ${runSource}.`,
      result.failed.length || result.overflow.length || result.soft.length ? 'warn' : 'ok', 5000);
  } catch (err) {
    setStatus(`Batch failed: ${err.message}`, 'warn');
    toast(`Batch failed: ${err.message}`, 'err');
  } finally {
    running = false;
    cancelRequested = false;
    if (nodes.renderButton) nodes.renderButton.textContent = 'Render set';
  }
}
