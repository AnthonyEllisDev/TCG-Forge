/*
 * Project files: serialise the card, write it to the workspace (or download
 * it when running without the backend), and export finished images.
 */

import { api } from './api.js';
import { bus, EVT } from '../util/bus.js';
import { state } from './state.js';
import { editor } from './editor.js';
import { history } from './history.js';
import { detached, forEachImageJSON, standInForMissingArt, toLayoutJSON } from './objects.js';
import { bleedPixels, mirrorBleed } from './bleed.js';
import { maskFileName, toMask } from './finish.js';
import { cleanTexture, dropTextureCopies, texturedJSON } from './texture.js';
import { cardForFile, cleanGuides, noGuides } from './guides.js';
import { isSettled, loadCards, resetCards, serializeCards, settled, slotKinds } from './cards.js';
import { downloadText, downloadURL, slugify } from '../util/dom.js';

export const PROJECT_FORMAT = 'tcgforge.project';
/* 2 (0.7.0) added `cards` and `activeCard`. A version-1 file has neither and
   opens as a project of one card; `canvas` means the same in both. */
export const PROJECT_VERSION = 2;

/* ------------------------------------------------------------ serialise -- */

export async function serializeProject({ embed = state.settings.embedImages, onlyActive = false } = {}) {
  // The file's canvas is the layout; what the card on screen changed for
  // itself goes with that card, in the list.
  // A copy of its own: serialising hands over the layers' nested objects
  // (a placed picture's placeholder, a card's own base) by reference, and
  // embedding rewrites them — the box on screen took the file's data URL and
  // every later plain save wrote it again.
  const canvas = toLayoutJSON(detached(editor.toJSON()));
  // Taken in the same tick as the canvas: embedding awaits every picture, and
  // a card switch that starts meanwhile would move the active card under it.
  const { cards, activeCard } = serializeCards({ onlyActive });
  // And so is everything else: New or Open pressed while pictures embed would
  // put the next project's name and size on this one's layers.
  const project = {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    name: state.project.name,
    templateId: state.project.templateId,
    card: cardForFile(state.card),
    fields: state.project.fields || [],
    canvas,
    cards,
    activeCard,
    meta: {
      app: 'TCG Forge',
      embedded: !!embed,
      modified: new Date().toISOString(),
    },
  };
  if (embed) {
    const imageSlots = [...slotKinds()].filter(([, kind]) => kind === 'image').map(([slot]) => slot);
    await embedImageSources(canvas);
    await embedCardImages(cards, imageSlots);
    await embedTextures(canvas);
  } else {
    dereferenceImages(canvas);
    dropTextureCopies(canvas);
  }
  return project;
}

/** Replace base64 image data with the workspace path it came from. */
function dereferenceImages(canvasJSON) {
  forEachImageJSON(canvasJSON, (obj) => {
    if (obj.tcgAsset) obj.src = api.fileURL(obj.tcgAsset);
  });
}

/** Inline every image as a data URL so the project file is self-contained. */
async function embedImageSources(canvasJSON) {
  const images = [];
  forEachImageJSON(canvasJSON, (obj) => images.push(obj));
  for (const obj of images) {
    if (!obj.src || obj.src.startsWith('data:')) continue;
    try {
      const res = await fetch(obj.src);
      // A missing file answers with an error page, which would otherwise be
      // embedded as the picture and make the project impossible to open.
      if (!res.ok) throw new Error(`${res.status}`);
      obj.src = await blobToDataURL(await res.blob());
    } catch (err) {
      console.warn('[project] could not embed image', obj.src, err);
      // Not embedded, so it is referenced like any other: by workspace path,
      // which comes back to life when the file does.
      if (obj.tcgAsset) obj.src = api.fileURL(obj.tcgAsset);
    }
  }
}

/** The same for the artwork the other cards name, which is not on the canvas. */
async function embedCardImages(cards, imageSlots) {
  for (const card of cards) {
    for (const slot of imageSlots) {
      const value = card.values[slot];
      if (!value || String(value).startsWith('data:')) continue;
      try {
        const res = await fetch(api.fileURL(value));
        if (!res.ok) throw new Error(`${res.status}`);
        card.values[slot] = await blobToDataURL(await res.blob());
      } catch (err) {
        console.warn('[project] could not embed image', value, err);
      }
    }
  }
}

