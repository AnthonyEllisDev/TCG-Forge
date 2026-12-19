/*
 * Unsaved work kept on disk.
 *
 * While the project has unsaved changes, a copy of it — the same file a save
 * would write — is kept in workspace/.recovery, one file per open tab, and
 * removed again once the work is saved or deliberately thrown away. A tab
 * that dies without saving (a browser crash, a closed launcher window, a
 * power cut) leaves its copy behind, and the next start offers it back.
 *
 * The copy is never the project file itself: writing over a file the user
 * chose to save, with work they never chose to save, would be its own way of
 * losing work.
 */

import { api } from './api.js';
import { bus, EVT } from '../util/bus.js';
import { state } from './state.js';
import { editor } from './editor.js';
import { history } from './history.js';
import { isSwitching, settled } from './cards.js';
import { isRendering } from './batch.js';
import { openProjectData, PROJECT_FORMAT, serializeProject } from './project.js';

export const RECOVERY_FOLDER = '.recovery';
export const RECOVERY_FORMAT = 'tcgforge.recovery';

/* How long the work has to sit still before a copy is written, and how long
   a stream of edits may hold one off. A copy mid-word is worthless; an hour
   of steady dragging with no copy at all is the thing this exists to stop. */
const QUIET_MS = 2000;
const LONGEST_WAIT_MS = 15000;
const TICK_MS = 1000;
/* How often a tab whose copy is up to date looks to see it is still there.
   Another tab offers every copy but its own, and its Restore or Discard
   removes this one while this tab still holds the work. */
const CHECK_MS = 5000;

// A name of its own per tab, so two tabs never write over each other's copy.
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const ownPath = `${RECOVERY_FOLDER}/${session}.json`;

let written = null;        // the revision the copy on disk holds, if any
let seenRevision = -1;
let changedAt = 0;
let pendingSince = 0;
let writing = null;        // the write in flight, so two never overlap
let removing = null;       // the removal in flight, so it cannot take a newer copy
let trying = false;        // a timed copy is on its way
let timer = null;
let checking = false;      // a look for the copy is on its way
let checkedAt = 0;

/* ----------------------------------------------------------- keep a copy -- */

/** Start keeping copies. Does nothing without the local server. */
export function startRecovery() {
  if (timer || !api.online) return;
  timer = setInterval(tick, TICK_MS);
  // Saved, or thrown away by New / Open: the copy says nothing any more.
  bus.on(EVT.PROJECT, () => {
    if (!state.dirty && written !== null) forgetOwn();
  });
}

function tick() {
  if (!state.dirty) return;
  if (state.revision === written) {
    stillKept();
    return;
  }
  const now = Date.now();
  if (state.revision !== seenRevision) {
    seenRevision = state.revision;
    changedAt = now;
    pendingSince ||= now;
  }
  if (now - changedAt < QUIET_MS && now - pendingSince < LONGEST_WAIT_MS) return;
  // A copy waiting for a switch to land is still this tick's copy; another
  // tick must not start a second one beside it.
  if (trying) return;
  trying = true;
  keepCopy().catch(() => {}).finally(() => { trying = false; });
}

/* A copy taken away by another tab is written again, as if the work had just
   changed: the tooltip must not go on saying it is kept. A read, not a write,
   so a quiet tab costs the disk nothing. */
async function stillKept() {
  const now = Date.now();
  if (checking || writing || trying || now - checkedAt < CHECK_MS) return;
  checking = true;
  checkedAt = now;
  const revision = written;
  try {
    // The whole folder gone (deleted by hand, or binned) took the copy too.
    const entries = await api.listFolder(RECOVERY_FOLDER).catch((err) => {
      if (err.status === 404) return [];
      throw err;
    });
    if (written !== revision || writing || !state.dirty) return;
    if (entries.some((entry) => entry.path === ownPath)) return;
    written = null;
    seenRevision = -1;
    pendingSince = 0;
    bus.emit(EVT.RECOVERY, { kept: false });
  } catch (err) {
    console.warn('[recovery] could not look for the copy', err);
  } finally {
    checking = false;
  }
}

