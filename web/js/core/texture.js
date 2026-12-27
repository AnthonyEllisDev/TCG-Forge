/**
 * A picture tiled through a layer's fill.
 *
 * A title in gold leaf, a frame in stone, a banner in cloth: the words or the
 * shape stay a live layer — every card's own title, auto-fitted, arced — and a
 * picture from `assets/textures` shows through wherever the fill would paint.
 * `tcgTexture` on a text or shape layer is `{path, scale}` (scale in percent
 * of the picture's own size; `data` too when the project embeds its images).
 *
 * The texture is drawn, not stored in the fill. `fill` stays a plain colour or
 * a gradient — what Properties shows and edits, what a card's own colour
 * change sets, what a foil mask and copy style read — and is what is drawn
 * while the picture is missing, so a texture that has gone leaves the layer
 * readable rather than a project that will not open. At draw time the layer's
 * fill is swapped for the tiled picture and put back straight after.
 *
 * Pictures are loaded once per source and kept; `texturesReady()` waits for
 * every texture a set of layers names, and `editor.loadJSON()` calls it, so a
 * project, a template, an undo step or a batch row is drawn with its textures
 * from the first frame and no export catches the plain colour.
 */

import { api } from './api.js';

/** Smallest and largest scale, in percent of the picture's own size. */
export const MIN_TEXTURE_SCALE = 5;
export const MAX_TEXTURE_SCALE = 2000;

/**
 * How many times finer than its own size a picture is kept: an export at
 * twice the card's size then draws a drawn texture (SVG) crisp, not blurred.
 * Big pictures are kept as they are.
 */
const DENSITY = 2;
const DENSE_UP_TO = 1024;

/** A saved or chosen texture, or `undefined` for none (nothing saved). */
export function cleanTexture(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  const data = typeof raw.data === 'string' && raw.data.startsWith('data:image/') ? raw.data : undefined;
  if (!path && !data) return undefined;
  const scale = Number(raw.scale);
  const out = {
    path,
    scale: Number.isFinite(scale)
      ? Math.min(MAX_TEXTURE_SCALE, Math.max(MIN_TEXTURE_SCALE, Math.round(scale)))
      : 100,
  };
  if (data) out.data = data;
  return out;
}

/** Only text and shapes have a fill a picture can show through. */
export function canTexture(obj) {
  const type = String(obj?.type || '').toLowerCase();
  return !!obj && type !== 'image' && type !== 'group' && type !== 'activeselection';
}

/** The file a texture loads from: its embedded copy, or its workspace path. */
const sourceOf = (texture) => texture.data || api.fileURL(texture.path);

/* ------------------------------------------------------------- loading -- */

/** source → {promise, canvas (null while loading or when it failed)} */
const loaded = new Map();

/**
 * The picture at `texture`'s source, drawn into a canvas, or `null` when it
 * cannot be loaded. Asked again after a failure, it tries again (a file put
 * back, a server that came back); while it loads, every caller shares one
 * request.
 */
export function loadTexture(texture) {
  const clean = cleanTexture(texture);
  if (!clean) return Promise.resolve(null);
  const source = sourceOf(clean);
  const known = loaded.get(source);
  if (known && (known.canvas || known.loading)) return known.promise;
  const entry = { canvas: null, loading: true };
  entry.promise = readPicture(source)
    .then((canvas) => { entry.canvas = canvas; return canvas; })
    .catch((err) => {
      console.warn('[texture] could not load', clean.path || 'an embedded texture', err);
      return null;
    })
    .finally(() => { entry.loading = false; });
  loaded.set(source, entry);
  return entry.promise;
}

async function readPicture(source) {
  const img = new Image();
  img.src = source;
  await img.decode();
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h) throw new Error('the picture has no size');
  const density = Math.max(w, h) <= DENSE_UP_TO ? DENSITY : 1;
  const canvas = document.createElement('canvas');
  canvas.width = w * density;
  canvas.height = h * density;
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  canvas.tcgDensity = density;
  return canvas;
}

