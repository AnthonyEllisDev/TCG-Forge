/*
 * Layer effects: gradients, strokes, shadows and image adjustments.
 * Everything here reads and writes plain Fabric properties so the results
 * survive save/load without any extra bookkeeping.
 */

import { isHex, toHex } from '../util/dom.js';

/* ------------------------------------------------------- transparency ---- */

/** How solid a colour is, 0 (clear) to 1. No colour at all counts as solid. */
export function alphaOf(color) {
  return typeof color === 'string' && color ? new fabric.Color(color).getAlpha() : 1;
}

/** `color` made as solid as `alpha` says; a plain hex when that is fully. */
export function withAlpha(color, alpha) {
  const made = new fabric.Color(color);
  return alpha < 1 ? made.setAlpha(Math.max(0, alpha)).toRgba() : `#${made.toHex().toLowerCase()}`;
}

/** `hex`, as see-through as the colour it replaces. */
const recolour = (old, hex) => withAlpha(hex, alphaOf(old));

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
  if (typeof fill === 'string') {
    const alpha = alphaOf(fill);
    return { a: toHex(fill, '#ffffff'), b: '#000000', alphaA: alpha, alphaB: alpha, angle: 90 };
  }
  if (fill?.colorStops?.length) {
    const stops = [...fill.colorStops].sort((x, y) => x.offset - y.offset);
    return {
      a: toHex(stops[0].color, '#ffffff'),
      b: toHex(stops[stops.length - 1].color, '#000000'),
      alphaA: alphaOf(stops[0].color),
      alphaB: alphaOf(stops[stops.length - 1].color),
      angle: gradientAngle(fill),
    };
  }
  return { a: '#ffffff', b: '#000000', alphaA: 1, alphaB: 1, angle: 90 };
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

/**
 * Change a plain fill's colour or its transparency (`alpha`, 0 to 1), keeping
 * the other. A colour fills any layer; a transparency alone means nothing to
 * one with a gradient or no fill, which is left as it is.
 */
