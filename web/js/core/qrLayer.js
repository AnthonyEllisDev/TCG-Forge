/**
 * A text layer drawn as a QR code.
 *
 * `tcgQr` on a text box is an error correction level (`'L'`, `'M'`, `'Q'` or
 * `'H'`); the layer then draws the code for its words instead of the words.
 * Everything that already works on words therefore works on the code: a field
 * slot makes it a Card Fields box and a spreadsheet column, every card keeps
 * its own link, the filter and the table find it, and a batch row fills it.
 * Only the level is saved; the code is worked out again whenever the words
 * change (`core/qr.js`), so there is no picture to go stale or missing.
 *
 * The box is square — as tall as it is wide — and holds a light margin four
 * modules wide round the code, which readers need to find it. Dark modules
 * are drawn in the layer's colour; the light ones are the layer's background
 * colour, white when the code is turned on, or clear if that is taken away.
 * Words longer than a code can hold draw a crossed box, and the layer is
 * reported with the text that does not fit.
 */

import { cleanLevel, encodeQR } from './qr.js';
import { plainText } from './markup.js';
// Its measuring wrap must run before this one, which has the last word on
// the box's height.
import './textPlace.js';

/** The light margin round the code, in modules, as the standard asks. */
export const QUIET_ZONE = 4;

/** The colour a code is given behind it when it is turned on. */
export const QR_LIGHT = '#ffffff';

/** The level of a QR layer, or `undefined` for every other layer. */
export function qrLevel(obj) {
  return obj?.type === 'textbox' ? cleanLevel(obj.tcgQr) : undefined;
}

/** The words a QR layer holds: what is typed, without bold/italic tags. */
export function qrText(obj) {
  return plainText(String(obj?.text ?? '')).trim();
}

/**
 * The code a QR layer draws, `{size, modules}`, `{error}` when its words do
 * not fit, or `null` for a layer that is not a code or holds no words. Kept
 * on the layer until its words or level change.
 */
export function qrCodeOf(obj) {
  const level = qrLevel(obj);
  if (!level) return null;
  const text = qrText(obj);
  if (!text) return null;
  const key = `${level}\u0001${text}`;
  if (obj._qrKey !== key) {
    try {
      obj._qrCode = encodeQR(text, level);
    } catch (err) {
      obj._qrCode = { error: err.message };
    }
    obj._qrKey = key;
  }
  return obj._qrCode;
}

/** Whether a QR layer's words are more than a code can hold. */
export function qrTooLong(obj) {
  return !!qrCodeOf(obj)?.error;
}

/* ------------------------------------------------------------- drawing -- */

function drawCode(obj, ctx) {
  const side = obj.width;
  const code = qrCodeOf(obj);
  if (!code) return;
  ctx.save();
  if (code.error) {
    // Nothing a phone could read: say so on the card rather than draw half.
    ctx.strokeStyle = '#ef4d5a';
    ctx.lineWidth = Math.max(2, side / 60);
    ctx.beginPath();
    ctx.rect(-side / 2, -side / 2, side, side);
    ctx.moveTo(-side / 2, -side / 2);
    ctx.lineTo(side / 2, side / 2);
    ctx.moveTo(side / 2, -side / 2);
    ctx.lineTo(-side / 2, side / 2);
    ctx.stroke();
    ctx.restore();
    return;
  }
  const { size, modules } = code;
  const unit = side / (size + QUIET_ZONE * 2);
  const origin = -side / 2 + QUIET_ZONE * unit;
  ctx.fillStyle = typeof obj.fill === 'string' && obj.fill ? obj.fill : '#000000';
  // One path for every module: separate fills would leave hairline seams
  // between neighbours wherever the edges fall between pixels.
  ctx.beginPath();
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!modules[y * size + x]) continue;
      // Run the dark modules of a row together.
      let end = x;
      while (end + 1 < size && modules[y * size + end + 1]) end += 1;
      ctx.rect(origin + x * unit, origin + y * unit, (end - x + 1) * unit, unit);
      x = end;
    }
  }
  ctx.fill();
  ctx.restore();
}

if (typeof fabric !== 'undefined' && fabric.Textbox) {
  const textbox = fabric.Textbox.prototype;

  const measure = textbox.initDimensions;
  textbox.initDimensions = function initDimensionsAsCode(...args) {
    const width = this.width;
    const result = measure.apply(this, args);
    if (this.initialized && qrLevel(this)) {
      // A long link is one long word, which would widen a text box to fit
      // it; the code fills the box it was given instead.
      if (width > 0) this.width = width;
      this.height = this.width;
    }
    return result;
  };

  const render = textbox._render;
  textbox._render = function renderAsCode(ctx) {
    if (!qrLevel(this)) return render.call(this, ctx);
    return drawCode(this, ctx);
  };
}