/** Whether the canvas is the user's card right now, and nothing is moving it. */
function canvasIsTheCard() {
  // A run draws spreadsheet rows on the canvas and renames the project after
  // each; a switch or an undo is halfway between two states of it. Reading the
  // layers drops a multi-layer selection for a moment, which would let go of
  // the layers under the user's drag; the next tick tries again.
  return !isRendering() && !isSwitching() && !history.locked && !editor.isDragging();
}

/**
 * Write the copy now, if there is unsaved work. Resolves to the path written,
 * or null when there was nothing to keep or the canvas was busy.
 */
export async function keepCopy() {
  if (writing) await writing.catch(() => {});
  if (!api.online || !state.dirty) return null;
  await history.settled();
  await settled();
  if (!state.dirty || !canvasIsTheCard()) return null;
  const revision = state.revision;
  writing = (async () => {
    const project = await serializeProject();
    // An earlier copy still being removed would take this one with it.
    if (removing) await removing;
    await api.writeJSON(ownPath, {
      format: RECOVERY_FORMAT,
      version: 1,
      savedAt: new Date().toISOString(),
      path: state.project.path,
      project,
    });
    written = revision;
    pendingSince = 0;
    bus.emit(EVT.RECOVERY, { kept: true, savedAt: Date.now() });
  })();
  try {
    await writing;
  } catch (err) {
    // A failed copy is retried at the next change; the save itself is the
    // user's to make, and it reports its own failures.
    console.warn('[recovery] could not keep a copy', err);
    return null;
  } finally {
    writing = null;
  }
  // Saved while the copy was being written: the copy is already stale.
  if (!state.dirty) await forgetOwn();
  return ownPath;
}

async function forgetOwn() {
  if (writing) await writing.catch(() => {});
  if (written === null || state.dirty) return;
  written = null;
  pendingSince = 0;
  bus.emit(EVT.RECOVERY, { kept: false });
  removing = forget(ownPath)
    .catch((err) => console.warn('[recovery] could not remove the copy', err))
    .finally(() => { removing = null; });
  await removing;
}

/* --------------------------------------------------------- offer it back -- */

/**
 * The copies other tabs left behind, newest first:
 * `[{path, name, savedAt, from, cards}]`. A copy that cannot be read is
 * listed with `error` rather than hidden — it may still be the only one.
 */
export async function leftBehind() {
  if (!api.online) return [];
  let entries;
  try {
    entries = await api.listFolder(RECOVERY_FOLDER);
  } catch {
    return []; // no folder: nothing was ever kept
  }
  const found = [];
  for (const entry of entries) {
    if (entry.dir || !entry.name.endsWith('.json') || entry.path === ownPath) continue;
    try {
      const data = await api.readJSON(entry.path);
      if (data?.format !== RECOVERY_FORMAT || data.project?.format !== PROJECT_FORMAT) {
        throw new Error('not a kept copy of a project');
      }
      found.push({
        path: entry.path,
        name: data.project.name || 'Untitled Card',
        savedAt: data.savedAt || entry.modified,
        from: data.path || null,
        cards: Array.isArray(data.project.cards) ? data.project.cards.length : 1,
      });
    } catch (err) {
      found.push({ path: entry.path, name: entry.name, savedAt: entry.modified, error: err.message });
    }
  }
  return found.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

/**
 * Open a copy left behind as the project on screen, unsaved, under the file
 * it came from (if it had one), so Save puts it back where it belongs. The
 * copy is removed only once this tab has written its own: until then the
 * restored work would exist nowhere but in this page.
 */
export async function restoreCopy(path) {
  const data = await api.readJSON(path);
  if (data?.format !== RECOVERY_FORMAT) throw new Error('Not a kept copy of a project.');
  const result = await openProjectData(data.project, { path: data.path || null });
  state.setDirty(true);
  // A copy that could not be written leaves the old one in place, to be
  // offered again rather than lost.
  if (await keepCopy().catch(() => null)) {
    await forget(path).catch((err) => console.warn('[recovery] could not remove the copy', err));
  }
  return result;
}

/** Throw a copy away for good. */
export function forget(path) {
  return api.post('/api/forget', { path });
}
