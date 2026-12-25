/**
 * Words placed in their box.
 *
 * A text layer auto-fitted to a box has a designed height (`tcgFitHeight`),
 * but text has always sat at the top of it: a two-word rules text left the
 * bottom of a rules box empty, and a set editor's rules box keeps its words in
 * the middle. `tcgVAlign` on such a layer is `'middle'` or `'bottom'` (absent
 * is the top, as before). Only the word is saved; the room is worked out every
 * time the text is measured, so a card switch, a batch row, an auto-fit or a
 * new box height place the words they produced without knowing about this.
 *
 * The box is made as tall as its designed height and the words are drawn
 * lower inside it, so the selection, snapping and alignment see the box the
 * template was laid out with — and the layer's top stays where it was. Words
 * taller than the box (they do not fit even at the smallest size) are not
 * moved: they start at the top and run past the bottom, and are reported as
 * they always were. Arced text is left at the top; its box already makes room
 * for the bend.
 */

import { cleanArc } from './arc.js';

/** The places in the order Properties offers them; the first is the default. */
export const PLACES = ['top', 'middle', 'bottom'];

/** How much of the spare room goes above the words. */
const ABOVE = { middle: 0.5, bottom: 1 };

/** A saved or chosen place, or `undefined` for the top (nothing saved). */
export function cleanPlace(raw) {
  return Object.prototype.hasOwnProperty.call(ABOVE, raw) ? raw : undefined;
}

/**
 * The spare height in `obj`'s box below its words, if its words are placed
 * anywhere but the top: 0 for text without a box, arced text or words that
 * fill the box.
 */
export function spareRoom(obj) {
  if (!cleanPlace(obj?.tcgVAlign) || !obj.tcgAutoFit || !(obj.tcgFitHeight > 0)) return 0;
  if (cleanArc(obj.tcgArc)) return 0;
  return Math.max(0, obj.tcgFitHeight - obj.calcTextHeight());
}

/**
 * How far below the middle of its box the middle of `obj`'s words is drawn,
 * in the layer's own units, as last measured: 0 at the top of a box the words
 * fill, half the spare room for words at the bottom. Anything that keeps the
 * words where they are while the room comes or goes (an arc) moves the box by
 * the change in this.
 */
export function wordsDrop(obj) {
  const room = obj?._placeRoom || 0;
  return room ? room * ((ABOVE[obj.tcgVAlign] || 0) - 0.5) : 0;
}

/* ------------------------------------------------------------- drawing -- */

/*
 * Fabric draws a text's lines, its background, its decorations, the caret and
 * the selection from one offset, and finds the character under the pointer
 * from it too, so moving that offset down is all it takes to place the words
 * lower — and editing on the canvas still puts the caret where it is drawn.
 */
if (typeof fabric !== 'undefined' && fabric.Textbox) {
  const textbox = fabric.Textbox.prototype;
  const measure = textbox.initDimensions;
  textbox.initDimensions = function initDimensionsInBox(...args) {
    const result = measure.apply(this, args);
    if (!this.initialized) return result;
    const room = spareRoom(this);
    this._placeRoom = room;
    if (room) this.height += room;
    return result;
  };

  const topOffset = fabric.FabricText.prototype._getTopOffset;
  textbox._getTopOffset = function topOffsetInBox() {
    const top = topOffset.call(this);
    const room = this._placeRoom || 0;
    return room ? top + room * (ABOVE[this.tcgVAlign] || 0) : top;
  };
}
