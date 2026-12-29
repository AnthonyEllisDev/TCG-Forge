/*
 * Every card at once, as a table: a row per card, a column per field.
 *
 * Changing one field across a set — a cost here, a typo in ten rules boxes —
 * otherwise means stepping card by card, or saving a spreadsheet and bringing
 * it back. The table edits the cards' records in place. Nothing is written
 * until Apply, so a slip can be thrown away, and then only the cells that
 * changed are sent: a field nobody touched keeps exactly what the card holds.
 *
 * Sorting a column changes the order of the rows here, never of the cards.
 */

import { $, el, fillChoices } from '../util/dom.js';
import { state } from '../core/state.js';
import { isRendering } from '../core/batch.js';
import { plainText } from '../core/markup.js';
import { activeIndex, cardsTable, editCards, matchingCards, NOTES_COLUMN } from '../core/cards.js';
import { choicesOf, matchChoice } from '../core/templates.js';
import { readQuantity } from '../core/printSheet.js';
import { openModal, toast } from './dialogs.js';

/** The number box's own limits, which a card's copies are read within. */
const MAX_COPIES = 999;

/**
 * Whether a Copies box holds a whole number (it is clamped on Apply). A
 * fraction is refused like a letter: the box shows it as invalid, and a sheet
 * or file would read 2.5 as 2, not the 3 rounding gave.
 */
const wholeCount = (input) => !input.validity.badInput && !input.validity.stepMismatch
  && input.value.trim() !== '' && Number.isFinite(Number(input.value));

/**
 * The set-order column. Not a string key: a field may be named anything,
 * `#` included, and a slot of that name took this column's place.
 */
const SET_ORDER = Symbol('set order');

/**
 * Open the table. `onGo(index)` shows a card in the editor when its number is
 * pressed; it is offered only while nothing is waiting to be applied.
 */
