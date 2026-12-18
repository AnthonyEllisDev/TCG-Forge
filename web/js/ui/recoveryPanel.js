/*
 * Offering back the unsaved work an earlier session left behind, and saying
 * where this session's own copy is kept.
 *
 * The offer is a button in the status bar, not a dialog at start-up: a second
 * tab opened beside a working one sees that tab's copy too, and must not be
 * stopped at the door by it.
 */

import { $, el } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { state } from '../core/state.js';
import { forget, leftBehind, restoreCopy, startRecovery } from '../core/recovery.js';
import { closeModal, openModal, toast } from './dialogs.js';

let copies = [];

export async function initRecovery() {
  const notice = $('#recoveryNotice');
  notice?.addEventListener('click', () => openRecoveryDialog());
  bus.on(EVT.RECOVERY, ({ kept, savedAt }) => {
    $('#dirtyDot').title = kept
      ? `Unsaved changes — a copy is kept in workspace/.recovery (${new Date(savedAt).toLocaleTimeString()})`
      : 'Unsaved changes';
  });
  startRecovery();
  copies = await leftBehind();
  showNotice();
  if (copies.length) {
    toast(`Unsaved work from ${when(copies[0].savedAt)} was kept. Restore it from the status bar.`, 'warn', 7000);
  }
}

function when(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'an earlier session' : date.toLocaleString();
}

function showNotice() {
  const notice = $('#recoveryNotice');
  if (!notice) return;
  const hadFocus = document.activeElement === notice;
  notice.hidden = !copies.length;
  if (hadFocus) keepKeyboard();
  notice.textContent = copies.length === 1
    ? 'Unsaved work was kept — restore…'
    : `${copies.length} copies of unsaved work were kept — restore…`;
}

/* Hiding the button that holds the keyboard — or closing the dialog it
   opened, which hands focus back to it — drops focus to the page, and the
   next Tab starts again from the top. Restored work is unsaved, so Save is
   where the keyboard goes next. */
function keepKeyboard() {
  const notice = $('#recoveryNotice');
  // A button in a dialog that has just closed still holds focus until the
  // browser next lays out the page, so ask whether it can be seen.
  const active = document.activeElement;
  const lost = !active || active === document.body || active.checkVisibility?.() === false;
  if (notice?.hidden && lost) $('[data-action="save-project"]')?.focus();
}

function describe(copy) {
  if (copy.error) return `Cannot be read: ${copy.error}`;
  const cards = copy.cards === 1 ? '1 card' : `${copy.cards} cards`;
  const from = copy.from ? `from ${copy.from}` : 'never saved';
  return `${cards} · ${from} · kept ${when(copy.savedAt)}`;
}

/* The list was read when this page started; another tab may have saved,
   restored or discarded since. A copy that has gone is taken off the list and
   said so, rather than offered or reported as an error. */
async function lookAgain() {
  copies = await leftBehind();
  showNotice();
}

function goneElsewhere(copy) {
  return !copies.some((c) => c.path === copy.path);
}

export async function openRecoveryDialog() {
  await lookAgain();
  const list = el('div', { class: 'list recovery-list', id: 'recoveryList' });
  const status = el('p', { class: 'hint', id: 'recoveryStatus', role: 'status' });
  const body = el('div', { class: 'stack' }, [
    el('p', {
      class: 'hint',
      text: 'While a project has unsaved changes, a copy is kept in workspace/.recovery. '
        + 'These were left by a session that closed without saving. Restoring opens the work '
        + 'unsaved, under the file it came from, so Save puts it back there.',
    }),
    state.dirty
      ? el('p', { class: 'hint warn', text: 'The card on screen has unsaved changes. Restoring replaces it.' })
      : null,
    list,
    status,
  ]);

  let restoring = false;
  const render = () => {
    list.innerHTML = '';
    if (!copies.length) {
      list.append(el('p', { class: 'hint', text: 'Nothing left to restore.' }));
      return;
    }
    copies.forEach((copy, index) => {
      let sure = false;
      const discard = el('button', {
        class: 'btn danger',
        id: `recoveryDiscard_${index}`,
        text: 'Discard',
        onClick: async () => {
          // Discarding deletes the copy outright, so it takes a second press
          // rather than a second dialog over this one.
          if (!sure) {
            sure = true;
            discard.textContent = 'Discard for good';
            status.textContent = `Press again to delete the copy of “${copy.name}”.`;
            return;
          }
          try {
            await forget(copy.path);
          } catch (err) {
            await lookAgain();
            if (!goneElsewhere(copy)) {
              status.textContent = `Could not discard it: ${err.message}`;
              return;
            }
          }
          copies = copies.filter((c) => c !== copy);
          status.textContent = `Discarded “${copy.name}”.`;
          showNotice();
          render();
          (list.querySelector('button') || $('#modalFoot button'))?.focus();
        },
      });
      const restore = el('button', {
        class: 'btn primary',
        id: `recoveryRestore_${index}`,
        text: 'Restore',
        disabled: !!copy.error,
        onClick: async () => {
          // A second press while the first is still opening the copy would
          // open it twice and try to delete it twice.
          if (restoring) return;
          restoring = true;
          list.querySelectorAll('button').forEach((button) => { button.disabled = true; });
          try {
            const { missingArt } = await restoreCopy(copy.path);
            copies = copies.filter((c) => c !== copy);
            closeModal();
            showNotice();
            const missing = missingArt?.length ? ` · ${missingArt.length} picture(s) could not be found` : '';
            toast(`Restored “${copy.name}” — not saved yet${missing}.`, missingArt?.length ? 'warn' : 'ok', 6000);
          } catch (err) {
            await lookAgain();
            status.textContent = goneElsewhere(copy)
              ? `“${copy.name}” is no longer there — it was saved or discarded in another tab.`
              : `Could not restore it: ${err.message}`;
            render();
          } finally {
            restoring = false;
          }
        },
      });
      list.append(
        el('div', { class: 'recovery-row' }, [
          el('div', { class: 'recovery-text' }, [
            el('strong', { text: copy.name }),
            el('span', { class: 'hint', text: describe(copy) }),
          ]),
          restore,
          discard,
        ])
      );
    });
  };
  render();

  openModal({
    title: 'Unsaved work that was kept',
    body,
    wide: true,
    buttons: [{ label: 'Not now', onClick: (close) => close() }],
    onClosed: keepKeyboard,
  });
}