/** A texture's picture carried in the file, as images are when embedding. */
async function embedTextures(canvasJSON) {
  for (const obj of texturedJSON(canvasJSON)) {
    const texture = cleanTexture(obj.tcgTexture);
    obj.tcgTexture = texture;
    if (!texture || texture.data) continue;
    try {
      const res = await fetch(api.fileURL(texture.path));
      if (!res.ok) throw new Error(`${res.status}`);
      const data = await blobToDataURL(await res.blob());
      // An error page or a non-picture would not load as a texture anyway.
      if (String(data).startsWith('data:image/')) texture.data = data;
    } catch (err) {
      console.warn('[project] could not embed texture', texture.path, err);
    }
  }
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/* ---------------------------------------------------------------- apply -- */

export async function applyProject(data) {
  if (!data || typeof data !== 'object') throw new Error('Not a TCG Forge project file.');
  if (data.format && data.format !== PROJECT_FORMAT && data.format !== 'tcgforge.template') {
    throw new Error(`Unsupported file format: ${data.format}`);
  }
  // Same window as for templates: a switch that lands after the load would
  // paint the outgoing card over the project just opened.
  await history.settled();
  while (!isSettled()) await settled();
  return editor.replaceCard(() => loadProject(data));
}

async function loadProject(data) {
  Object.assign(state.card, data.card || {});
  // A file from before guides (or without any) must not keep the last ones.
  state.card.guides = cleanGuides(data.card?.guides, state.card);
  state.project.name = data.name || state.project.name;
  state.project.templateId = data.templateId || data.id || null;
  state.project.fields = data.fields || [];
  state.project.opened = {};

  const canvasJSON = data.canvas || { objects: [], background: state.card.background };
  restoreImagePaths(canvasJSON);
  const missing = await standInForMissingArt(canvasJSON);

  editor.canvas.setDimensions({ width: state.card.width, height: state.card.height });
  await editor.loadJSON(canvasJSON);
  editor.canvas.backgroundColor = canvasJSON.background ?? state.card.background;
  editor.applyCardClip();
  editor.fitToWindow();
  loadCards(data, { missing });

  bus.emit(EVT.CARD, state.card);
  bus.emit(EVT.PROJECT, state.project);
  bus.emit(EVT.OBJECTS, editor.objects());
  history.reset();
  return { missingArt: Object.values(missing) };
}

function restoreImagePaths(canvasJSON) {
  forEachImageJSON(canvasJSON, (obj) => {
    if (obj.tcgAsset && !String(obj.src || '').startsWith('data:')) {
      obj.src = api.fileURL(obj.tcgAsset);
    }
  });
}

/* ----------------------------------------------------------------- save -- */

/** Where a project of this name is saved when it has no file yet. */
export const projectTarget = (name = state.project.name) => `projects/${slugify(name, 'card')}.json`;

/**
 * Whether saving to `target` would replace a file other than this project's
 * own. A new project, or Save As, goes to a path made from its name, and two
 * projects called the same thing — "Untitled Card" above all — used to
 * overwrite each other without a word.
 */
export async function wouldReplace(target) {
  if (!api.online || target === state.project.path) return false;
  const folder = target.split('/').slice(0, -1).join('/');
  try {
    const data = await api.request(`/api/list?path=${encodeURIComponent(folder)}`);
    return (data.entries || []).some((entry) => entry.path === target && !entry.dir);
  } catch {
    // No folder yet means nothing in it to replace.
    return false;
  }
}

export async function saveProject({ path = state.project.path, name } = {}) {
  if (name) state.project.name = name;
  // A card switch still filling the canvas would be read as the card it is
  // switching to, over that card's own record. Let it land first.
  while (!isSettled()) await settled();
  // Serialising and writing both await, and the editor stays live meanwhile.
  // An edit made in that window is not in the file, so it must not be marked
  // saved — or New and Open would throw it away without asking.
  const revision = state.revision;
  // New, Open or a template picked in that window puts another project on
  // screen. This save is still the old one's: it must not hand its file to
  // the new one, whose next save would then replace it.
  const { opened } = state.project;
  const target = path || projectTarget();
  const data = await serializeProject();
  const same = () => state.project.opened === opened;
  const settle = () => {
    if (same() && state.revision === revision) state.setDirty(false);
  };

  if (api.online) {
    await api.writeJSON(target, data, { backup: true });
    if (same()) state.project.path = target;
    settle();
    bus.emit(EVT.PROJECT, state.project);
    return { path: target, saved: 'workspace' };
  }

  downloadText(JSON.stringify(data, null, 2), `${slugify(data.name, 'card')}.json`);
  settle();
  return { path: null, saved: 'download' };
}

export async function openProjectPath(path) {
  const data = await api.readJSON(path);
  const { missingArt } = await applyProject(data);
  state.project.path = path;
  state.setDirty(false);
  bus.emit(EVT.PROJECT, state.project);
  return { data, missingArt };
}

export async function openProjectData(data, { path = null } = {}) {
  const { missingArt } = await applyProject(data);
  state.project.path = path;
  state.setDirty(false);
  bus.emit(EVT.PROJECT, state.project);
  return { missingArt };
}

export async function newProject({ width, height, dpi, radius, background, preset } = {}) {
  // A card switch still drawing would finish into the blank card: the last
  // project's art on it, marked saved.
  await history.settled();
  while (!isSettled()) await settled();
  Object.assign(state.card, {
    width: width ?? state.card.width,
    height: height ?? state.card.height,
    dpi: dpi ?? state.card.dpi,
    radius: radius ?? state.card.radius,
    background: background ?? state.card.background,
    preset: preset ?? state.card.preset,
    guides: noGuides(),
  });
  state.project.name = 'Untitled Card';
  state.project.path = null;
  state.project.opened = {};
  state.project.templateId = null;
  state.project.fields = [];

  editor.clear();
  editor.canvas.setDimensions({ width: state.card.width, height: state.card.height });
  editor.applyCardClip();
  editor.fitToWindow();
  resetCards();

  bus.emit(EVT.CARD, state.card);
  bus.emit(EVT.PROJECT, state.project);
  bus.emit(EVT.OBJECTS, editor.objects());
  history.reset();
  state.setDirty(false);
}

/* --------------------------------------------------------------- export -- */

function decodeImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('could not read the rendered card back'));
    img.src = url;
  });
}

