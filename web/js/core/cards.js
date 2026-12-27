/*
 * Multi-card projects — one layout, many cards.
 *
 * A card is not a canvas. It is the values that go into the layout's slots:
 * `{ title: 'Ember Wyrm', art: 'assets/art/wyrm.png', stats: '' }`. The canvas
 * is the layout with the active card's values in it, so everything that is not
 * a slot — the frame, the ornaments, a font size — is shared by every card,
 * and a set-wide change is one edit. That is how a spreadsheet row already
 * reaches a card in a batch run, which is why this module is mostly
 * `applyRow()` pointed at the project instead of at a file.
 *
 * The canvas is the truth for the card on screen: its stored values are only
 * read when some other card is shown, and are written back from the slots on
 * every switch and every save.
 *
 * A card may also change a layer for itself alone — nudge the title, turn a
 * badge, recolour a plate (`overrides`, keyed by the layer's `tcgId`). Such a
 * layer carries the layout's own values in `tcgBase` while its card is shown;
 * every other card, and every file, sees the layout.
 *
 * How a card's artwork sits in its window — zoomed, moved, turned — is the
 * card's too (`framing`, keyed by slot). The art layer is replaced from card
 * to card, so that is kept as a relation to the window, not as a layer.
 */

import { api } from './api.js';
import { bus, EVT } from '../util/bus.js';
import { state } from './state.js';
import { editor, formatShowIf, parseShowIf } from './editor.js';
import { history } from './history.js';
import { applyRow, isRendering, runBatch, toCSV } from './batch.js';
import { collapseIcons, expandIcons } from './icons.js';
import { plainText } from './markup.js';
import { fileNameKeys, nameKey, namesFromFiles } from './fileNames.js';
import { readQuantity } from './printSheet.js';
import { SET_LIST_FILE, setListHTML } from './setList.js';
import {
  applyFraming,
  cleanFraming,
  collectFields,
  isImageSlot,
  isPlacedArt,
  readFraming,
} from './templates.js';
import { OVERRIDE_KEYS, overrideKeysFor, revertToLayout } from './objects.js';
import { fillOf, isGradient, paintFill } from './effects.js';
import { slugify, uid } from '../util/dom.js';

/**
 * A project holding more than this is almost certainly a mistyped import, so
 * adding cards stops here. A file that already holds more is read whole.
 */
export const MAX_CARDS = 1000;

/* ------------------------------------------------------------------ list -- */

/** The card list, built from the canvas the first time anything asks. */
export function cardList() {
  const project = state.project;
  if (!Array.isArray(project.cards) || !project.cards.length) {
    project.cards = [{ id: uid('card'), values: {} }];
    project.activeCard = 0;
  }
  project.activeCard = Math.min(Math.max(0, project.activeCard | 0), project.cards.length - 1);
  return project.cards;
}

export const activeIndex = () => (cardList(), state.project.activeCard);

/**
 * How many copies of a card the deck wants. A card is still one design, drawn
 * once; the count only matters where cards are laid out or listed — the print
 * sheet and the deck list an export writes beside its images. A record with no
 * count is one of itself, which is every card saved before counts existed.
 */
export const qtyOf = (card) => readQuantity(card?.qty);

/** Every card's count, in order. */
export const cardQuantities = () => cardList().map(qtyOf);

/** Set how many of a card the deck wants. Returns the count it settled on. */
export function setCardQty(index, value) {
  const cards = cardList();
  const card = cards[index];
  if (!card) return 1;
  const qty = readQuantity(value);
  if (qtyOf(card) === qty) return qty;
  card.qty = qty;
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return qty;
}

/**
 * A card's notes: words about the card that are never drawn on it — a
 * playtest result, a rules question, a reminder to redo the art. Like the
 * count, they live on the record and not on the canvas, so a switch, a
 * render or an undo cannot touch them. Notes that are only spaces are none.
 */
export const MAX_NOTES = 10000;
export const notesOf = (card) => readNotes(card?.notes);

function readNotes(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  return value.slice(0, MAX_NOTES);
}

/** Set a card's notes. Returns what was kept. */
export function setCardNotes(index, value) {
  const cards = cardList();
  const card = cards[index];
  if (!card) return '';
  const notes = readNotes(value);
  if (notesOf(card) === notes) return notes;
  if (notes) card.notes = notes;
  else delete card.notes;
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return notes;
}

/** Every slot on the layout, and whether it takes words or artwork. */
export function slotKinds() {
  const kinds = new Map();
  const ids = [...(state.project.fields || []).map((f) => f.id), ...collectFields().map((f) => f.id)];
  for (const slot of ids) {
    if (kinds.has(slot)) continue;
    const targets = editor.findBySlot(slot);
    if (targets.length) kinds.set(slot, isImageSlot(targets) ? 'image' : 'text');
  }
  return kinds;
}

/**
 * Read the card on screen out of its slots.
 *
 * Artwork is stored by workspace path, or as the data URL itself when it never
 * had one (placed without the local server). An art slot showing the layout's
 * own layer — the dashed box, or a picture the template ships — is `null`:
 * "no art of its own".
 */
export function captureValues({ remembered = true } = {}) {
  const values = {};
  for (const [slot, kind] of slotKinds()) {
    const target = editor.findBySlot(slot)[0];
    if (kind === 'text') {
      values[slot] = String(target.text ?? '');
    } else if (isPlacedArt(target)) {
      values[slot] = artValue(target);
    } else {
      values[slot] = null;
    }
  }
  // A picture that would not load stays on the card's record even though the
  // slot shows the placeholder, so visiting the card does not forget it.
  // A batch row on the canvas is not that card, and has no such picture.
  if (!remembered) return values;
  for (const [slot, value] of Object.entries(unresolved)) {
    if (values[slot] === null) values[slot] = value;
  }
  return values;
}

/**
 * How a card refers to its artwork: the workspace path, never the address the
 * browser resolved it to — that has the port in it, and the port changes.
 */
function artValue(img) {
  const src = img.getSrc?.() || '';
  // A project saved with its pictures embedded opens with the picture itself
  // in the layer and its old path beside it. The other cards hold the
  // picture too; this one must not swap it for a path that may not exist on
  // this computer.
  if (src.startsWith('data:')) return src;
  if (img.tcgAsset) return img.tcgAsset;
  const files = `${location.origin}/files/`;
  if (!src.startsWith(files)) return src || null;
  // The address is percent-encoded; the card stores the file's own path.
  const path = src.slice(files.length);
  try {
    return decodeURIComponent(path) || null;
  } catch {
    return path || null;
  }
}

/** Artwork a card names that could not be loaded when it was last shown. */
let unresolved = {};

// Placing a picture over a missing one forgets it (forgetMissingArt); an undo
// that brings the placeholder back has to bring back the path it stood for,
// or the card's next capture reads "no art" and the path is lost.
history.keep('unresolvedArt', {
  read: () => ({ ...unresolved }),
  write: (value) => { unresolved = value && typeof value === 'object' ? { ...value } : {}; },
});

/**
 * The user put other artwork in a slot, or none: the picture the card on
 * screen could not load is no longer its art. Left behind, it came back the
 * moment the slot showed its placeholder again (Clear) and was saved.
 */
export function forgetMissingArt(slot) {
  delete unresolved[slot];
}

/**
 * A card switch in progress. The pointer already names the incoming card while
 * the canvas is still being filled with it, so for that moment the canvas is
 * neither card and must not be read into either.
 */
