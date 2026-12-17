/*
 * Asset library panel — thumbnail browser over the workspace asset folders,
 * with click-to-place, drag-to-canvas and file import.
 */

import { $, $$, activatable, bytes, el, on } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { api } from '../core/api.js';
import { assets } from '../core/assets.js';
import { editor } from '../core/editor.js';
import { state } from '../core/state.js';
import { setFieldImage } from '../core/templates.js';
import { forgetMissingArt, placeArt, settled } from '../core/cards.js';
import { openModal, toast } from './dialogs.js';

let category = 'frames';
let query = '';

/** Which folder is showing, for the eye and for a screen reader. */
function markTab(tab, active) {
  tab.classList.toggle('active', active);
  tab.setAttribute('aria-pressed', String(active));
}

export function initAssetPanel() {
  category = state.settings.assetCategory || 'frames';
  $$('#assetTabs .tab').forEach((tab) => {
    markTab(tab, tab.dataset.cat === category);
    on(tab, 'click', () => {
      category = tab.dataset.cat;
      state.set('assetCategory', category);
      $$('#assetTabs .tab').forEach((t) => markTab(t, t === tab));
      render();
    });
  });

  on($('#assetSearch'), 'input', (e) => {
    query = e.target.value;
    render();
  });

  on(document, 'click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'reload-assets') refresh();
    else if (action === 'import-asset') $('#assetFileInput').click();
    else if (action === 'reveal-workspace') showWorkspacePath();
  });

  on($('#assetFileInput'), 'change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    const target = category;
    const imported = [];
    const failed = [];
    // One at a time, so a file that cannot be copied is named and does not
    // take the ones after it along.
    for (const file of files) {
      try {
        imported.push(...(await assets.importFiles([file], target)));
      } catch (err) {
        failed.push(`${file.name} (${err.message})`);
      }
    }
    const into = [...new Set(imported.map((item) => item.category || target))].join(' and ');
    const done = imported.length ? `Imported ${imported.length} file${imported.length === 1 ? '' : 's'} into ${into}.` : '';
    if (failed.length) {
      const named = failed.slice(0, 3).join(', ') + (failed.length > 3 ? ` and ${failed.length - 3} more` : '');
      toast(`${done ? `${done} ` : ''}Could not import ${named}.`, 'err', 7000);
    } else {
      toast(done, 'ok');
    }
    render();
  });

  bus.on(EVT.ASSETS, render);
  initCanvasDrop();
  render();
}

export async function refresh() {
  try {
    await assets.refresh({ strict: true });
  } catch (err) {
    toast(`Could not read the asset folders: ${err.message}`, 'err');
  }
  render();
}

/* ---------------------------------------------------------------- render */

function render() {
  const grid = $('#assetGrid');
  if (!grid) return;
  const items = assets.list(category, query);
  grid.innerHTML = '';

  if (!items.length) {
    grid.append(
      el('div', {
        class: 'grid-empty',
        html: api.online
          ? `Nothing in <b>assets/${category}</b> yet.<br>Drop files into that folder and press ⟳, or use Import.`
          : 'Running without the local server — use Import to load files for this session.',
      })
    );
    updateMeta(0);
    return;
  }

  for (const item of items) {
    const cell = el('div', {
      class: 'asset-cell',
      draggable: 'true',
      title: `${item.name}${item.group ? ` · ${item.group}` : ''}\n${item.file || ''}`,
    });

    if (category === 'fonts') {
      cell.append(el('span', { class: 'font-chip', text: 'Aa', style: `font-family:"${assets.familyOf(item)}"` }));
    } else {
      cell.append(el('img', { src: item.url || api.fileURL(item.path), loading: 'lazy', alt: item.name }));
    }
    cell.append(el('span', { class: 'cell-name', text: item.name }));

    cell.addEventListener('click', () => placeAsset(item));
    activatable(cell, () => placeAsset(item), {
      label: category === 'fonts' ? `Use font ${item.name}` : `Place ${item.name}`,
    });
    cell.addEventListener('mouseenter', () => updateMeta(items.length, item));
    cell.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(
        'application/x-tcg-asset',
        JSON.stringify({ ...item, category })
      );
      e.dataTransfer.effectAllowed = 'copy';
    });

    grid.append(cell);
  }
  updateMeta(items.length);
}

function updateMeta(count, item) {
  const meta = $('#assetMeta');
  if (!meta) return;
  if (item) {
    meta.textContent = `${item.file || item.name}${item.size ? ` · ${bytes(item.size)}` : ''}`;
  } else {
    meta.textContent = `${count} item${count === 1 ? '' : 's'} in ${category}`;
  }
}

/* ----------------------------------------------------------------- place */

export async function placeAsset(item, dropPoint = null) {
  const cat = item.category || category;
  const url = item.url || api.fileURL(item.path);

  if (cat === 'fonts') {
    const target = editor.selection().filter((o) => o.type === 'textbox' || o.type === 'i-text');
    if (!target.length) {
      toast(`“${assets.familyOf(item)}” is ready to use — pick it in Typography.`, 'info');
      return null;
    }
    const family = assets.familyOf(item);
    target.forEach((o) => o.set('fontFamily', family));
    editor.canvas.requestRenderAll();
    editor.touch();
    toast(`Applied ${family} to ${target.length} text layer${target.length === 1 ? '' : 's'}.`, 'ok');
    return null;
  }

  try {
    const placed = await placeImage(cat, item, url, dropPoint);
    // Scaling and restacking happen after place() has already told the panels
    // about the new layer, so without this the Layers list showed a background
    // on top of everything (and a drag there moved the wrong layer) and
    // Properties showed the size the image had before it was fitted.
    editor.touch();
    editor.emitSelection();
    return placed;
  } catch (err) {
    toast(`Could not place ${item.name}: ${err.message}`, 'err');
    return null;
  }
}

