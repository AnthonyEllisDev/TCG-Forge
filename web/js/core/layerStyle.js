/*
 * Copy style, paste style.
 *
 * Making a second title look like the first, or every stat box like the one
 * already finished, meant reading each setting off one layer and typing it
 * into the other. Copying a layer's style keeps how it looks — fill (and any
 * texture in it), outline, shadow, opacity and blend, and for text its
 * typeface and spacing, for a picture its adjustments — and pasting puts that
 * onto every selected layer, as far as each kind of layer can take it. One
 * paste is one undo step.
 *
 * What a layer *is* never travels: where it sits, its size and turn, its
 * words, slot, condition, numbering, print finish, auto-fit box and arc. Those
 * are the layout, and a style that moved them would be a paste of the layer.
 * A text's size stays too: a card's text boxes are each sized for their own
 * words, and the title's size pasted onto a type line ran it off the card.
 *
 * The copied style is plain JSON held for the session, so the source layer can
 * change or go and the paste still gives what was copied.
 */

import { bus, EVT } from '../util/bus.js';
import { editor } from './editor.js';
import { history } from './history.js';
import { isSwitching } from './cards.js';
import { labelOf } from './objects.js';
import { applyFilters, fillOf, filterValues, paintFill } from './effects.js';
import { cleanTexture } from './texture.js';

const TEXT_TYPES = new Set(['textbox', 'i-text', 'text']);

/** Which settings a layer can take: text, shape, image or group. */
export function styleKind(obj) {
  const type = String(obj?.type || '').toLowerCase();
  if (TEXT_TYPES.has(type)) return 'text';
  if (type === 'image') return 'image';
  if (type === 'group') return 'group';
  return 'shape';
}

/** Settings every kind of layer has. */
const SHARED = ['opacity', 'globalCompositeOperation'];
/** The outline, for any layer but a group. */
const OUTLINE = ['stroke', 'strokeWidth', 'strokeDashArray', 'strokeUniform', 'paintFirst'];
/** How words are set — everything but their size. */
const TYPE = ['fontFamily', 'fontWeight', 'fontStyle', 'underline', 'linethrough', 'textAlign', 'lineHeight', 'charSpacing'];

let copied = null;

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** The style of `obj` as plain JSON, with the kind it came from. */
export function readStyle(obj) {
  const kind = styleKind(obj);
  const style = { kind, from: labelOf(obj) };
  for (const key of SHARED) style[key] = plain(obj[key]);
  style.shadow = obj.shadow ? plain(obj.shadow.toObject?.() ?? obj.shadow) : null;
  if (kind !== 'group') for (const key of OUTLINE) style[key] = plain(obj[key] ?? null);
  if (kind === 'text' || kind === 'shape') {
    style.fill = fillOf(obj);
    // The picture tiled through the fill goes with it.
    style.texture = plain(cleanTexture(obj.tcgTexture) ?? null);
  }
  if (kind === 'text') {
    style.text = Object.fromEntries(TYPE.map((key) => [key, plain(obj[key])]));
    style.text.tcgIconColors = plain(obj.tcgIconColors);
  }
  if (kind === 'image') style.filters = filterValues(obj);
  return style;
}

/**
 * Put as much of `style` onto `obj` as its kind can take. Every layer takes
 * opacity, blend and shadow; a group's style carries nothing more, and a
 * picture takes no fill or font from a text's.
 */
export function applyStyle(obj, style) {
  const kind = styleKind(obj);
  // An outline is part of a layer's size. Placed art sits in its window by
  // its middle, and must not be taken to have been moved (as setStroke).
  // Read and put back in the layer's own parent's coordinates: inside a
  // multi-layer selection those are the selection's, not the card's.
  const centre = obj.tcgArtBox ? obj.getRelativeCenterPoint() : null;
  for (const key of SHARED) if (style[key] !== undefined) obj.set(key, style[key]);
  obj.set('shadow', style.shadow ? new fabric.Shadow(style.shadow) : null);
  if (kind !== 'group' && style.kind !== 'group') {
    for (const key of OUTLINE) obj.set(key, plain(style[key]));
  }
  if (kind === 'text' && style.text) {
    const { tcgIconColors, ...type } = style.text;
    for (const [key, value] of Object.entries(type)) if (value !== undefined) obj.set(key, value);
    obj.set('tcgIconColors', plain(tcgIconColors));
    obj.dirty = true;
  }
  // After the typeface, which changes the box a gradient is laid across.
  if ((kind === 'text' || kind === 'shape') && 'fill' in style) paintFill(obj, style.fill);
  if ((kind === 'text' || kind === 'shape') && 'texture' in style) editor.setTexture(obj, style.texture);
  if (kind === 'text' && obj.tcgAutoFit) editor.autoFitText(obj);
  if (kind === 'image' && style.kind === 'image') applyFilters(obj, style.filters);
  if (centre) obj.setPositionByOrigin(centre, 'center', 'center');
  obj.setCoords();
}

/** The style held for pasting, or null. */
export function copiedStyle() {
  return copied;
}

/**
 * Keep the style of the one selected layer. Returns it, or null with nothing
 * or several layers selected (a style is one layer's).
 */
export function copyStyle() {
  const objs = editor.selection();
  if (objs.length !== 1) return null;
  copied = readStyle(objs[0]);
  bus.emit(EVT.STYLE, copied);
  return copied;
}

/**
 * Give every selected layer the copied style. Returns how many layers took
 * it; 0 with nothing copied or selected, and `null` while a card switch, an
 * undo or a run is changing the canvas — a paste then would land on layers
 * about to be replaced.
 */
export function pasteStyle() {
  if (!copied) return 0;
  if (isSwitching() || history.locked) return null;
  const objs = editor.selection();
  if (!objs.length) return 0;
  for (const obj of objs) applyStyle(obj, copied);
  editor.canvas.requestRenderAll();
  editor.touch();
  editor.emitSelection();
  return objs.length;
}