let switching = null;

/**
 * Artwork the user has placed that is still loading. A switch that started
 * meanwhile would carry the picture onto the incoming card, so switches and
 * renders wait for these as they wait for a switch.
 */
const placing = new Set();

/** Whether no card switch, and no placing of art, is in progress right now. */
export const isSettled = () => !switching && !placing.size;

/**
 * Resolves once no card switch, and no placing of art, is in progress.
 *
 * Everything waiting wakes together, and the first to wake may start a switch
 * before the next one runs. So whatever goes on to read or replace the canvas
 * asks again: `while (!isSettled()) await settled();`. A save that waited only
 * once read the card being left into the record of the one being shown.
 */
export async function settled() {
  while (!isSettled()) {
    await (switching || Promise.allSettled([...placing]));
  }
}

/**
 * Place artwork on the card on screen, holding back any switch until it has
 * landed. `work` starts once no switch is drawing and every placement started
 * before it has landed, so it always lands on the card that was showing when
 * it began. The placement counts for `settled()` from the moment it is asked
 * for — a render started straight after it must wait for it too, not read the
 * card while the placement is still waiting its turn.
 */
export function placeArt(work) {
  const earlier = [...placing];
  const job = (async () => {
    await Promise.allSettled(earlier);
    while (switching) await switching;
    return work();
  })();
  placing.add(job);
  const done = () => placing.delete(job);
  job.then(done, done);
  return job;
}

/** True while a card switch is drawing the incoming card. */
export const isSwitching = () => !!switching;

/** Write the card on screen back into the list. */
export function syncActive() {
  const cards = cardList();
  // Mid-switch the outgoing card has already been written back and the
  // incoming one's record is still the truth.
  if (switching) return cards;
  const card = cards[state.project.activeCard];
  card.values = captureValues();
  const overrides = captureOverrides();
  if (Object.keys(overrides).length) card.overrides = overrides;
  else delete card.overrides;
  const framing = captureFraming() || {};
  // Art that would not load shows the placeholder, which has no framing; the
  // picture is still the card's, and so is how it was framed.
  for (const slot of Object.keys(unresolved)) {
    const kept = card.framing?.[slot];
    if (kept && !(slot in framing) && !isPlacedArt(editor.findBySlot(slot)[0])) framing[slot] = kept;
  }
  if (Object.keys(framing).length) card.framing = framing;
  else delete card.framing;
  return cards;
}

/* --------------------------------------------------------------- framing -- */

/* ---------------------------------------------------------- slot names -- */

/**
 * Start renaming the slot a layer carries. Every other card keeps its words
 * for that layer under the slot's name, so the rename has to carry them, and
 * a layer whose condition names the slot has to follow it. Without that, the
 * next visit to another card read the renamed slot as empty and wrote the
 * emptiness back over its words.
 *
 * The name is typed a key at a time, and "rules2" passes through "rules",
 * which may be another field. So every step is worked out from the records as
 * they stood when the rename began, never from the step before, and the old
 * name's words are copied rather than moved: an undo that puts the old name
 * back finds them where they were.
 */
export function beginSlotRename(obj) {
  const cards = cardList();
  const from = obj?.tcgSlot || '';
  // A slot another layer still carries keeps its conditions; they are that
  // layer's as much as this one's.
  const shared = !!from && editor.findBySlot(from).some((o) => o !== obj);
  return {
    obj,
    from,
    cards,
    active: state.project.activeCard,
    records: cards.map((card) => ({
      values: { ...card.values },
      framing: card.framing ? { ...card.framing } : undefined,
    })),
    unresolved: { ...unresolved },
    fields: !from || shared ? null : (state.project.fields || []).slice(),
    conditions: !from || shared
      ? []
      : editor.objects()
        .filter((o) => o !== obj && parseShowIf(o.tcgShowIf)?.slot === from)
        .map((o) => ({ obj: o, rule: o.tcgShowIf })),
  };
}

/**
 * Carry a rename begun with beginSlotRename() to the name `to`. False when
 * the rename no longer describes the project — another card is on screen,
 * the list was replaced, the layer left the canvas — and a new one has to
 * begin from what is there now.
 */
export function renameSlot(rename, to) {
  if (!rename || switching || isRendering()) return false;
  if (rename.cards !== state.project.cards || rename.active !== state.project.activeCard) return false;
  if (!rename.obj?.canvas) return false;
  const { from } = rename;
  if (!from) return true;
  const name = String(to ?? '').trim();
  // A name another layer already carries is that field: this layer joins it
  // and shows its words, which are not overwritten.
  const joins = !!name && editor.findBySlot(name).some((o) => o !== rename.obj);
  const carry = !!name && name !== from && !joins;
  const moved = (kept) => {
    if (!kept) return kept;
    const next = { ...kept };
    if (carry && from in kept) next[name] = kept[from];
    return next;
  };
  rename.cards.forEach((card, index) => {
    // The card on screen is the canvas; its record is read from it.
    if (index === rename.active) return;
    const kept = rename.records[index];
    card.values = moved(kept.values);
    const framing = moved(kept.framing);
    if (framing && Object.keys(framing).length) card.framing = framing;
    else delete card.framing;
  });
  unresolved = moved(rename.unresolved);
  // The field keeps its label, kind and place under the new name. The old
  // entry stays beside it, as the old key does on the cards, so an undo of
  // the rename finds it again.
  if (rename.fields) {
    const list = rename.fields.filter((f) => !carry || f.id !== name);
    const at = list.findIndex((f) => f.id === from);
    if (carry && at >= 0) list.splice(at, 0, { ...list[at], id: name });
    state.project.fields = list;
  }
  // A name a condition would read back as something else ("a=b", "!a") is
  // not written into one; the condition keeps the old name.
  const readable = !!name && name !== from && !name.includes('=') && !name.startsWith('!');
  for (const { obj, rule } of rename.conditions) {
    obj.set('tcgShowIf', readable ? formatShowIf({ ...parseShowIf(rule), slot: name }) : rule);
  }
  return true;
}

/** How the card on screen frames its artwork, by slot; null when all is plain. */
function captureFraming() {
  const out = {};
  readLayers(() => {
    for (const [slot, kind] of slotKinds()) {
      if (kind !== 'image') continue;
      const framing = readFraming(editor.findBySlot(slot)[0]);
      if (framing) out[slot] = framing;
    }
  });
  return Object.keys(out).length ? out : null;
}

/**
 * Frame the artwork on screen as a card says. Every art slot is set, not
 * only the ones the card names: a picture carried over from the previous
 * card (same file, so not reloaded) would otherwise keep that card's zoom.
 */
export function showFraming(framing) {
  for (const [slot, kind] of slotKinds()) {
    if (kind !== 'image') continue;
    applyFraming(editor.findBySlot(slot)[0], framing?.[slot] || null);
  }
  editor.canvas?.requestRenderAll();
}

/** A card's framing as read from a file: `{}` when it has none. */
function readFramingMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const framing = {};
  for (const [slot, value] of Object.entries(raw)) {
    const clean = cleanFraming(value);
    if (clean) framing[slot] = clean;
  }
  return Object.keys(framing).length ? { framing } : {};
}

/* -------------------------------------------------------------- overrides -- */