/** Every texture named by these layers (live or JSON), in groups too. */
export function texturesIn(list) {
  const found = [];
  const walk = (objs) => {
    for (const obj of objs || []) {
      const texture = cleanTexture(obj?.tcgTexture);
      if (texture) found.push(texture);
      walk(obj?._objects || obj?.objects);
      // Placed art keeps the box it replaced; clearing the art puts that box
      // back, and it must come back drawn as it went.
      if (obj?.tcgPlaceholder) walk([obj.tcgPlaceholder]);
    }
  };
  walk(list);
  return found;
}

/**
 * Wait until every texture these layers name has loaded or failed. Resolves
 * to the textures that failed (empty when all is well); never throws, so a
 * missing texture cannot stop a project opening.
 */
export async function texturesReady(list) {
  const textures = texturesIn(list);
  const results = await Promise.all(textures.map((texture) => loadTexture(texture)));
  return textures.filter((_, i) => !results[i]);
}

/** Every serialised layer (canvas JSON) that names a texture, in groups too. */
export function texturedJSON(canvasJSON) {
  const found = [];
  const walk = (list) => {
    for (const obj of list || []) {
      if (obj?.tcgTexture) found.push(obj);
      if (Array.isArray(obj?.objects)) walk(obj.objects);
      if (obj?.tcgPlaceholder && typeof obj.tcgPlaceholder === 'object') {
        // Serialising hands over the live layer's own placeholder object, and
        // callers rewrite what this returns: give the file a copy of its own.
        obj.tcgPlaceholder = JSON.parse(JSON.stringify(obj.tcgPlaceholder));
        walk([obj.tcgPlaceholder]);
      }
    }
  };
  walk(canvasJSON?.objects);
  return found;
}

/**
 * A file that is not embedding its pictures keeps a texture by its workspace
 * path alone, as it keeps images; an embedded copy is only kept when there is
 * no path to go back to.
 */
export function dropTextureCopies(canvasJSON) {
  for (const obj of texturedJSON(canvasJSON)) {
    const texture = cleanTexture(obj.tcgTexture);
    if (texture?.path) delete texture.data;
    obj.tcgTexture = texture;
  }
}

/** Whether a texture is loaded and will be drawn. */
export function textureShown(texture) {
  const clean = cleanTexture(texture);
  return !!(clean && loaded.get(sourceOf(clean))?.canvas);
}

/* ------------------------------------------------------------- drawing -- */

/** Fabric's pattern with the size set as the browser draws it (below). */
let TexturePattern = null;

/** The pattern a layer's texture is drawn with, or `null` (draw the fill). */
function patternFor(obj) {
  const texture = cleanTexture(obj.tcgTexture);
  if (!texture || !TexturePattern || !canTexture(obj)) return null;
  const canvas = loaded.get(sourceOf(texture))?.canvas;
  if (!canvas) return null;
  return new TexturePattern({ source: canvas, repeat: 'repeat' }, texture.scale / 100 / canvas.tcgDensity);
}

if (typeof fabric !== 'undefined' && fabric.Pattern && fabric.FabricObject) {
  /*
   * The size is set on the browser's own pattern rather than as Fabric's
   * patternTransform: on text, a patternTransform makes Fabric paint the
   * whole box into a new canvas for every character it draws.
   */
  TexturePattern = class extends fabric.Pattern {
    constructor(options, scale) {
      super(options);
      this.tcgScale = scale;
    }

    toLive(ctx) {
      const pattern = super.toLive(ctx);
      if (pattern && this.tcgScale !== 1) pattern.setTransform(new DOMMatrix([this.tcgScale, 0, 0, this.tcgScale, 0, 0]));
      return pattern;
    }
  };

  const render = fabric.FabricObject.prototype.render;
  fabric.FabricObject.prototype.render = function renderWithTexture(...args) {
    const pattern = this.tcgTexture ? patternFor(this) : null;
    if (!pattern) return render.apply(this, args);
    const fill = this.fill;
    this.fill = pattern;
    try {
      return render.apply(this, args);
    } finally {
      this.fill = fill;
    }
  };
}
