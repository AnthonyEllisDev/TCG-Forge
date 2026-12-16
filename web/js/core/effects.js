/*
 * Layer effects: gradients, strokes, shadows and image adjustments.
 * Everything here reads and writes plain Fabric properties so the results
 * survive save/load without any extra bookkeeping.
 */

import { toHex } from '../util/dom.js';

/* --------------------------------------------------------------- fill ---- */

export function fillMode(obj) {
  const fill = obj?.fill;
  if (!fill) return 'none';
  if (typeof fill === 'string') return 'solid';
  if (fill.type === 'radial') return 'radial';
  if (fill.type === 'linear') return 'linear';
  return 'solid';
}

export function fillColors(obj) {
  const fill = obj?.fill;
  if (typeof fill === 'string') return { a: toHex(fill, '#ffffff'), b: '#000000', angle: 90 };
  if (fill?.colorStops?.length) {
    const stops = [...fill.colorStops].sort((x, y) => x.offset - y.offset);
    return {
      a: toHex(stops[0].color, '#ffffff'),
      b: toHex(stops[stops.length - 1].color, '#000000'),
      angle: gradientAngle(fill),
    };
  }
  return { a: '#ffffff', b: '#000000', angle: 90 };
}

/**
 * Recover a linear gradient's angle from the gradient itself.
 *
 * Fabric's `Gradient.toObject()` writes a fixed set of keys, so an angle
 * parked on the gradient object does not survive a save. The coordinates do,
 * and they already encode the angle — so read it back out of them rather than
 * storing it twice.
 */
function gradientAngle(fill) {
  const { x1 = 0, y1 = 0, x2 = 0, y2 = 0 } = fill.coords || {};
  if (fill.type !== 'linear' || (x1 === x2 && y1 === y2)) return 90;
  const deg = Math.round((Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI);
  return ((deg % 360) + 360) % 360;
}

export function setSolidFill(obj, color) {
  obj.set('fill', color);
}

/** Where a gradient runs on a layer of this size, from edge to edge. */
function gradientCoords(obj, type, angle) {
  const w = obj.width || 100;
  const h = obj.height || 100;
  const cx = w / 2;
  const cy = h / 2;
  if (type === 'radial') return { x1: cx, y1: cy, r1: 0, x2: cx, y2: cy, r2: Math.max(w, h) / 2 };
  const rad = (angle * Math.PI) / 180;
  const len = Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad));
  return {
    x1: cx - (Math.cos(rad) * len) / 2,
    y1: cy - (Math.sin(rad) * len) / 2,
    x2: cx + (Math.cos(rad) * len) / 2,
    y2: cy + (Math.sin(rad) * len) / 2,
  };
}

function paintGradient(obj, type, angle, colorStops) {
  obj.set('fill', new fabric.Gradient({
    type,
    gradientUnits: 'pixels',
    coords: gradientCoords(obj, type, angle),
    colorStops,
  }));
}

export function setGradientFill(obj, { type = 'linear', from = '#5b7cfa', to = '#0b1020', angle = 90 } = {}) {
  paintGradient(obj, type, angle, [
    { offset: 0, color: from },
    { offset: 1, color: to },
  ]);
}

const isGradient = (fill) => fill?.type === 'linear' || fill?.type === 'radial';

/**
 * Change one thing about a layer's gradient — `type`, `angle`, `from` or
 * `to` — and keep the rest of it. The panel shows two opaque colours and an
 * angle, but a gradient may hold more stops than that, and see-through ones:
 * rebuilding it from what the panel shows turned a fade over the artwork into
 * a solid block at the first touch of the angle. Returns false for a layer
 * with no gradient to change.
 */
export function editGradient(obj, { type, angle, from, to } = {}) {
  const fill = obj?.fill;
  if (!isGradient(fill) || !fill.colorStops?.length) return false;
  const stops = fill.colorStops.map((stop) => ({ ...stop })).sort((x, y) => x.offset - y.offset);
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (from !== undefined) first.color = recolour(first.color, from);
  if (to !== undefined) last.color = recolour(last.color, to);
  paintGradient(obj, type ?? fill.type, angle ?? gradientAngle(fill), stops);
  return true;
}

/** `hex`, as see-through as the colour it replaces. */
function recolour(old, hex) {
  const alpha = new fabric.Color(old).getAlpha();
  return alpha < 1 ? new fabric.Color(hex).setAlpha(alpha).toRgba() : hex;
}

/** Run a layer's gradient edge to edge again after its width or height changed. */
export function refitGradient(obj) {
  if (isGradient(obj?.fill) && obj.fill.gradientUnits !== 'percentage') editGradient(obj);
}

/* ------------------------------------------------------------- stroke ---- */

export function strokeStyleOf(obj) {
  const dash = obj?.strokeDashArray;
  if (!dash || !dash.length) return 'solid';
  return dash[0] <= (obj.strokeWidth || 1) * 1.2 ? 'dotted' : 'dashed';
}

/** Set what is given of a layer's stroke; the rest of it stays as it is. */
export function setStroke(obj, { color, width, style } = {}) {
  // Dashes are sized from the width, so a new width draws them again.
  const dashes = style ?? (width === undefined ? null : strokeStyleOf(obj));
  if (color !== undefined) obj.set('stroke', width === 0 ? obj.stroke : color);
  if (width !== undefined) obj.set('strokeWidth', width);
  const w = obj.strokeWidth || 1;
  if (dashes === 'dashed') obj.set('strokeDashArray', [w * 3, w * 2]);
  else if (dashes === 'dotted') obj.set('strokeDashArray', [w, w * 1.8]);
  else if (dashes === 'solid') obj.set('strokeDashArray', null);
  obj.set('strokeUniform', true);
}