/**
 * Whether a layer can be changed for one card. Artwork slots cannot: the
 * picture is replaced on every card, and how a card crops its art is a
 * different question from where a layer sits. Nor can anything inside a
 * group, which moves as the layout's.
 */
export function canOverride(obj) {
  if (!obj?.tcgId || obj.group || obj.type === 'activeselection') return false;
  if (!editor.objects().includes(obj)) return false;
  return !(obj.tcgSlot && isImageSlot(editor.findBySlot(obj.tcgSlot)));
}

/** The layout's values for what a card may change about this layer. */
function layoutValues(obj) {
  return Object.fromEntries(overrideKeysFor(obj).map((key) => [key, obj[key]]));
}

/**
 * A card's own gradient is kept as effects.fillOf() reads it: plain JSON with
 * stops, which paintFill() lays again across the layer as the card has it.
 */
function plainGradient(value) {
  const stops = value?.gradient ? value.gradient.colorStops : value?.colorStops;
  return value && typeof value === 'object' && Array.isArray(stops) && stops.length > 0;
}

/** Keep only what a card may change, in a shape that can be set. */
function cleanPatch(patch) {
  const out = {};
  for (const key of OVERRIDE_KEYS) {
    const value = patch?.[key];
    if (key === 'fill') {
      if (typeof value === 'string') out.fill = value;
      else if (plainGradient(value)) out.fill = JSON.parse(JSON.stringify(value));
    } else if (key === 'tcgFitHeight') {
      if (Number.isFinite(value) && value > 0) out[key] = value;
    } else if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * Where a layer sits, read in card coordinates. A member of a multi-layer
 * selection holds coordinates relative to the selection, so the selection is
 * dropped for the reading and put back after.
 */
function readLayers(read) {
  const members = editor.memberSelection();
  try {
    return read();
  } finally {
    if (members.length > 1) editor.select(members);
  }
}

/** What the card on screen has changed for itself, as sparse patches. */
function captureOverrides() {
  const out = {};
  const changed = editor.objects().filter((obj) => obj.tcgBase && obj.tcgId);
  if (!changed.length) return out;
  readLayers(() => {
    for (const obj of changed) {
      const patch = {};
      for (const [key, base] of Object.entries(obj.tcgBase)) {
        if (obj[key] === base) continue;
        // A gradient is a live object; the record keeps what draws it again.
        patch[key] = key === 'fill' && isGradient(obj.fill) ? fillOf(obj) : obj[key];
      }
      // A layer marked with nothing changed yet is still marked: the next
      // nudge belongs to this card.
      out[obj.tcgId] = cleanPatch(patch);
    }
  });
  return out;
}

/**
 * Show a card's own changes on the layout: every layer goes back to the
 * layout first, then each patch is laid over its layer. Layers a patch names
 * that are no longer on the layout are passed over.
 */
export function showOverrides(overrides) {
  const touched = editor.objects().filter((obj) => revertToLayout(obj));
  for (const [id, patch] of Object.entries(overrides || {})) {
    const obj = editor.objects().find((o) => o.tcgId === id);
    if (!canOverride(obj)) continue;
    const base = layoutValues(obj);
    const own = Object.fromEntries(Object.entries(cleanPatch(patch)).filter(([key]) => key in base));
    const gradient = typeof own.fill === 'object' ? own.fill : null;
    if (gradient) delete own.fill;
    obj.set({ tcgBase: base, ...own });
    obj.initDimensions?.();
    // After the size, which a gradient laid in pixels is stretched across.
    if (gradient) paintFill(obj, gradient);
    obj.setCoords();
    touched.push(obj);
  }
  // A text box given another width wraps differently, and auto-fit has to
  // measure it again.
  new Set(touched).forEach((obj) => { if (obj.tcgAutoFit) editor.autoFitText(obj); });
  editor.canvas?.requestRenderAll();
}

/** Whether a layer is changed on the card on screen alone. */
export const isOverridden = (obj) => !!obj?.tcgBase;

/**
 * Make a layer the card on screen's own, or give it back to the layout.
 * Handing it back puts it where the layout has it — the card's change is
 * dropped, not spread to the rest of the set.
 */
export function setOverride(obj, on) {
  if (on) {
    if (!canOverride(obj) || obj.tcgBase) return false;
    obj.set('tcgBase', layoutValues(obj));
  } else if (!revertToLayout(obj)) {
    return false;
  } else if (obj.tcgAutoFit) {
    // Back at the layout's width and box, the words are fitted to those.
    editor.autoFitText(obj);
  }
  editor.canvas.requestRenderAll();
  editor.touch();
  editor.emitSelection();
  return true;
}

/* ------------------------------------------------------ a card's own -- */

/**
 * What a card has changed for itself: layers made its own (*Only on this
 * card*, counted even before they are moved — the next nudge is the card's),
 * and art slots framed their own way. The card on screen is read from the
 * canvas, since its record is only brought up to date on a switch — unless the
 * canvas is not that card just now (a switch drawing, a run borrowing it).
 */
export function ownChanges(index = activeIndex()) {
  const card = cardList()[index];
  if (!card) return { layers: 0, art: 0 };
  if (index === state.project.activeCard && !switching && !isRendering()) {
    let art = 0;
    for (const [slot, kind] of slotKinds()) {
      if (kind === 'image' && readFraming(editor.findBySlot(slot)[0])) art += 1;
    }
    return { layers: editor.objects().filter((obj) => obj.tcgBase && obj.tcgId).length, art };
  }
  return { layers: Object.keys(card.overrides || {}).length, art: Object.keys(card.framing || {}).length };
}

/** `ownChanges()` in words: "2 layers, framed art"; '' when there are none. */
export function describeOwnChanges({ layers, art }) {
  const parts = [];
  if (layers) parts.push(`${layers} layer${layers === 1 ? '' : 's'}`);
  if (art) parts.push(art === 1 ? 'framed art' : `${art} framed pictures`);
  return parts.join(', ');
}

/**
 * Put the card on screen back to the layout: every layer it made its own goes
 * back to the layout's, and its art back to the plain cover fit. One undo
 * step, like any other edit. Returns what was reset, or `null` when there was
 * nothing to reset or the canvas is not the card's just now.
 */
export function resetOwnChanges() {
  if (switching || isRendering()) return null;
  const own = ownChanges();
  if (!own.layers && !own.art) return null;
  // The layout's values are card coordinates, and a layer inside a
  // multi-layer selection holds selection-relative ones.
  readLayers(() => {
    const touched = editor.objects().filter((obj) => revertToLayout(obj));
    touched.forEach((obj) => { if (obj.tcgAutoFit) editor.autoFitText(obj); });
    showFraming(null);
  });
  editor.touch();
  editor.emitSelection();
  return own;
}

/* ---------------------------------------------------------- missing art -- */

/** A card value that names a workspace file, not a picture held inline. */
const isWorkspacePath = (value) => typeof value === 'string' && !!value && !/^[a-z][a-z0-9+.-]*:/i.test(value);

/**
 * Every workspace picture the cards name, with the strip places (0-based) of
 * the cards naming it. The card on screen is read from its slots, as the
 * filter reads it — unless the canvas is not that card just now.
 */
export function artUses() {
  const kinds = slotKinds();
  const active = activeIndex();
  const live = !switching && !isRendering();
  const uses = new Map();
  cardList().forEach((card, index) => {
    const values = index === active && live ? captureValues() : card.values || {};
    for (const [slot, kind] of kinds) {
      const value = values[slot];
      if (kind !== 'image' || !isWorkspacePath(value)) continue;
      if (!uses.has(value)) uses.set(value, []);
      const at = uses.get(value);
      if (at[at.length - 1] !== index) at.push(index);
    }
  });
  return uses;
}

/**
 * The pictures the cards name that are not in the workspace: `[{path,
 * cards}]`, in the order the strip first names them. Each folder is listed
 * once; a folder that is gone means everything named in it is missing.
 * Offline there is no workspace to look in, and nothing is reported.
 */
export async function missingArt() {
  if (!api.online) return [];
  const uses = artUses();
  const folders = new Map();
  for (const path of uses.keys()) {
    const folder = path.split('/').slice(0, -1).join('/');
    if (!folders.has(folder)) {
      folders.set(folder, api.listFolder(folder).then(
        (entries) => new Set(entries.filter((entry) => !entry.dir).map((entry) => entry.path)),
        () => new Set()
      ));
    }
  }
  const out = [];
  for (const [path, cards] of uses) {
    const present = await folders.get(path.split('/').slice(0, -1).join('/'));
    if (!present.has(path)) out.push({ path, cards });
  }
  return out;
}

/**
 * Point every card that names one picture at another — the file was moved or
 * renamed. How each card framed it stays: it is the same picture somewhere
 * else. The card on screen is drawn again if it was one of them, as a sheet
 * update does. Returns how many cards changed.
 */
export async function relinkArt(from, to) {
  if (isRendering()) throw new Error('a render is using the card — try again when it has finished');
  if (!isWorkspacePath(from) || !isWorkspacePath(to) || from === to) return 0;
  await history.settled();
  while (!isSettled()) await settled();
  const cards = syncActive();
  const kinds = slotKinds();
  const active = state.project.activeCard;
  let changed = 0;
  let redraw = false;
  cards.forEach((card, index) => {
    let hit = false;
    for (const [slot, kind] of kinds) {
      if (kind !== 'image' || card.values?.[slot] !== from) continue;
      card.values[slot] = to;
      hit = true;
    }
    if (!hit) return;
    changed += 1;
    if (index === active) redraw = true;
  });
  if (!changed) return 0;
  if (redraw) await redrawActive(cards);
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return changed;
}

/** What to call a card in the strip: its first words, or its number. */
export function cardLabel(card, index, kinds = slotKinds()) {
  for (const [slot, kind] of kinds) {
    if (kind !== 'text') continue;
    const text = plainText(card.values?.[slot]).replace(/\s+/g, ' ').trim();
    if (text) return text;
  }
  return `Card ${index + 1}`;
}

/* ---------------------------------------------------------------- filter -- */

const NOTES_TERM = 'notes';

/**
 * Split a filter into terms. Words are matched separately and all must be
 * found; "quoted words" are one term; `slot:words` looks in that field only;
 * `#12` is the card at that place in the strip; `has:changes` the cards that
 * change the layout for themselves and `has:notes` the cards with notes
 * (unless a field is called `has`); `notes:words` looks in the notes only
 * (unless a field is called `notes`). A prefix that names no field is left as
 * text, so `10:30` still searches for itself.
 */
export function parseFilter(query, slots = new Set(slotKinds().keys())) {
  const terms = [];
  const pattern = /(?:([^\s:"]+):)?(?:"([^"]*)"?|(\S+))/g;
  for (const match of String(query || '').matchAll(pattern)) {
    let [whole, slot, quoted, word] = match;
    const wanted = (quoted ?? word ?? '').toLowerCase();
    if (slot === 'has' && !slots.has(slot) && (wanted === 'changes' || wanted === 'notes')) {
      terms.push({ has: wanted });
      continue;
    }
    if (slot === NOTES_TERM && !slots.has(slot)) {
      const text = wanted.trim();
      if (text) terms.push({ notes: true, text });
      continue;
    }
    if (slot !== undefined && !slots.has(slot)) {
      slot = undefined;
      quoted = undefined;
      word = whole.replace(/"/g, '');
    }
    const text = (quoted ?? word ?? '').toLowerCase().trim();
    if (!slot && /^#\d+$/.test(text)) {
      terms.push({ number: Number(text.slice(1)) });
    } else if (text) {
      terms.push({ slot: slot || null, text });
    }
  }
  return terms;
}

/**
 * What a filter searches in one value: text as the sheet writes it, so
 * `{gem}` finds the icon, and artwork by its path. A picture held only as a
 * data URL has no name to find, and its base64 would match almost anything.
 */
function searchable(value) {
  const text = String(value ?? '');
  if (/^(data|blob):/i.test(text)) return '';
  // Tags are formatting, not words: "<b>Flying</b>, haste" is found by
  // "flying, haste".
  return collapseIcons(plainText(text)).toLowerCase();
}

/**
 * Does a card's set of values pass every term? `own` is whether the card
 * changes the layout for itself, for `has:changes`; `notes` its notes, which
 * plain words search as well as the fields — they are where a designer writes
 * "too strong" or "needs art" to find again.
 */
export function cardMatches(values, terms, number = 0, own = false, notes = '') {
  const noted = String(notes || '').toLowerCase();
  return terms.every((term) => {
    if (term.number !== undefined) return term.number === number;
    if (term.has === 'notes') return !!noted.trim();
    if (term.has) return own;
    if (term.notes) return noted.includes(term.text);
    if (term.slot) return searchable(values?.[term.slot]).includes(term.text);
    return noted.includes(term.text) ||
      Object.values(values || {}).some((value) => searchable(value).includes(term.text));
  });
}

/**
 * The places in the strip of the cards a filter lets through, or `null` when
 * the filter is blank. The card on screen is read from its slots, since its
 * record is only brought up to date when another card is shown. Only slots the
 * layout still has are searched, so a value left over from a removed field
 * cannot match.
 */
export function matchingCards(query) {
  if (!String(query || '').trim()) return null;
  const kinds = slotKinds();
  const terms = parseFilter(query, new Set(kinds.keys()));
  if (!terms.length) return null;
  const active = activeIndex();
  const wantsOwn = terms.some((term) => term.has === 'changes');
  const out = [];
  cardList().forEach((card, index) => {
    const source = index === active ? captureValues() : card.values || {};
    const values = {};
    for (const slot of kinds.keys()) values[slot] = source[slot];
    let own = false;
    if (wantsOwn) {
      const changes = ownChanges(index);
      own = !!(changes.layers || changes.art);
    }
    if (cardMatches(values, terms, index + 1, own, notesOf(card))) out.push(index);
  });
  return out;
}

/* ----------------------------------------------------------------- apply -- */

/**
 * Put a card's values into the slots on screen.
 *
 * Every slot is written, not only the ones the card mentions: a slot the card
 * has no value for is emptied, or it would show whatever the previous card
 * left there. Artwork that is already in place is left alone, so switching
 * back and forth does not reload it or undo a crop.
 */
async function applyValues(values) {
  const row = {};
  const mapping = {};
  const failed = {};
  for (const [slot, kind] of slotKinds()) {
    const value = values?.[slot];
    if (kind === 'text') {
      row[slot] = value ?? '';
      mapping[slot] = slot;
      continue;
    }
    const target = editor.findBySlot(slot)[0];
    const want = value || null;
    if (want && isPlacedArt(target) && artValue(target) === want) continue;
    if (!want && !isPlacedArt(target)) continue;
    try {
      await applyRow({ [slot]: want }, { [slot]: slot }, { shown: true });
    } catch (err) {
      console.warn(`[cards] could not show ${want} in "${slot}"`, err);
      failed[slot] = want;
      await applyRow({ [slot]: null }, { [slot]: slot }, { shown: true });
    }
  }
  await applyRow(row, mapping, { shown: true });
  return failed;
}

/**
 * Show another card.
 *
 * Undo history belongs to the card it was made on — a step recorded on one
 * card would put its words back on the next — so it starts afresh on each.
 */
export async function switchCard(index) {
  // An undo still loading would release the history lock halfway through the
  // switch and put the old card's step over the new card.
  await history.settled();
  // Art still loading belongs to the card it was placed on, so it lands there
  // first; this also keeps two switches from running into each other.
  while (!isSettled()) await settled();
  return switchNow(index);
}

/*
 * The switch itself, for callers that have already waited and changed the
 * list. Nothing here awaits before `switching` is set, so a New or an Open
 * waiting on the same settle cannot replace the project between their change
 * and the switch that shows it.
 */
async function switchNow(index) {
  const cards = cardList();
  if (index === state.project.activeCard || index < 0 || index >= cards.length) return [];
  syncActive();
  let finish;
  switching = new Promise((resolve) => { finish = resolve; });
  try {
    return await showCard(index, cards);
  } finally {
    switching = null;
    finish();
  }
}

/*
 * Looking at another card changes nothing that is saved, so the values are
 * written as shown (applyValues), which leaves the project as saved as it was.
 * Putting the flag back afterwards instead also took back what the user did to
 * the layout while a picture was loading, and nothing asked before losing it.
 */
async function showCard(index, cards) {
  history.locked = true;
  editor.canvas.discardActiveObject();
  let failed = {};
  try {
    state.project.activeCard = index;
    failed = await applyValues(cards[index].values);
    showOverrides(cards[index].overrides);
    showFraming(cards[index].framing);
  } finally {
    history.locked = false;
    // Placing art selects it; a card switch should not leave anything picked.
    editor.canvas.discardActiveObject();
  }
  unresolved = failed;
  history.reset();
  editor.emitSelection();
  bus.emit(EVT.CARDS, cardList());
  return Object.values(failed);
}

/**
 * Draw the card on screen again from its record. The canvas is the truth for
 * that card, so a value written into its record means nothing until then.
 */
async function redrawActive(cards) {
  let finish;
  switching = new Promise((done) => { finish = done; });
  try {
    await showCard(state.project.activeCard, cards);
  } finally {
    switching = null;
    finish();
  }
}

/** Add a card after the one on screen — empty, or a copy of it — and show it. */
export async function addCard({ copy = false } = {}) {
  // A copy taken while the card's picture is still loading had the old one.
  await history.settled();
  while (!isSettled()) await settled();
  const cards = syncActive();
  if (cards.length >= MAX_CARDS) throw new Error(`a project holds at most ${MAX_CARDS} cards`);
  const at = state.project.activeCard + 1;
  const source = cards[state.project.activeCard];
  const values = copy ? { ...source.values } : {};
  const card = { id: uid('card'), values, qty: copy ? qtyOf(source) : 1 };
  if (copy && source.overrides) card.overrides = JSON.parse(JSON.stringify(source.overrides));
  if (copy && source.framing) card.framing = JSON.parse(JSON.stringify(source.framing));
  if (copy && notesOf(source)) card.notes = notesOf(source);
  cards.splice(at, 0, card);
  // Marked before the switch: once it lets go, a New or an Open waiting behind
  // it may already have replaced the project this card went into.
  state.setDirty(true);
  // The copy is the card the list now points at, so leave the pointer where it
  // was and let the switch do the work.
  await switchNow(at);
  return at;
}

/**
 * Remove a card. The last one cannot go: a project is at least one card. It
 * is kept in this session's bin (restoreCard).
 */
export async function removeCard(index = state.project.activeCard) {
  const asked = cardList();
  if (asked.length <= 1 || index < 0 || index >= asked.length) return false;
  // The index names the card as the list stood when asked. A restore or an
  // add waiting ahead of this one may insert before it, so it is found again
  // by its id once the wait is over — never removed by a stale position.
  const { id } = asked[index];
  const opened = state.project.opened;
  const where = () => cardList().findIndex((c) => c.id === id);
  await history.settled();
  while (!isSettled()) await settled();
  // A New or an Open may have run meanwhile; this card is not in that
  // project, and must not land in its bin.
  if (state.project.opened !== opened) return false;
  const cards = cardList();
  index = where();
  if (cards.length <= 1 || index < 0) return false;
  if (index === state.project.activeCard) {
    await switchNow(index === cards.length - 1 ? index - 1 : index + 1);
    if (state.project.opened !== opened) return false;
    index = where();
    if (index < 0 || index === state.project.activeCard) return false;
  }
  const [card] = cards.splice(index, 1);
  keepDeleted(card, index);
  if (index < state.project.activeCard) state.project.activeCard -= 1;
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return true;
}

/* --------------------------------------------------------- deleted cards -- */

/**
 * Deleted cards are kept, whole, to be brought back while the project they
 * came from is still open: a delete is the one change to the set that undo
 * cannot reach, since card records live outside the canvas history. The bin
 * is this session's only — it is not saved, and opening or starting another
 * project leaves it behind.
 */
export const MAX_DELETED = 30;
let deleted = [];   // { card, index, opened, at }, oldest first

/** The deleted cards of the project on screen, newest first. */
export function deletedCards() {
  const kinds = slotKinds();
  return deleted
    .filter((entry) => entry.opened === state.project.opened)
    .reverse()
    .map(({ card, index, at }) => ({ id: card.id, index, at, label: cardLabel(card, index, kinds) }));
}

function keepDeleted(card, index) {
  // Another project's cards can never come back here, so they go now.
  deleted = deleted.filter((entry) => entry.opened === state.project.opened);
  deleted.push({ card: JSON.parse(JSON.stringify(card)), index, opened: state.project.opened, at: Date.now() });
  if (deleted.length > MAX_DELETED) deleted.shift();
}

/**
 * Put a deleted card back where it was (or at the end, if the set is now
 * shorter) and show it. Returns its index, or null when it is not in this
 * project's bin or the canvas is taken by a run.
 */
export async function restoreCard(id) {
  await history.settled();
  while (!isSettled()) await settled();
  if (isRendering()) return null;
  const entry = deleted.find((e) => e.card.id === id && e.opened === state.project.opened);
  if (!entry) return null;
  const cards = syncActive();
  if (cards.length >= MAX_CARDS) throw new Error(`a project holds at most ${MAX_CARDS} cards`);
  const card = JSON.parse(JSON.stringify(entry.card));
  // Its id is what a saved sheet finds it by; kept unless a card took it since.
  if (cards.some((c) => c.id === card.id)) card.id = uid('card');
  const at = Math.min(entry.index, cards.length);
  deleted.splice(deleted.indexOf(entry), 1);
  cards.splice(at, 0, card);
  // The pointer still has to name the card on screen when the switch saves it.
  if (at <= state.project.activeCard) state.project.activeCard += 1;
  state.setDirty(true);
  await switchNow(at);
  return at;
}

/** Move a card one place along the list. */
export function moveCard(index, delta) {
  const cards = cardList();
  const to = index + delta;
  if (index < 0 || index >= cards.length || to < 0 || to >= cards.length) return false;
  const [card] = cards.splice(index, 1);
  cards.splice(to, 0, card);
  const active = state.project.activeCard;
  if (active === index) state.project.activeCard = to;
  else if (active === to) state.project.activeCard = index;
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return true;
}

/* ------------------------------------------------------------ from a file -- */

/**
 * The column that ties a spreadsheet row to the card it was written from. Its
 * leading underscore keeps the batch dialog from guessing a slot for it.
 */
export const ID_COLUMN = '_id';

/**
 * The column a card's notes travel in. Bookkeeping like `_id`, so the batch
 * dialog never offers it as a slot and a batch run never prints it.
 */
export const NOTES_COLUMN = '_notes';

/**
 * Append spreadsheet rows as cards. Nothing is rendered: a row becomes the
 * same values a card holds, so the set can be edited card by card afterwards.
 * A quantity column, when there is one, becomes each card's count.
 *
 * A row whose `_id` names a card already in the project updates that card
 * instead — the way back for a sheet written by cardsTable(). Only the mapped
 * slots change: a column left out, or set to ignore, keeps the card's own
 * value, and so do its per-card layer changes. If the card on screen is one
 * of them, it is shown again with its new values.
 */
export async function addRows(rows, mapping, resolve, { qtyColumn = '' } = {}) {
  if (isRendering()) throw new Error('a render is using the card — try again when it has finished');
  await history.settled();
  while (!isSettled()) await settled();
  const cards = syncActive();
  const byId = new Map(cards.map((card) => [card.id, card]));
  // Only the first row with a card's id updates it; a repeat is a new card.
  const updates = new Set(rows.map((row) => String(row[ID_COLUMN] ?? '').trim()).filter((id) => byId.has(id)));
  const total = cards.length + rows.length - updates.size;
  if (total > MAX_CARDS && total > cards.length) {
    throw new Error(`that would make ${total} cards — a project holds at most ${MAX_CARDS}`);
  }
  const kinds = slotKinds();
  const missing = new Set();
  const touched = new Set();
  let added = 0;
  for (const row of rows) {
    const id = String(row[ID_COLUMN] ?? '').trim();
    // A row copied in the spreadsheet carries the same id twice; the first
    // updates the card and the copy becomes a card of its own.
    const card = byId.get(id) && !touched.has(id) ? byId.get(id) : null;
    const values = card ? { ...card.values } : {};
    for (const [column, slot] of Object.entries(mapping)) {
      if (!kinds.has(slot)) continue;
      const cell = String(row[column] ?? '').trim();
      if (kinds.get(slot) === 'text') {
        values[slot] = expandIcons(row[column] ?? '');
      } else if (cell) {
        try {
          const asset = resolve(cell);
          values[slot] = asset?.path || asset?.url || null;
        } catch {
          missing.add(cell);
          values[slot] = null;
        }
      } else if (card && !/^(data|blob):/i.test(card.values[slot] || '')) {
        // Blank means blank, for art too: the card goes back to the layout's.
        // Except for a picture kept inside the project file, which a sheet
        // has no way to hold — cardsTable() wrote it out as a blank cell.
        values[slot] = null;
      }
    }
    if (card) {
      // A new picture starts at the cover fit; another picture's zoom would
      // mean nothing on it.
      for (const slot of Object.keys(card.framing || {})) {
        if (values[slot] !== card.values[slot]) delete card.framing[slot];
      }
      if (card.framing && !Object.keys(card.framing).length) delete card.framing;
      card.values = values;
      if (qtyColumn) card.qty = readQuantity(row[qtyColumn]);
      // A sheet without the column says nothing about notes, so they stay;
      // a blank cell in it clears them, as a blank field does.
      if (NOTES_COLUMN in row) {
        const notes = readNotes(row[NOTES_COLUMN]);
        if (notes) card.notes = notes;
        else delete card.notes;
      }
      touched.add(id);
    } else {
      const notes = readNotes(row[NOTES_COLUMN]);
      cards.push({
        id: uid('card'),
        values,
        qty: qtyColumn ? readQuantity(row[qtyColumn]) : 1,
        ...(notes ? { notes } : {}),
      });
      added += 1;
    }
  }
  if (touched.has(cards[state.project.activeCard].id)) await redrawActive(cards);
  if (added || touched.size) state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return { added, updated: touched.size, missing: [...missing] };
}

/**
 * Change cards' words, copies and notes where they are — the card table's
 * way back. `changes` is `[{id, values: {slot: text}, qty, notes}]`, each key
 * only when it changed, so a field left alone keeps exactly what the card
 * holds. Icons are written as `{name}` and come back as the icon, as from a
 * spreadsheet. A card deleted meanwhile is counted, never made again.
 */
export async function editCards(changes) {
  if (isRendering()) throw new Error('a render is using the card — try again when it has finished');
  await history.settled();
  while (!isSettled()) await settled();
  const cards = syncActive();
  const byId = new Map(cards.map((card) => [card.id, card]));
  const kinds = slotKinds();
  let updated = 0;
  let gone = 0;
  let onScreen = false;
  for (const change of changes) {
    const card = byId.get(change.id);
    if (!card) {
      gone += 1;
      continue;
    }
    let redraw = false;
    if (change.values) {
      const values = { ...card.values };
      for (const [slot, text] of Object.entries(change.values)) {
        if (kinds.get(slot) !== 'text') continue;
        const words = expandIcons(String(text ?? ''));
        if (words !== (values[slot] ?? '')) redraw = true;
        values[slot] = words;
      }
      card.values = values;
    }
    if ('qty' in change) card.qty = readQuantity(change.qty);
    if ('notes' in change) {
      const notes = readNotes(change.notes);
      if (notes) card.notes = notes;
      else delete card.notes;
    }
    updated += 1;
    // Redrawing the card on screen starts its undo history again, so only
    // words that are drawn may do it — copies and notes are not on the canvas.
    if (redraw && card === cards[state.project.activeCard]) onScreen = true;
  }
  if (onScreen) await redrawActive(cards);
  if (updated) state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return { updated, gone };
}

/**
 * Append a card for each picture (`[{picture, file}]` — its workspace path or
 * data URL, and its file name), with the picture in `artSlot` and a name made
 * from the file's in `nameSlot`, if one is given. Returns how many were added.
 */
export async function addPictureCards(pictures, { artSlot, nameSlot = '' } = {}) {
  const names = namesFromFiles(pictures.map(({ file }) => file));
  // Not named after the slots: one called "_id" would be read as a card's id.
  const rows = pictures.map(({ picture }, i) => ({ picture, name: names[i] }));
  const mapping = { picture: artSlot, ...(nameSlot ? { name: nameSlot } : {}) };
  const { added } = await addRows(rows, mapping, (picture) => ({ path: picture }));
  return added;
}

/**
 * Which cards each picture belongs to, by name: `[{picture, file, cards, kept,
 * shown}]` for the `[{picture, file}]` given, in the same order. A picture
 * belongs to every card whose words in `nameSlot` read as its file name does
 * (core/fileNames.js), so two printings of a card get the same art. Places in
 * the strip are 0-based:
 *
 * - `cards`: the cards it would go on
 * - `shown`: those already showing it
 * - `kept`: those left alone, because they have other art and `replace` is
 *   off, or because an earlier picture in the list has the same name
 *
 * With `alone`, each picture is judged as if it were the only one. The card on
 * screen is read from its slots, as the filter reads it.
 */
export function matchPictures(pictures, { artSlot, nameSlot, replace = false, alone = false } = {}) {
  const active = activeIndex();
  const live = !switching && !isRendering();
  const values = cardList().map((card, index) => (index === active && live ? captureValues() : card.values || {}));
  const byName = new Map();
  values.forEach((own, index) => {
    const key = nameKey(plainText(own[nameSlot]));
    if (key) byName.set(key, [...(byName.get(key) || []), index]);
  });
  const given = new Set();
  return pictures.map(({ picture, file }) => {
    const key = fileNameKeys(file).find((name) => byName.has(name));
    const out = { picture, file, cards: [], shown: [], kept: [] };
    for (const index of byName.get(key) || []) {
      const art = values[index][artSlot];
      if (given.has(index)) out.kept.push(index);
      else if (art === picture) out.shown.push(index);
      else if (art && !replace) out.kept.push(index);
      else out.cards.push(index);
    }
    if (!alone) [...out.cards, ...out.shown].forEach((index) => given.add(index));
    return out;
  });
}

/**
 * Put each picture on the cards it belongs to (matchPictures). A picture that
 * replaces another starts at the cover fit, and the card on screen is drawn
 * again if it was one of them. Returns how many pictures went on how many
 * cards.
 */
export async function placePictures(pictures, options = {}) {
  if (isRendering()) throw new Error('a render is using the card — try again when it has finished');
  await history.settled();
  while (!isSettled()) await settled();
  const cards = syncActive();
  const { artSlot } = options;
  const placed = matchPictures(pictures, options).filter((match) => match.cards.length);
  const changed = new Set();
  for (const { picture, cards: places } of placed) {
    for (const index of places) {
      const card = cards[index];
      card.values = { ...card.values, [artSlot]: picture };
      if (card.framing) {
        delete card.framing[artSlot];
        if (!Object.keys(card.framing).length) delete card.framing;
      }
      changed.add(index);
    }
  }
  if (!changed.size) return { pictures: 0, cards: 0 };
  if (changed.has(state.project.activeCard)) await redrawActive(cards);
  state.setDirty(true);
  bus.emit(EVT.CARDS, cards);
  return { pictures: placed.length, cards: changed.size };
}

/**
 * Every card as a spreadsheet: one row per card, one column per slot, its
 * copies, and its id so the sheet can come back as an update (addRows). Icons
 * are written as their `{name}`, which reads in any spreadsheet and turns back
 * into the icon on the way in. Artwork is its workspace path; a picture that
 * only lives inside the project file as a data URL has no path to write and
 * is left blank — `inline` counts those.
 */
export async function cardsTable() {
  while (!isSettled()) await settled();
  const cards = syncActive();
  const every = slotKinds();
  // A slot named after the id or notes column would share its key: every
  // edit to that card was then looked for under the field's words and lost.
  // Such a field has no column of its own; the id and notes keep theirs.
  const kinds = new Map([...every].filter(([slot]) => slot !== ID_COLUMN && slot !== NOTES_COLUMN));
  const slots = [...kinds.keys()];
  const qtyColumn = ['qty', 'copies', 'quantity', 'count'].find((name) => !every.has(name)) || '_qty';
  const columns = [ID_COLUMN, ...slots, qtyColumn, NOTES_COLUMN];
  let inline = 0;
  const rows = cards.map((card) => {
    const row = { [ID_COLUMN]: card.id, [qtyColumn]: String(qtyOf(card)), [NOTES_COLUMN]: notesOf(card) };
    for (const [slot, kind] of kinds) {
      const value = card.values?.[slot];
      if (kind === 'text') {
        row[slot] = collapseIcons(value ?? '');
      } else if (value && /^(data|blob):/i.test(value)) {
        row[slot] = '';
        inline += 1;
      } else {
        row[slot] = value || '';
      }
    }
    return row;
  });
  return { columns, rows, inline, kinds, qtyColumn, csv: toCSV(columns, rows) };
}

/* ---------------------------------------------------------------- render -- */

/**
 * Every card as a batch row, so the batch renderer can draw the set. The
 * `_card` column carries each card's label for the file-name pattern, and
 * `_qty` its count for the deck list.
 */
function cardRows() {
  const cards = syncActive();
  const kinds = slotKinds();
  const mapping = Object.fromEntries([...kinds.keys()].map((slot) => [slot, slot]));
  const rows = cards.map((card, index) => {
    const row = {
      _card: cardLabel(card, index, kinds),
      _qty: qtyOf(card),
      _overrides: card.overrides || null,
      _framing: card.framing || null,
    };
    for (const [slot, kind] of kinds) {
      const value = card.values?.[slot];
      row[slot] = kind === 'image' ? value || null : value ?? '';
    }
    return row;
  });
  return { rows, mapping };
}

/**
 * Render every card into a folder under workspace/exports.
 *
 * The deck list is written every time, even when every card is one copy:
 * the folder is overwritten on each export, and a list left from an export
 * whose counts have since changed would print the old deck.
 *
 * With `setList`, a page showing the set (core/setList.js) is written beside
 * the images, from the same rows the images were drawn from.
 *
 * With `onlyIds`, only those cards are drawn, each under the number and file
 * name it has in the whole set, so it replaces its own image in the folder;
 * the deck list still names every card. Ids, not places: a card added or
 * deleted while the export waits must not shift the choice onto another.
 * A set list page is a page of the whole set, so it is not written then.
 */
export async function exportCards({
  multiplier = 2, format = 'png', transparent = false, bleedMm = 0, finishMasks = false, setList = false,
  onlyIds = null, onProgress,
} = {}) {
  // The rows are read from the card on screen, so art still being placed on
  // it has to land first (runBatch waits too, but only after this read).
  while (!isSettled()) await settled();
  const { rows, mapping } = cardRows();
  let only = null;
  if (onlyIds) {
    const ids = new Set(onlyIds);
    only = new Set();
    cardList().forEach((card, index) => { if (ids.has(card.id)) only.add(index); });
    if (!only.size) throw new Error('none of the chosen cards is in the project any more');
  }
  const subfolder = slugify(state.project.name, 'cards');
  const result = await runBatch({
    rows,
    mapping,
    onProgress,
    options: {
      multiplier,
      format,
      transparent,
      bleedMm,
      finishMasks,
      subfolder,
      pattern: '{n:3}-{_card}',
      toWorkspace: api.online,
      qtyColumn: '_qty',
      prepare: showCardChanges,
      only,
    },
  });
  result.setListPath = setList && !only ? await writeSetList(result, rows) : null;
  return result;
}

/**
 * The set list for an export of every card: the cards that were written, in
 * strip order, each under its first words with the rest of its text fields
 * listed by their labels. Pictures are the card image itself; notes are the
 * designer's and stay out.
 */
async function writeSetList(result, rows) {
  const written = result.rendered.filter((entry) => entry.path);
  if (!written.length || !api.online) return null;
  const folder = written[0].path.split('/').slice(0, -1).join('/');
  const kinds = slotKinds();
  const labels = new Map((state.project.fields || []).map((field) => [field.id, field.label || field.id]));
  // The template's own order first, then any slot it does not describe.
  const slots = [...labels.keys(), ...kinds.keys()]
    .filter((slot, i, all) => kinds.get(slot) === 'text' && all.indexOf(slot) === i);
  const cards = written.map(({ index, path, qty }) => {
    const row = rows[index];
    const words = (slot) => collapseIcons(String(row[slot] ?? '')).trim();
    // The heading is what names the card in the strip: its first words.
    const headSlot = [...kinds.keys()].find((slot) => kinds.get(slot) === 'text' && plainText(words(slot)).trim());
    return {
      number: index + 1,
      file: path.split('/').pop(),
      heading: headSlot ? words(headSlot).replace(/\s+/g, ' ') : `Card ${index + 1}`,
      qty,
      fields: slots
        .filter((slot) => slot !== headSlot && plainText(words(slot)).trim())
        .map((slot) => ({ label: labels.get(slot) || slot, text: words(slot) })),
    };
  });
  const path = `${folder}/${SET_LIST_FILE}`;
  try {
    await api.writeText(path, setListHTML({
      title: state.project.name || 'Cards',
      made: new Date().toISOString().slice(0, 10),
      cards,
    }));
    return path;
  } catch (err) {
    console.warn('[cards] could not write the set list', err);
    return null;
  }
}

/** Lay a card's own changes over a batch row: its layers, then its art. */
function showCardChanges(row) {
  showOverrides(row._overrides);
  showFraming(row._framing);
}

/** Render every card to data URLs, in order, without writing anything. */
export async function renderCards({ multiplier = 1, squareCorners = false, onProgress } = {}) {
  return (await drawCards({ multiplier, squareCorners, onProgress })).urls;
}

/**
 * Render only the cards with these ids, in set order, each under the number
 * it has in the whole set. Ids, not places, for the reason `exportCards()`
 * gives. `picked` is each drawn card's place in the set and `quantities` its
 * copies, so a caller can pair per-card backs and repeat copies by them.
 */
export async function renderCardsByIds({ onlyIds, multiplier = 1, squareCorners = false, onProgress } = {}) {
  return drawCards({ multiplier, squareCorners, onProgress, onlyIds });
}

async function drawCards({ multiplier, squareCorners, onProgress, onlyIds = null }) {
  while (!isSettled()) await settled();
  const { rows, mapping } = cardRows();
  const counts = cardQuantities();
  let only = null;
  if (onlyIds) {
    const ids = new Set(onlyIds);
    only = new Set();
    cardList().forEach((card, index) => { if (ids.has(card.id)) only.add(index); });
    if (!only.size) throw new Error('none of the chosen cards is in the project any more');
  }
  const picked = only ? [...only].sort((a, b) => a - b) : rows.map((_, index) => index);
  const urls = [];
  const result = await runBatch({
    rows,
    mapping,
    onProgress,
    options: {
      multiplier,
      format: 'png',
      squareCorners,
      sink: (url) => urls.push(url),
      prepare: showCardChanges,
      only,
    },
  });
  if (result.failed.length) {
    const first = result.failed[0];
    throw new Error(`card ${first.index + 1} could not be drawn: ${first.error}`);
  }
  return { urls, picked, quantities: picked.map((index) => counts[index]), total: rows.length };
}

/* -------------------------------------------------------------- the file -- */

/**
 * The list as it goes into a project file. `onlyActive` is the card on screen
 * alone — what a batch run saves for each row, which is one card and not the
 * project it was run from.
 */
export function serializeCards({ onlyActive = false } = {}) {
  if (onlyActive) {
    // The canvas holds a batch row here, not the card on screen, so the art
    // that card could not load is not this row's.
    const card = { id: uid('card'), values: captureValues({ remembered: false }) };
    const overrides = captureOverrides();
    if (Object.keys(overrides).length) card.overrides = overrides;
    const framing = captureFraming();
    if (framing) card.framing = framing;
    return { cards: [card], activeCard: 0 };
  }
  const cards = syncActive();
  // A change to a layer that has since been deleted from the layout means
  // nothing any more, on any card.
  const layers = new Set(editor.objects().map((obj) => obj.tcgId).filter(Boolean));
  return {
    // A count, or a card's own changes, are written only where they say
    // something, so a plain set of singles saves exactly as it did before
    // either existed.
    cards: cards.map((card) => {
      const out = { id: card.id, values: { ...card.values } };
      if (qtyOf(card) !== 1) out.qty = qtyOf(card);
      if (notesOf(card)) out.notes = notesOf(card);
      const overrides = Object.entries(card.overrides || {}).filter(([id]) => layers.has(id));
      if (overrides.length) out.overrides = Object.fromEntries(overrides);
      const framing = Object.entries(card.framing || {}).filter(([slot, value]) => card.values?.[slot] && value);
      if (framing.length) out.framing = Object.fromEntries(framing);
      return out;
    }),
    activeCard: state.project.activeCard,
  };
}

/**
 * Take the list from a project file. The canvas has already been loaded with
 * the active card, so nothing is applied here; a file with no list (every
 * project before 0.7.0) is a project of one card.
 */
export function loadCards(data, { missing = {} } = {}) {
  unresolved = {};
  const list = Array.isArray(data?.cards) ? data.cards : null;
  // Ids are how the table and a sheet find a card again. A file edited or
  // merged by hand can repeat one, and every edit then landed on the last
  // card that had it; the second and later get ids of their own.
  const seen = new Set();
  const ownId = (id) => {
    const kept = typeof id === 'string' && id && !seen.has(id) ? id : uid('card');
    seen.add(kept);
    return kept;
  };
  state.project.cards = list?.length
    ? list.map((card) => ({
        id: ownId(card?.id),
        values: card?.values && typeof card.values === 'object' ? { ...card.values } : {},
        qty: readQuantity(card?.qty),
        ...(readNotes(card?.notes) ? { notes: readNotes(card.notes) } : {}),
        ...readOverrides(card?.overrides),
        ...readFramingMap(card?.framing),
      }))
    : null;
  state.project.activeCard = Number.isInteger(data?.activeCard) ? data.activeCard : 0;
  const cards = cardList();
  // Artwork the card on screen names but could not show when it was saved
  // came back as the placeholder. It is still the card's art, and stepping off
  // the card must not read the placeholder over it.
  const active = cards[state.project.activeCard];
  for (const [slot, kind] of slotKinds()) {
    const value = active.values[slot];
    if (kind === 'image' && value && !isPlacedArt(editor.findBySlot(slot)[0])) unresolved[slot] = value;
    // A version-1 file has no list, so its one card was just read off the
    // canvas, where art that did not load is already the placeholder.
    else if (kind === 'image' && !value && missing[slot]) unresolved[slot] = active.values[slot] = missing[slot];
  }
  // The file holds the layout; the card it opens on may have changed some of
  // it for itself.
  showOverrides(active.overrides);
  bus.emit(EVT.CARDS, state.project.cards);
}

/** A card's own changes as read from a file: `{}` when it has none. */
function readOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const overrides = {};
  for (const [id, patch] of Object.entries(raw)) {
    if (patch && typeof patch === 'object') overrides[id] = cleanPatch(patch);
  }
  return Object.keys(overrides).length ? { overrides } : {};
}

/** Forget the list — the project is one card again, whatever is on screen. */
export function resetCards() {
  unresolved = {};
  state.project.cards = null;
  state.project.activeCard = 0;
  bus.emit(EVT.CARDS, cardList());
}