/**
 * Render the card on the canvas, `bleedMm` larger on every side.
 *
 * A PNG with no bleed is `editor.toDataURL()` exactly. With bleed the card is
 * drawn with square corners — a shop cuts its own radius, and a rounded
 * corner's transparent pixels would be mirrored into the bleed as notches —
 * and as PNG, so a JPEG is only encoded once, after the edges are added. A
 * JPEG is always drawn as PNG and laid on white first: it has no
 * transparency, and the encoder turns transparent pixels (rounded corners,
 * a transparent background) black.
 */
export async function renderCard({
  multiplier = 2,
  format = 'png',
  quality = 0.94,
  transparent = false,
  bleedMm = 0,
  squareCorners = false,
} = {}) {
  const bleed = bleedPixels(bleedMm, state.card.dpi || 300, multiplier);
  if (!bleed && format !== 'jpeg') {
    return editor.toDataURL({ multiplier, format, quality, transparent, squareCorners });
  }

  const drawn = editor.toDataURL({ multiplier, format: 'png', transparent, squareCorners: squareCorners || !!bleed });
  const canvas = bleed ? mirrorBleed(await decodeImage(drawn), bleed) : await decodeImage(drawn);
  if (format === 'jpeg') return flatJpeg(canvas, quality);
  return canvas.toDataURL('image/png');
}

/**
 * The finish masks of the card on the canvas, one per finish its shown
 * layers carry: `[{finish, dataURL}]`, black where the finish goes, the size
 * of renderCard() with the same options — bleed mirrored the same way, so a
 * foil border runs into the bleed like the border it covers.
 */
export async function renderFinishMasks({ multiplier = 2, bleedMm = 0, squareCorners = false } = {}) {
  const bleed = bleedPixels(bleedMm, state.card.dpi || 300, multiplier);
  const masks = [];
  for (const finish of editor.finishesShown()) {
    const drawn = editor.finishLayersURL(finish, { multiplier, squareCorners: squareCorners || !!bleed });
    const mask = toMask(await decodeImage(drawn));
    masks.push({ finish, dataURL: (bleed ? mirrorBleed(mask, bleed) : mask).toDataURL('image/png') });
  }
  return masks;
}

/**
 * Write masks beside the card file they belong to (or download them), named
 * after it. Resolves to the paths written; nothing for downloads.
 */
export async function writeFinishMasks(masks, cardFile, { folder = '', overwrite = false, toWorkspace = true } = {}) {
  const paths = [];
  for (const { finish, dataURL } of masks) {
    const filename = maskFileName(cardFile, finish);
    if (toWorkspace && api.online) {
      const res = await api.exportImage({ filename, dataURL, folder, overwrite });
      paths.push(res.path);
    } else {
      downloadURL(dataURL, filename);
    }
  }
  return paths;
}

/** A JPEG of `source` (an image or canvas) laid on white. */
function flatJpeg(source, quality) {
  const flat = document.createElement('canvas');
  flat.width = source.width;
  flat.height = source.height;
  const ctx = flat.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(source, 0, 0);
  return flat.toDataURL('image/jpeg', quality);
}

export async function exportImage({
  multiplier = 2,
  format = 'png',
  transparent = false,
  bleedMm = 0,
  toWorkspace = true,
  filename,
  // Also write a mask per print finish the card's layers carry (core/finish.js).
  finishMasks = false,
} = {}) {
  // Mid-switch the canvas still shows the card being left.
  while (!isSettled()) await settled();
  const dataURL = await renderCard({ multiplier, format, transparent, bleedMm });
  const masks = finishMasks ? await renderFinishMasks({ multiplier, bleedMm }) : [];
  const ext = format === 'jpeg' ? 'jpg' : format;
  const name = filename || `${slugify(state.project.name, 'card')}.${ext}`;

  if (toWorkspace && api.online) {
    const res = await api.exportImage({ filename: name, dataURL });
    // Named after the file the card actually went to, which may have gained
    // a number beside an earlier export.
    const written = await writeFinishMasks(masks, res.path.split('/').pop());
    return { saved: 'workspace', path: res.path, absolute: res.absolute, dataURL, masks: written };
  }

  downloadURL(dataURL, name);
  await writeFinishMasks(masks, name, { toWorkspace: false });
  return { saved: 'download', path: null, dataURL, masks: masks.map(({ finish }) => finish) };
}
