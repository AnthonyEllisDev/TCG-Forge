/*
 * The icon palette under Card Fields, `{name}` typed into a text box, and
 * Ctrl+B / Ctrl+I there for bold and italic words.
 *
 * All three write into a text input that is marked `data-icon-target`: the
 * Card Fields boxes and Properties → Text. The input's own `input` handler
 * then does what it always does with its value, so an icon or a tag reaches
 * the canvas by exactly the path a letter does.
 *
 * Every change is made the way typing makes it (`replaceRange`), so the
 * box's own Ctrl+Z — which the editor leaves to the box — can take it back.
 */

import { $, el, on } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { expandIcons, iconList } from '../core/icons.js';
import { toast } from './dialogs.js';

/* The text box an icon goes into: the last one that had the focus. */
let target = null;

export function initIconPalette() {
  // Remember the box rather than the focus: by the time a palette button is
  // pressed from the keyboard, the box has lost it.
  on(document, 'focusin', (e) => {
    if (e.target?.matches?.('[data-icon-target]')) target = e.target;
  });
  bus.on(EVT.ICONS, render);
  render();
  // The browser has no bold or italic of its own in a plain text box, so the
  // keys are free there; elsewhere Ctrl+B still opens the batch dialog.
  on(document, 'keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const tag = { b: 'b', i: 'i' }[e.key.toLowerCase()];
    if (!tag || !e.target?.matches?.('[data-icon-target]')) return;
    e.preventDefault();
    toggleTag(e.target, tag);
  });
}

/**
 * Wrap the selected words of a text box in `<b>…</b>` or `<i>…</i>`, or take
 * the tags away again when the selection is already wrapped in them (just
 * inside or just outside it). With nothing selected, the caret lands between
 * a new pair, ready to type. The selection stays on the same words.
 */
export function toggleTag(node, tag) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const value = node.value;
  let start = node.selectionStart ?? value.length;
  let end = node.selectionEnd ?? start;
  const picked = value.slice(start, end);
  const lower = (text) => text.toLowerCase();
  if (picked.length >= open.length + close.length
      && lower(picked).startsWith(open) && lower(picked).endsWith(close)) {
    // The tags were selected along with the words.
    const words = picked.slice(open.length, picked.length - close.length);
    replaceRange(node, start, end, words);
    node.setSelectionRange(start, start + words.length);
  } else if (start >= open.length && lower(value.slice(start - open.length, start)) === open
      && lower(value.slice(end, end + close.length)) === close) {
    start -= open.length;
    replaceRange(node, start, end + close.length, picked);
    node.setSelectionRange(start, start + picked.length);
  } else {
    replaceRange(node, start, end, `${open}${picked}${close}`);
    node.setSelectionRange(start + open.length, end + open.length);
  }
}

/**
 * Put `text` in place of characters `start` to `end` of a text box as if it
 * had been typed there: the change joins the box's undo list and the box
 * hears its own `input` event.
 *
 * A value set from script — `value =` or `setRangeText()` — never reaches
 * that list and empties it, so after a Ctrl+B, an icon or a `{name}` the
 * box's Ctrl+Z had nothing left to give back, not even the typing before.
 * Where the browser refuses `insertText` (an older engine, or a call made
 * while another one is still being handled) the value is set directly and
 * the event sent by hand, as before.
 */
function replaceRange(node, start, end, text) {
  if (document.activeElement !== node) node.focus();
  node.setSelectionRange(start, end);
  if (document.execCommand?.('insertText', false, text)) return;
  node.setRangeText(text, start, end, 'end');
  node.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Replace every finished `{name}` in a text box with its icon, keeping the
 * caret where it was in the text. Returns whether anything changed.
 *
 * Pass the `input` event when there is one: an undo or redo in the box is
 * left as it is, or undoing an icon back to its `{name}` would make it an
 * icon again at once, and the box could never step back past it.
 */
export function expandTyped(node, event) {
  if (event?.inputType?.startsWith('history')) return false;
  const value = node.value;
  const expanded = expandIcons(value);
  if (expanded === value) return false;
  const caret = expandIcons(value.slice(0, node.selectionStart ?? value.length)).length;
  // Only the part that changed is replaced, so the undo step is the icon.
  let head = 0;
  while (head < value.length && value[head] === expanded[head]) head += 1;
  let tail = 0;
  while (tail < value.length - head && tail < expanded.length - head
      && value[value.length - 1 - tail] === expanded[expanded.length - 1 - tail]) tail += 1;
  if (node.setSelectionRange) {
    replaceRange(node, head, value.length - tail, expanded.slice(head, expanded.length - tail));
    node.setSelectionRange(caret, caret);
  } else {
    node.value = expanded;
  }
  return true;
}

function render() {
  const host = $('#iconPalette');
  if (!host) return;
  const icons = iconList();
  host.innerHTML = '';
  host.hidden = !icons.length;
  if (!icons.length) return;

  host.append(
    el('div', { class: 'icon-palette-head' }, [
      el('span', { text: 'Icons' }),
      el('span', { class: 'hint', text: 'click to insert, or type {name}' }),
    ])
  );
  const grid = el('div', { class: 'icon-grid', role: 'group', 'aria-label': 'Insert an icon' });
  for (const icon of icons) {
    const button = el('button', {
      type: 'button',
      class: 'icon-btn',
      text: icon.char,
      title: `{${icon.name}}`,
      'aria-label': `Insert ${icon.name}`,
      dataset: { icon: icon.name },
    });
    on(button, 'click', () => insert(icon));
    grid.append(button);
  }
  host.append(grid);
}

/*
 * A box can stay in the page while it is out of sight — Properties → Text is
 * hidden, not removed, when the selection stops being a text layer — and an
 * icon typed into it there goes nowhere anyone can see.
 */
const usable = (node) => !!node && node.isConnected && !node.disabled
  && (node.checkVisibility ? node.checkVisibility() : node.offsetParent !== null);

function insert(icon) {
  const node = usable(target) ? target : $('#fieldForm [data-icon-target]');
  if (!usable(node)) {
    toast('Click into a text field first, then pick the icon.', 'warn');
    return;
  }
  const start = node.selectionStart ?? node.value.length;
  const end = node.selectionEnd ?? start;
  replaceRange(node, start, end, icon.char);
}