async function placeImage(cat, item, url, dropPoint) {
  const { width: W, height: H } = state.card;

  if (cat === 'frames') {
    const img = await editor.addImage(url, {
      assetPath: item.path,
      tcgKind: 'frame',
      tcgName: `Frame: ${item.name}`,
      center: false,
    });
    img.set({ scaleX: W / img.width, scaleY: H / img.height, left: 0, top: 0 });
    img.setCoords();
    editor.canvas.bringObjectToFront(img);
    editor.canvas.requestRenderAll();
    return img;
  }

  if (cat === 'backgrounds' || cat === 'textures') {
    const img = await editor.addImage(url, {
      assetPath: item.path,
      tcgKind: 'background',
      tcgName: `${cat === 'textures' ? 'Texture' : 'Background'}: ${item.name}`,
      center: false,
    });
    const scale = Math.max(W / img.width, H / img.height);
    img.set({
      scaleX: scale,
      scaleY: scale,
      left: (W - img.width * scale) / 2,
      top: (H - img.height * scale) / 2,
    });
    img.setCoords();
    editor.canvas.sendObjectToBack(img);
    editor.canvas.requestRenderAll();
    return img;
  }

  if (cat === 'icons') {
    const img = await editor.addImage(url, {
      assetPath: item.path,
      tcgKind: 'icon',
      tcgName: `Icon: ${item.name}`,
      center: !dropPoint,
    });
    const target = W * 0.14;
    img.scaleToWidth(target);
    if (dropPoint) {
      img.set({ left: dropPoint.x - target / 2, top: dropPoint.y - img.getScaledHeight() / 2 });
    }
    img.setCoords();
    editor.canvas.requestRenderAll();
    return img;
  }

  /* artwork: drop straight into the art slot when the template has one */
  // A card still switching in would put its own art over this one, and a
  // switch started while it loads would carry it to the next card. placeArt
  // waits for the first and holds back the second, and counts as a placement
  // from this moment, so a render asked for straight after waits for it.
  if (editor.findBySlot('art').length) {
    return await placeArt(async () => {
      const img = await setFieldImage('art', url, { assetPath: item.path });
      forgetMissingArt('art');
      return img;
    });
  }
  await settled();
  const img = await editor.addImage(url, {
    assetPath: item.path,
    tcgKind: 'art',
    tcgName: item.name,
    center: !dropPoint,
  });
  if (dropPoint) {
    img.set({
      left: dropPoint.x - img.getScaledWidth() / 2,
      top: dropPoint.y - img.getScaledHeight() / 2,
    });
    img.setCoords();
    editor.canvas.requestRenderAll();
  }
  return img;
}

/* ------------------------------------------------------------- canvas DnD */

function initCanvasDrop() {
  const scroll = $('#canvasScroll');
  if (!scroll) return;

  const pointOf = (e) => {
    const rect = editor.canvas.upperCanvasEl.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / editor.zoom,
      y: (e.clientY - rect.top) / editor.zoom,
    };
  };

  scroll.addEventListener('dragover', (e) => {
    e.preventDefault();
    scroll.classList.add('drop-target');
  });
  scroll.addEventListener('dragleave', () => scroll.classList.remove('drop-target'));

  scroll.addEventListener('drop', async (e) => {
    e.preventDefault();
    scroll.classList.remove('drop-target');
    const point = pointOf(e);

    const payload = e.dataTransfer.getData('application/x-tcg-asset');
    if (payload) {
      try {
        await placeAsset(JSON.parse(payload), point);
      } catch (err) {
        toast(`Drop failed: ${err.message}`, 'err');
      }
      return;
    }

    const files = Array.from(e.dataTransfer.files || []).filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    try {
      for (const file of files) {
        const source = await assets.sourceForFile(file, category === 'fonts' ? 'art' : category);
        const img = await editor.addImage(source.url, {
          assetPath: source.path,
          tcgName: file.name.replace(/\.[^.]+$/, ''),
          center: false,
        });
        img.set({
          left: point.x - img.getScaledWidth() / 2,
          top: point.y - img.getScaledHeight() / 2,
        });
        img.setCoords();
      }
    } catch (err) {
      toast(`Could not place dropped files: ${err.message}`, 'err');
      return;
    }
    editor.canvas.requestRenderAll();
    toast(`Placed ${files.length} image${files.length === 1 ? '' : 's'} and added them to your library.`, 'ok');
  });
}

/* --------------------------------------------------------------- helpers */

function showWorkspacePath() {
  const root = api.workspacePath || '(running without the local server)';
  openModal({
    title: 'Workspace folder',
    body: el('div', { class: 'stack' }, [
      el('p', { class: 'hint', text: 'Drop your own frames, icons, backgrounds and fonts into these folders, then press ⟳ in the Asset Library.' }),
      el('div', { class: 'path', text: root }),
      el('div', { class: 'kv' }, [
        el('span', { text: 'Frames' }), el('span', { class: 'path', text: 'assets/frames' }),
        el('span', { text: 'Backgrounds' }), el('span', { class: 'path', text: 'assets/backgrounds' }),
        el('span', { text: 'Icons' }), el('span', { class: 'path', text: 'assets/icons' }),
        el('span', { text: 'Artwork' }), el('span', { class: 'path', text: 'assets/art' }),
        el('span', { text: 'Textures' }), el('span', { class: 'path', text: 'assets/textures' }),
        el('span', { text: 'Fonts (.ttf/.otf)' }), el('span', { class: 'path', text: 'assets/fonts' }),
      ]),
    ]),
    buttons: [{ label: 'Close', primary: true, onClick: (close) => close() }],
  });
}