/* ------------------------------------------------------------- shadow ---- */

export function shadowValues(obj) {
  const s = obj?.shadow;
  if (!s) return { on: false, color: '#000000', blur: 12, x: 0, y: 4 };
  return {
    on: true,
    color: toHex(s.color, '#000000'),
    blur: s.blur ?? 12,
    x: s.offsetX ?? 0,
    y: s.offsetY ?? 4,
  };
}

/** Change only what is given of a layer's shadow; false when it has none. */
export function editShadow(obj, change) {
  const s = obj?.shadow;
  if (!s) return false;
  // The colour as the shadow holds it, not as the panel's box shows it: that
  // box has no room for a see-through one, and moving a slider made it solid.
  setShadow(obj, { color: s.color, blur: s.blur, x: s.offsetX, y: s.offsetY, ...change });
  return true;
}

export function setShadow(obj, values) {
  if (!values || values.on === false) {
    obj.set('shadow', null);
    return;
  }
  obj.set(
    'shadow',
    new fabric.Shadow({
      color: values.color ?? '#000000',
      blur: Number(values.blur ?? 12),
      offsetX: Number(values.x ?? 0),
      offsetY: Number(values.y ?? 4),
      nonScaling: false,
    })
  );
}

/* ------------------------------------------------------- image filters ---- */

const FILTER_TYPES = {
  brightness: 'Brightness',
  contrast: 'Contrast',
  saturation: 'Saturation',
  blur: 'Blur',
  grayscale: 'Grayscale',
  sepia: 'Sepia',
  invert: 'Invert',
};

export function filterValues(img) {
  const out = {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    blur: 0,
    grayscale: false,
    sepia: false,
    invert: false,
  };
  for (const f of img?.filters || []) {
    const type = (f.type || '').toLowerCase();
    if (type === 'brightness') out.brightness = Math.round((f.brightness || 0) * 100);
    else if (type === 'contrast') out.contrast = Math.round((f.contrast || 0) * 100);
    else if (type === 'saturation') out.saturation = Math.round((f.saturation || 0) * 100);
    else if (type === 'blur') out.blur = Math.round((f.blur || 0) * 100);
    else if (type === 'grayscale') out.grayscale = true;
    else if (type === 'sepia') out.sepia = true;
    else if (type === 'invert') out.invert = true;
  }
  return out;
}

export function applyFilters(img, values) {
  if (!img || img.type !== 'image') return;
  const F = fabric.filters;
  const list = [];

  if (values.brightness) list.push(new F[FILTER_TYPES.brightness]({ brightness: values.brightness / 100 }));
  if (values.contrast) list.push(new F[FILTER_TYPES.contrast]({ contrast: values.contrast / 100 }));
  if (values.saturation) list.push(new F[FILTER_TYPES.saturation]({ saturation: values.saturation / 100 }));
  if (values.grayscale) list.push(new F[FILTER_TYPES.grayscale]());
  if (values.sepia && F.Sepia) list.push(new F.Sepia());
  if (values.invert) list.push(new F[FILTER_TYPES.invert]());
  if (values.blur) list.push(new F[FILTER_TYPES.blur]({ blur: values.blur / 100 }));

  img.filters = list;
  img.applyFilters();
}

/* ---------------------------------------------------------------- crop ---- */

export function cropValues(img) {
  const bw = img._baseWidth || img.width;
  const bh = img._baseHeight || img.height;
  const spanX = Math.max(0, bw - img.width);
  const spanY = Math.max(0, bh - img.height);
  return {
    w: Math.round((img.width / bw) * 100),
    h: Math.round((img.height / bh) * 100),
    x: spanX ? Math.round(((img.cropX || 0) / spanX) * 100) : 50,
    y: spanY ? Math.round(((img.cropY || 0) / spanY) * 100) : 50,
  };
}

export function applyCrop(img, { w, h, x, y }) {
  const bw = img._baseWidth || img.width;
  const bh = img._baseHeight || img.height;
  const newW = Math.max(8, Math.round((bw * w) / 100));
  const newH = Math.max(8, Math.round((bh * h) / 100));
  const spanX = Math.max(0, bw - newW);
  const spanY = Math.max(0, bh - newH);
  img.set({
    width: newW,
    height: newH,
    cropX: Math.round((spanX * x) / 100),
    cropY: Math.round((spanY * y) / 100),
  });
  img.setCoords();
}

export function resetCrop(img) {
  const bw = img._baseWidth || img.width;
  const bh = img._baseHeight || img.height;
  img.set({ width: bw, height: bh, cropX: 0, cropY: 0 });
  img.setCoords();
}

/** Scale an image so it fits inside (contain) or covers a target box. */
export function fitImage(img, box, mode = 'contain') {
  const w = img.width;
  const h = img.height;
  const scale =
    mode === 'cover'
      ? Math.max(box.width / w, box.height / h)
      : Math.min(box.width / w, box.height / h);
  img.set({ scaleX: scale, scaleY: scale });
  // Placed by its centre: `left`/`top` are a turned or flipped picture's
  // corner, so working them out as if it were upright put the picture half
  // outside the box.
  img.setPositionByOrigin(new fabric.Point(box.left + box.width / 2, box.top + box.height / 2), 'center', 'center');
  img.setCoords();
}