export function editSolidFill(obj, { color, alpha } = {}) {
  const solid = fillMode(obj) === 'solid';
  if (color !== undefined) setSolidFill(obj, solid ? recolour(obj.fill, color) : color);
  if (alpha !== undefined && solid) setSolidFill(obj, withAlpha(obj.fill, alpha));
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

export const isGradient = (fill) => fill?.type === 'linear' || fill?.type === 'radial';

/**
 * Change one thing about a layer's gradient — `type`, `angle`, `from` or
 * `to`, or how solid either end is (`fromAlpha`, `toAlpha`, 0 to 1) — and
 * keep the rest of it. The panel shows the two ends and an angle, but a
 * gradient may hold more stops than that: rebuilding it from what the panel
 * shows turned a fade over the artwork into a solid block at the first touch
 * of the angle. Returns false for a layer with no gradient to change.
 */
export function editGradient(obj, { type, angle, from, to, fromAlpha, toAlpha } = {}) {
  const fill = obj?.fill;
  if (!isGradient(fill) || !fill.colorStops?.length) return false;
  const stops = fill.colorStops.map((stop) => ({ ...stop })).sort((x, y) => x.offset - y.offset);
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (from !== undefined) first.color = recolour(first.color, from);
  if (to !== undefined) last.color = recolour(last.color, to);
  if (fromAlpha !== undefined) first.color = withAlpha(first.color, fromAlpha);
  if (toAlpha !== undefined) last.color = withAlpha(last.color, toAlpha);
  paintGradient(obj, type ?? fill.type, angle ?? gradientAngle(fill), stops);
  return true;
}

/** Run a layer's gradient edge to edge again after its width or height changed. */
export function refitGradient(obj) {
  if (isGradient(obj?.fill) && obj.fill.gradientUnits !== 'percentage') editGradient(obj);
}

/**
 * A layer's fill as plain JSON, to give another layer: a colour, '' for none,
 * or a gradient's kind, angle and stops. A gradient laid in pixels across one
 * layer is laid again across the next (paintFill), so it runs edge to edge on
 * a box of any size.
 */
export function fillOf(obj) {
  const fill = obj?.fill;
  if (!isGradient(fill)) return typeof fill === 'string' ? fill : '';
  if (fill.gradientUnits === 'percentage') return { gradient: JSON.parse(JSON.stringify(fill.toObject())) };
  return { type: fill.type, angle: gradientAngle(fill), colorStops: (fill.colorStops || []).map((stop) => ({ ...stop })) };
}

/** Fill a layer with what fillOf() read off another. */
export function paintFill(obj, fill) {
  if (fill?.gradient) obj.set('fill', new fabric.Gradient(fill.gradient));
  else if (fill?.colorStops?.length) paintGradient(obj, fill.type, fill.angle, fill.colorStops.map((stop) => ({ ...stop })));
  else setSolidFill(obj, typeof fill === 'string' ? fill : '');
}

/* ------------------------------------------------------------- stroke ---- */

export function strokeStyleOf(obj) {
  const dash = obj?.strokeDashArray;
  if (!dash || !dash.length) return 'solid';
  return dash[0] <= (obj.strokeWidth || 1) * 1.2 ? 'dotted' : 'dashed';
}

/** Set what is given of a layer's stroke; the rest of it stays as it is. */
export function setStroke(obj, { color, alpha, width, style } = {}) {
  // An outline is part of a layer's size, so a new width moves its middle.
  // Placed art sits in its window by its middle: it would slide off-centre,
  // and the card on screen be taken to have framed it so. Its parent's
  // coordinates, which are the selection's inside a multi-layer selection.
  const centre = obj.tcgArtBox ? obj.getRelativeCenterPoint() : null;
  // Dashes are sized from the width, so a new width draws them again.
  const dashes = style ?? (width === undefined ? null : strokeStyleOf(obj));
  if (color !== undefined) obj.set('stroke', width === 0 ? obj.stroke : recolour(obj.stroke, color));
  if (alpha !== undefined && obj.stroke) obj.set('stroke', withAlpha(obj.stroke, alpha));
  if (width !== undefined) obj.set('strokeWidth', width);
  const w = obj.strokeWidth || 1;
  if (dashes === 'dashed') obj.set('strokeDashArray', [w * 3, w * 2]);
  else if (dashes === 'dotted') obj.set('strokeDashArray', [w, w * 1.8]);
  else if (dashes === 'solid') obj.set('strokeDashArray', null);
  obj.set('strokeUniform', true);
  if (centre) {
    obj.setPositionByOrigin(centre, 'center', 'center');
    obj.setCoords();
  }
}

/* ------------------------------------------------------------- shadow ---- */

export function shadowValues(obj) {
  const s = obj?.shadow;
  if (!s) return { on: false, color: '#000000', alpha: 1, blur: 12, x: 0, y: 4 };
  return {
    on: true,
    color: toHex(s.color, '#000000'),
    alpha: alphaOf(s.color),
    blur: s.blur ?? 12,
    x: s.offsetX ?? 0,
    y: s.offsetY ?? 4,
  };
}

/** Change only what is given of a layer's shadow; false when it has none. */
export function editShadow(obj, { color, alpha, ...change } = {}) {
  const s = obj?.shadow;
  if (!s) return false;
  let colour = color === undefined ? s.color : recolour(s.color, color);
  if (alpha !== undefined) colour = withAlpha(colour, alpha);
  setShadow(obj, { color: colour, blur: s.blur, x: s.offsetX, y: s.offsetY, ...change });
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

/* ------------------------------------------------- colouring a picture ---- */

/**
 * How a picture is coloured. *Dye* multiplies, so white takes the colour,
 * black stays black and every shade between keeps its depth — a grey frame
 * becomes a red one. *Paint* puts the colour over every pixel the picture
 * has, keeping only its shape and see-through parts — an icon in one colour.
 * The amount fades either back towards the picture as it was.
 */
export const TINT_MODES = ['dye', 'paint'];
export const DEFAULT_TINT = '#c0392b';

/** A tint as `{mode, color, amount}`, or null when it would change nothing. */
export function cleanTint(value) {
  if (!value || !TINT_MODES.includes(value.mode)) return null;
  const color = isHex(value.color) ? toHex(value.color) : DEFAULT_TINT;
  const amount = Math.round(Math.min(100, Math.max(0, Number(value.amount ?? 100))));
  return amount ? { mode: value.mode, color, amount } : null;
}

const TINT_SHADER = {
  dye: 'gl_FragColor.rgb *= mix(vec3(1.0), uColor.rgb, uColor.a);',
  paint: 'gl_FragColor.rgb = mix(color.rgb, uColor.rgb, uColor.a);',
};

/*
 * Fabric's own BlendColor cannot do this: its multiply darkens by the amount
 * rather than fading towards the picture, so a half-strength dye would turn a
 * white frame grey. One filter with both paths (WebGL and 2D) that read the
 * same is registered by name, so a saved project brings it back.
 */
class Tint extends fabric.filters.BaseFilter {
  static type = 'Tint';
  static defaults = { mode: 'dye', color: DEFAULT_TINT, alpha: 1 };
  static uniformLocations = ['uColor'];

  getCacheKey() {
    return `${this.type}_${this.mode}`;
  }

  getFragmentSource() {
    return `
      precision highp float;
      uniform sampler2D uTexture;
      uniform vec4 uColor;
      varying vec2 vTexCoord;
      void main() {
        vec4 color = texture2D(uTexture, vTexCoord);
        gl_FragColor = color;
        if (color.a > 0.0) {
          ${TINT_SHADER[this.mode] || TINT_SHADER.dye}
        }
      }`;
  }

  applyTo2d({ imageData: { data } }) {
    const [r, g, b] = new fabric.Color(this.color).getSource();
    const k = this.alpha;
    const paint = this.mode === 'paint';
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue;
      if (paint) {
        data[i] += (r - data[i]) * k;
        data[i + 1] += (g - data[i + 1]) * k;
        data[i + 2] += (b - data[i + 2]) * k;
      } else {
        data[i] *= 1 + (r / 255 - 1) * k;
        data[i + 1] *= 1 + (g / 255 - 1) * k;
        data[i + 2] *= 1 + (b / 255 - 1) * k;
      }
    }
  }

  sendUniformData(gl, uniforms) {
    const [r, g, b] = new fabric.Color(this.color).getSource();
    gl.uniform4fv(uniforms.uColor, [r / 255, g / 255, b / 255, this.alpha]);
  }

  isNeutralState() {
    return !this.alpha;
  }
}
fabric.classRegistry.setClass(Tint);

export function filterValues(img) {
  const out = {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    blur: 0,
    grayscale: false,
    sepia: false,
    invert: false,
    tint: null,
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
    else if (type === 'tint') out.tint = cleanTint({ mode: f.mode, color: f.color, amount: (f.alpha ?? 1) * 100 });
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
  // After the colour adjustments, so Grayscale then a dye is a duotone.
  const tint = cleanTint(values.tint);
  if (tint) list.push(new Tint({ mode: tint.mode, color: tint.color, alpha: tint.amount / 100 }));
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

/**
 * Crop a picture to the part of it that shows in `box` (card pixels), where it
 * sits. A turned picture keeps the smallest upright crop of its own that
 * covers the box. One that lies outside the box altogether is left whole.
 */
export function cropToBox(img, box) {
  const matrix = img.calcTransformMatrix();
  const inverse = fabric.util.invertTransform(matrix);
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) =>
    fabric.util.transformPoint(new fabric.Point(box.left + x * box.width, box.top + y * box.height), inverse));
  // The layer's own space starts at its middle; a crop starts at its corner.
  const span = (axis, size) => {
    const at = corners.map((p) => p[axis] + size / 2);
    const from = Math.round(Math.min(size, Math.max(0, Math.min(...at))));
    const to = Math.round(Math.min(size, Math.max(0, Math.max(...at))));
    return [from, to];
  };
  const [x1, x2] = span('x', img.width);
  const [y1, y2] = span('y', img.height);
  if (x2 - x1 < 1 || y2 - y1 < 1) return;
  const centre = fabric.util.transformPoint(
    new fabric.Point((x1 + x2 - img.width) / 2, (y1 + y2 - img.height) / 2), matrix);
  img.set({ cropX: (img.cropX || 0) + x1, cropY: (img.cropY || 0) + y1, width: x2 - x1, height: y2 - y1 });
  img.setPositionByOrigin(centre, 'center', 'center');
  img.setCoords();
}

/** Scale an image so it fits inside (contain) or covers a target box. */
export function fitImage(img, box, mode = 'contain') {
  const w = img.width;
  const h = img.height;
  let scale;
  if (mode === 'cover') {
    scale = Math.max(box.width / w, box.height / h);
  } else {
    // An outline is drawn half outside the picture, so "inside" has to leave
    // room for it: scaled with the picture, or added after when uniform.
    const line = img.stroke && img.strokeWidth > 0 ? img.strokeWidth : 0;
    scale = img.strokeUniform
      ? Math.min(Math.max(box.width - line, 1) / w, Math.max(box.height - line, 1) / h)
      : Math.min(box.width / (w + line), box.height / (h + line));
  }
  img.set({ scaleX: scale, scaleY: scale });
  // Placed by its centre: `left`/`top` are a turned or flipped picture's
  // corner, so working them out as if it were upright put the picture half
  // outside the box.
  img.setPositionByOrigin(new fabric.Point(box.left + box.width / 2, box.top + box.height / 2), 'center', 'center');
  img.setCoords();
}
