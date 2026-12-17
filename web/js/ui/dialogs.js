/* Toasts and the single reusable modal. */

import { $, el } from '../util/dom.js';

/* ---------------------------------------------------------------- toasts */

export function toast(message, kind = 'info', duration = 2800) {
  const host = $('#toasts');
  if (!host) return;
  // Errors interrupt a screen reader; everything else waits its turn.
  const node = el('div', { class: `toast ${kind}`, text: message, role: kind === 'err' ? 'alert' : null });
  host.append(node);
  setTimeout(() => {
    node.classList.add('fade');
    setTimeout(() => node.remove(), 260);
  }, duration);
}

/* ----------------------------------------------------------------- modal */

let activeClose = null;
let activeDismiss = null;
let activeGuard = null;
let lastFocus = null;
let openToken = null;     // the dialog on screen, so a late close() shuts only its own
let whenClosed = [];      // confirms and prompts waiting for the screen to be free

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables() {
  const root = $('#modalRoot');
  if (!root || root.hidden) return [];
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter(
    (node) => node.offsetParent !== null || node === document.activeElement
  );
}

/**
 * Show the dialog. `canClose` is asked before anything dismisses it — Escape,
 * the ✕, and the `close` handed to the buttons alike. A dialog whose work has
 * borrowed the canvas answers no until the work is done, because closing it
 * hands the editor back while the run is still going to put its snapshot over
 * whatever is typed next. Any answer but `true` keeps the dialog up; a string
 * answer is shown as a toast, so a refused Cancel does not look like a dead
 * button. `closeModal()` itself is never asked.
 *
 * There is one dialog at a time. The `close` handed to the buttons, and the
 * one returned, act on this dialog only: work that finishes after the user has
 * gone on to another dialog must not shut that one.
 */
export function openModal({ title = '', body = '', buttons = [], onOpen, onClosed, canClose, wide = false } = {}) {
  // Whoever is waiting on a dialog being replaced still gets an answer.
  if (activeClose) closeModal();
  const token = {};
  const closeThis = () => { if (openToken === token) closeModal(); };
  const dismissThis = () => openToken === token && dismissModal();

  const root = $('#modalRoot');
  const bodyEl = $('#modalBody');
  const footEl = $('#modalFoot');

  $('#modalTitle').textContent = title;
  bodyEl.innerHTML = '';
  footEl.innerHTML = '';

  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body) bodyEl.append(body);

  for (const btn of buttons) {
    footEl.append(
      el('button', {
        class: `btn ${btn.primary ? 'primary' : ''} ${btn.danger ? 'danger' : ''}`,
        text: btn.label,
        onClick: () => btn.onClick?.(dismissThis, bodyEl),
      })
    );
  }

  root.querySelector('.modal').classList.toggle('wide', !!wide);
  root.hidden = false;
  lastFocus = document.activeElement;
  openToken = token;
  activeClose = closeModal;
  activeDismiss = onClosed || null;
  activeGuard = canClose || null;
  onOpen?.(bodyEl);

  // A hidden file picker is an input too, but it cannot take the focus — and
  // focus left on the button that opened the dialog is behind it.
  const firstInput = bodyEl.querySelector('input:not([type="file"]):not([hidden]), textarea, select');
  firstInput?.focus();
  firstInput?.select?.();
  if (!root.contains(document.activeElement)) {
    (footEl.querySelector('.btn.primary') || focusables()[0])?.focus();
  }
  return closeThis;
}

/** Whether a dialog is on screen, so the editor's own keys can stand aside. */
export function isModalOpen() {
  return !!activeClose;
}

/** Close unless the dialog says it cannot be left yet. */
export function dismissModal() {
  if (!activeClose) return false;
  const answer = activeGuard ? activeGuard() : true;
  if (answer !== true) {
    if (typeof answer === 'string') toast(answer, 'warn');
    return false;
  }
  closeModal();
  return true;
}

export function closeModal() {
  const root = $('#modalRoot');
  if (root) root.hidden = true;
  activeClose = null;
  openToken = null;
  activeGuard = null;
  // Whatever opened the dialog gets the keyboard back; otherwise focus is left
  // on a button that no longer exists and the next Tab restarts from the top.
  const restore = lastFocus;
  lastFocus = null;
  if (restore && document.contains(restore)) restore.focus?.();
  // Escape and the ✕ bypass the buttons entirely, so every close has to run
  // through here: a dialog that owes its caller an answer would otherwise
  // leave a promise that can never settle.
  const closed = activeDismiss;
  activeDismiss = null;
  closed?.();
  const waiting = whenClosed;
  whenClosed = [];
  waiting.forEach((resolve) => resolve());
}

/**
 * Resolves once no dialog is on screen. A question asked after an await can
 * come up while the user has another dialog open; put in its place, it took
 * down a running batch's only way to stop, and handed the editor back while
 * the run still held the card. It waits its turn instead.
 */
async function screenFree() {
  while (activeClose) await new Promise((resolve) => { whenClosed.push(resolve); });
}

export async function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', danger = false }) {
  await screenFree();
  return new Promise((resolve) => {
    let answer = false;
    openModal({
      title,
      onClosed: () => resolve(answer),
      body: el('p', { text: message, style: 'margin:0;color:var(--text-dim);line-height:1.6' }),
      buttons: [
        { label: 'Cancel', onClick: (close) => close() },
        {
          label: confirmLabel,
          primary: !danger,
          danger,
          onClick: (close) => { answer = true; close(); },
        },
      ],
    });
  });
}

export async function promptDialog({ title = 'Enter a value', label = '', value = '', confirmLabel = 'OK', hint = '' }) {
  await screenFree();
  return new Promise((resolve) => {
    let answer = null;
    const input = el('input', { type: 'text', value, spellcheck: 'false' });
    const body = el('div', { class: 'stack' }, [
      el('label', { class: 'field' }, [el('span', { text: label }), input]),
      hint ? el('p', { class: 'hint', text: hint }) : null,
    ]);
    const accept = (close) => {
      answer = input.value.trim();
      close();
    };
    input.addEventListener('keydown', (e) => {
      // Enter also ends a word being composed (Japanese, Chinese, Korean).
      if (e.key === 'Enter' && !e.isComposing) accept(closeModal);
    });
    openModal({
      title,
      onClosed: () => resolve(answer),
      body,
      buttons: [
        { label: 'Cancel', onClick: (close) => close() },
        { label: confirmLabel, primary: true, onClick: accept },
      ],
    });
  });
}

export function initDialogs() {
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) dismissModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeClose) {
      e.preventDefault();
      dismissModal();
      return;
    }
    // aria-modal only marks the rest of the page inert for assistive tech; it
    // does nothing to Tab, so the trap has to be built by hand or the keyboard
    // walks off into the editor behind the dialog.
    if (e.key !== 'Tab' || !activeClose) return;
    const items = focusables();
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const here = document.activeElement;
    if (!$('#modalRoot').contains(here)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && here === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && here === last) {
      e.preventDefault();
      first.focus();
    }
  });
}