export async function openCardTable({ onGo } = {}) {
  // During a run the canvas shows a spreadsheet row, and the card on screen
  // would be read from it.
  if (isRendering()) {
    toast('Wait for the render to finish first.', 'warn');
    return;
  }
  const opened = state.project.opened;
  const table = await cardsTable();
  if (state.project.opened !== opened) return;

  const labels = new Map((state.project.fields || []).map((field) => [field.id, field.label || field.id]));
  const { kinds, qtyColumn } = table;
  const textSlots = [...kinds].filter(([, kind]) => kind === 'text').map(([slot]) => slot);
  const imageSlots = [...kinds].filter(([, kind]) => kind === 'image').map(([slot]) => slot);

  // Only the cards the strip shows, when it is filtered: a table of 300 rows
  // is not where one finds the ten that need a change.
  const query = $('#cardFilter')?.value || '';
  const shown = matchingCards(query);
  const rows = table.rows.map((row, index) => ({ row, index })).filter(({ index }) => !shown || shown.includes(index));

  const edits = new Map(); // card id → { slot or qty/notes → new text }
  const pending = () => [...edits.values()].reduce((n, cells) => n + Object.keys(cells).length, 0);

  const status = el('p', { class: 'hint', id: 'cardTableStatus', role: 'status' });
  const describe = () => {
    const count = pending();
    const of = shown ? ` · ${rows.length} of ${table.rows.length} cards, as the strip filter shows them` : '';
    status.textContent = count
      ? `${count} ${count === 1 ? 'change' : 'changes'} waiting — Apply writes ${count === 1 ? 'it' : 'them'} to the cards${of}.`
      : `Nothing changed yet${of}.`;
    const unread = tbody.querySelectorAll('input[aria-invalid="true"]').length;
    if (unread) status.textContent += ` A Copies box that is not a number is left as it was.`;
    status.classList.toggle('warn', !!count || !!unread);
  };

  // A cost wants a narrow box and rules text a wide one; the words already
  // in a column say which it is.
  const widthOf = (slot) => {
    const longest = Math.max(0, ...table.rows.map((row) => plainText(row[slot] ?? '').length));
    if (longest <= 12) return 'short';
    return longest > 48 ? 'long' : 'mid';
  };
  const columns = [
    { key: SET_ORDER, label: '#' },
    ...textSlots.map((slot) => ({ key: slot, label: labels.get(slot) || slot, kind: 'text', width: widthOf(slot) })),
    ...imageSlots.map((slot) => ({ key: slot, label: labels.get(slot) || slot, kind: 'image' })),
    { key: qtyColumn, label: 'Copies', kind: 'qty' },
    { key: NOTES_COLUMN, label: 'Notes', kind: 'notes' },
  ];

  const cellText = (entry, key) => {
    const cells = edits.get(entry.row._id);
    if (cells && key in cells) return cells[key];
    return entry.row[key] ?? '';
  };

  const record = (entry, key, value, node) => {
    const id = entry.row._id;
    const before = String(entry.row[key] ?? '');
    const cells = edits.get(id) || {};
    if (value === before) delete cells[key];
    else cells[key] = value;
    if (Object.keys(cells).length) edits.set(id, cells);
    else edits.delete(id);
    node.classList.toggle('changed', value !== before);
    warned = false;
    describe();
  };

  let warned = false; // a close was refused once for the changes waiting
  let sortKey = SET_ORDER;
  let sortDir = 1;
  const tbody = el('tbody');
  const headRow = el('tr');

  const ordered = () => {
    if (sortKey === SET_ORDER) return sortDir > 0 ? rows : [...rows].reverse();
    const read = (entry) => plainText(cellText(entry, sortKey)).trim();
    const compare = sortKey === qtyColumn
      ? (a, b) => Number(read(a)) - Number(read(b))
      : (a, b) => read(a).localeCompare(read(b), undefined, { numeric: true, sensitivity: 'base' });
    // Empty cells go last either way; ties keep strip order.
    return [...rows].sort((a, b) => {
      const ea = !read(a);
      const eb = !read(b);
      if (ea !== eb) return ea ? 1 : -1;
      return compare(a, b) * sortDir || a.index - b.index;
    });
  };

  const drawHead = () => {
    headRow.innerHTML = '';
    for (const column of columns) {
      const sorted = sortKey === column.key;
      const arrow = sorted ? (sortDir > 0 ? ' ▲' : ' ▼') : '';
      headRow.append(el('th', {
        scope: 'col',
        'aria-sort': sorted ? (sortDir > 0 ? 'ascending' : 'descending') : 'none',
        class: column.kind ? `ct-${column.kind}` : 'ct-number',
      }, [
        el('button', {
          type: 'button',
          class: 'ct-sort',
          'data-sort': column.key === SET_ORDER ? null : column.key,
          'data-set-order': column.key === SET_ORDER ? 'true' : null,
          title: column.key === SET_ORDER ? 'Sort by place in the set' : `Sort by ${column.label}`,
          text: `${column.label}${arrow}`,
          onClick: () => {
            // A first press sorts up, a second down, a third back to the set's
            // own order.
            if (sortKey !== column.key) {
              sortKey = column.key;
              sortDir = 1;
            } else if (sortDir > 0) {
              sortDir = -1;
            } else {
              sortKey = SET_ORDER;
              sortDir = 1;
            }
            drawHead();
            drawBody();
            headRow.children[columns.indexOf(column)]?.querySelector('.ct-sort')?.focus();
          },
        }),
      ]));
    }
  };

  const cellFor = (entry, column) => {
    const name = `${column.label}, card ${entry.index + 1}`;
    if (column.key === SET_ORDER) {
      const number = entry.index + 1;
      const here = entry.index === activeIndex();
      if (!onGo) return el('th', { scope: 'row', class: 'ct-number', text: String(number) });
      return el('th', { scope: 'row', class: 'ct-number' }, [
        el('button', {
          type: 'button',
          class: `btn tiny ct-go${here ? ' current' : ''}`,
          'aria-current': here ? 'true' : null,
          'data-card': String(entry.index),
          title: `Show card ${number} in the editor`,
          'aria-label': `Show card ${number} in the editor`,
          text: String(number),
          onClick: () => {
            if (pending()) {
              toast('Apply or drop the changes before leaving the table.', 'warn');
              return;
            }
            close();
            onGo(entry.index);
          },
        }),
      ]);
    }
    if (column.kind === 'image') {
      const path = String(entry.row[column.key] || '');
      const file = path.split('/').pop();
      return el('td', { class: 'ct-image', title: path || 'No picture — the layout’s own' }, [
        el('span', { class: 'hint', text: file || '—' }),
      ]);
    }
    const value = String(cellText(entry, column.key));
    const before = String(entry.row[column.key] ?? '');
    let input;
    const choices = column.kind === 'text' ? choicesOf(column.key) : [];
    if (choices.length) {
      // The same list Card Fields offers, so the table cannot misspell what
      // a layer's condition compares against.
      input = el('select', { 'aria-label': name, 'data-cell': column.key, 'data-card': String(entry.index) });
      fillChoices(input, choices, value, matchChoice(column.key, value));
      input.classList.toggle('changed', value !== before);
      input.addEventListener('change', () => record(entry, column.key, input.value, input));
      return el('td', { class: `ct-${column.kind}${column.width ? ` ct-${column.width}` : ''}` }, [input]);
    }
    if (column.kind === 'qty') {
      input = el('input', {
        type: 'number', min: '1', max: String(MAX_COPIES), step: '1', value,
        'aria-label': name, 'data-cell': column.key, 'data-card': String(entry.index),
      });
    } else {
      input = el('textarea', {
        rows: '1', spellcheck: column.kind === 'notes' ? 'true' : 'false',
        'aria-label': name, 'data-cell': column.key, 'data-card': String(entry.index),
      });
      input.value = value;
    }
    input.classList.toggle('changed', value !== before);
    input.addEventListener('input', () => {
      // A number box reads '' while it holds a half-typed '-' or 'e', or is
      // cleared to type again; that is no count, and Apply made it 1.
      if (column.kind === 'qty') {
        const bad = !wholeCount(input);
        input.setAttribute('aria-invalid', bad ? 'true' : 'false');
        if (bad) {
          record(entry, column.key, before, input);
          return;
        }
      }
      record(entry, column.key, input.value, input);
    });
    return el('td', { class: `ct-${column.kind}${column.width ? ` ct-${column.width}` : ''}` }, [input]);
  };

  const drawBody = () => {
    tbody.innerHTML = '';
    for (const entry of ordered()) {
      tbody.append(el('tr', { 'data-row': String(entry.index) }, columns.map((column) => cellFor(entry, column))));
    }
  };

  drawHead();
  drawBody();
  describe();

  const body = el('div', { class: 'stack' }, [
    el('p', {
      class: 'hint',
      text: 'Every card’s fields side by side. Change any box, then Apply. Icons are written as {name}; '
        + '<b> and <i> work as on the card. Sorting only changes this list, never the order of the cards. '
        + 'Pictures are changed from Card Fields or Pictures….',
    }),
    el('div', { class: 'card-table-wrap', id: 'cardTableWrap', tabindex: '-1' }, [
      el('table', { class: 'card-table', id: 'cardTable', 'aria-label': 'Cards and their fields', 'aria-describedby': 'cardTableStatus' }, [
        el('thead', {}, [headRow]),
        tbody,
      ]),
    ]),
    status,
  ]);

  let applying = false;
  const apply = async () => {
    if (applying) return;
    if (!pending()) {
      close();
      return;
    }
    if (state.project.opened !== opened) {
      toast('Another project was opened — these changes belong to the old one.', 'warn');
      close();
      return;
    }
    applying = true;
    const changes = [...edits].map(([id, cells]) => {
      const change = { id };
      for (const [key, value] of Object.entries(cells)) {
        if (key === qtyColumn) {
          // Read the way sheets and files read a count, so the table and a
          // CSV round trip agree.
          change.qty = Math.min(MAX_COPIES, readQuantity(value));
        }
        else if (key === NOTES_COLUMN) change.notes = value;
        else (change.values ||= {})[key] = value;
      }
      return change;
    });
    try {
      const { updated, gone } = await editCards(changes);
      edits.clear();
      close();
      const lost = gone ? ` · ${gone} ${gone === 1 ? 'card had' : 'cards had'} been deleted` : '';
      toast(`Changed ${updated} ${updated === 1 ? 'card' : 'cards'}${lost}. Save keeps it.`, gone ? 'warn' : 'ok', 5200);
    } catch (err) {
      status.textContent = `Could not apply the changes: ${err.message}`;
    } finally {
      applying = false;
    }
  };

  const close = openModal({
    title: `All cards — ${table.rows.length} ${table.rows.length === 1 ? 'card' : 'cards'}`,
    body,
    wide: true,
    buttons: [
      { label: 'Close', onClick: (dismiss) => dismiss() },
      { label: 'Apply', primary: true, onClick: () => apply() },
    ],
    // Changes not applied are thrown away only on a second try, like Discard.
    canClose: () => {
      if (applying) return 'The changes are being written to the cards.';
      if (!pending() || warned) return true;
      warned = true;
      const count = pending();
      return `${count} ${count === 1 ? 'change is' : 'changes are'} not applied — press Apply, or close again to drop them.`;
    },
  });

  // Ctrl+Enter applies from any box, as it would send a form.
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      apply();
    }
  });
}
