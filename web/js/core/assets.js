/*
 * Asset library — indexes the workspace/assets folders and registers any
 * fonts found there with the browser so they can be used on the canvas.
 */

import { api } from './api.js';
import { bus, EVT } from '../util/bus.js';
import { slugify } from '../util/dom.js';
import { addIconFont } from './icons.js';

/* Fonts that are safe to use with no network access. */
export const BUILTIN_FONTS = [
  'Georgia',
  'Times New Roman',
  'Palatino Linotype',
  'Book Antiqua',
  'Garamond',
  'Arial',
  'Helvetica',
  'Verdana',
  'Tahoma',
  'Trebuchet MS',
  'Segoe UI',
  'Impact',
  'Courier New',
  'Lucida Console',
  'system-ui',
];

/* What the server lists from the asset folders. A file of any other kind is
   copied there but never shown, so an import of one has to say so. */
const LISTED = /\.(png|jpe?g|webp|gif|svg|avif|bmp|ttf|otf|woff2?)$/i;

class AssetLibrary {
  constructor() {
    this.index = {
      frames: [],
      backgrounds: [],
      icons: [],
      art: [],
      textures: [],
      fonts: [],
    };
    this.customFonts = new Map(); // family -> {family, path, source}
  }

  /**
   * Read the library again. A failure keeps what was listed before; with
   * `strict` it is also thrown, for a caller that has someone to tell.
   */
  async refresh({ strict = false } = {}) {
    let failed = null;
    if (api.online) {
      try {
        const index = await api.listAssets();
        this.index = { ...this.index, ...index };
      } catch (err) {
        console.warn('[assets] refresh failed', err);
        failed = err;
      }
    }
    await this.registerFonts();
    bus.emit(EVT.ASSETS, this.index);
    if (strict && failed) throw failed;
    return this.index;
  }

  list(category, query = '') {
    const items = this.index[category] || [];
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.group || '').toLowerCase().includes(q)
    );
  }

  count(category) {
    return (this.index[category] || []).length;
  }

  /* ---------------------------------------------------------------- fonts */

  async registerFonts() {
    const files = this.index.fonts || [];
    for (const file of files) {
      const family = fontFamilyName(file.name);
      if (this.customFonts.has(family)) continue;
      try {
        const url = api.fileURL(file.path);
        const face = new FontFace(family, `url("${url}")`);
        await face.load();
        document.fonts.add(face);
        this.customFonts.set(family, { family, path: file.path, source: 'workspace' });
        // A font may also be an icon font; only plain TrueType/OpenType can
        // say so, because a WOFF's tables are compressed.
        if (/^(ttf|otf)$/i.test(file.ext || '')) {
          const res = await fetch(url);
          if (res.ok) addIconFont(family, await res.arrayBuffer());
        }
      } catch (err) {
        console.warn(`[assets] could not load font ${file.file}`, err);
      }
    }
    bus.emit(EVT.FONTS, this.fontFamilies());
  }

  /** Register a font the user picked from disk without the backend. */
  async registerFontFromFile(file) {
    const family = fontFamilyName(file.name.replace(/\.[^.]+$/, ''));
    const buffer = await file.arrayBuffer();
    const face = new FontFace(family, buffer);
    await face.load();
    document.fonts.add(face);
    this.customFonts.set(family, { family, path: null, source: 'local' });
    addIconFont(family, buffer);
    bus.emit(EVT.FONTS, this.fontFamilies());
    return family;
  }

  /**
   * The family a library font is registered under. Its file name is not the
   * family — hyphens and underscores become spaces — so anything applying a
   * font from the library must ask here, or it sets a name the browser has
   * never heard of and the text quietly falls back to a default face.
   */
  familyOf(item) {
    return fontFamilyName(item?.name ?? '');
  }

  fontFamilies() {
    return [...this.customFonts.keys()].sort().concat(BUILTIN_FONTS);
  }

  /* -------------------------------------------------------------- imports */

  /**
   * Turn a file the user picked into a source the canvas can keep.
   *
   * A `blob:` URL is only valid while the tab that made it is open, so putting
   * one on the canvas saves a project that points at nothing — the artwork is
   * simply gone on reopen, with no error anywhere. Every file picker goes
   * through here instead: with the backend running the file is copied into the
   * workspace and referenced by path, and without it the pixels are inlined as
   * a data URL.
   */
  async sourceForFile(file, category = 'art') {
    if (api.online) {
      const dataURL = await fileToDataURL(file);
      const res = await api.uploadAsset({ category, filename: file.name, dataURL });
      await this.refresh();
      return { url: api.fileURL(res.path), path: res.path };
    }
    return { url: await fileToDataURL(file), path: null };
  }

  /**
   * Import files into the workspace. With the backend running they are copied
   * into workspace/assets/<category>; otherwise they are kept in memory for
   * this session only.
   */
  async importFiles(fileList, category = 'art') {
    const results = [];
    try {
      for (const file of Array.from(fileList)) {
        const isFont = /\.(ttf|otf|woff2?)$/i.test(file.name);
        // The fonts folder only lists font files, so a picture sent there from
        // the Fonts tab was written to disk and never seen again.
        const targetCategory = isFont ? 'fonts' : category === 'fonts' ? 'art' : category;

        if (api.online) {
          if (!LISTED.test(file.name)) throw new Error('not a picture or font type the library can show');
          const dataURL = await fileToDataURL(file);
          const res = await api.uploadAsset({
            category: targetCategory,
            filename: file.name,
            dataURL,
          });
          results.push({ ...res, name: file.name, category: targetCategory });
        } else if (isFont) {
          const family = await this.registerFontFromFile(file);
          results.push({ name: file.name, family, local: true, category: targetCategory });
        } else {
          // Never a blob: URL. The library feeds the canvas, the canvas feeds the
          // project file, and a blob: URL dies with the tab — the artwork would
          // simply be gone on reopen with nothing to say why.
          const url = await fileToDataURL(file);
          const entry = {
            name: file.name.replace(/\.[^.]+$/, ''),
            file: file.name,
            path: null,
            url,
            group: 'session',
            size: file.size,
            local: true,
            category: targetCategory,
          };
          this.index[targetCategory] = [entry, ...(this.index[targetCategory] || [])];
          results.push(entry);
        }
      }
    } finally {
      // Files copied before one that failed are in the folder all the same.
      await this.refresh();
    }
    return results;
  }
}

function fontFamilyName(stem) {
  // A quote or backslash cannot survive being written into a CSS font list
  // (icons.js quotes every family), so the name registered here must not have
  // one either, or the two names disagree and the font is never used.
  const clean = String(stem).replace(/["\\]/g, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean || slugify(stem, 'Custom Font');
}

function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export const assets = new AssetLibrary();
