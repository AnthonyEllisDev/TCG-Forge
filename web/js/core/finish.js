/*
 * Print finishes: foil and spot gloss.
 *
 * A press that foils or varnishes part of a card needs to be told where, and
 * every shop asks for it the same way: a second file the size of the artwork,
 * white everywhere except solid black where the finish goes. A layer marked
 * with a finish (`tcgFinish`) is drawn into that file as it is seen on the
 * card — whatever covers it on the card covers it in the mask too — so the
 * mask always lines up with the picture it belongs to.
 *
 * Like bleed.js this is 2D canvas work on an already-rendered picture; the
 * editor draws the finish layers (editor.finishLayersURL) and
 * project.renderFinishMasks() pairs the two.
 */

/** The finishes a layer can carry, in the order they are offered and written. */
export const FINISHES = ['foil', 'gloss'];

const LABELS = { foil: 'Foil', gloss: 'Spot gloss' };

/** A finish's name for people, or '' for none. */
export function finishLabel(finish) {
  return LABELS[finish] || '';
}

/** A stored finish, or undefined when the value is not one (so it is not saved). */
export function cleanFinish(value) {
  return FINISHES.includes(value) ? value : undefined;
}

/* Anti-aliased edges are half-covered pixels. A mask is either finished or
   not, so they are decided at half coverage, which keeps a shape's outline
   where the eye puts it. */
const COVERED = 128;

/**
 * A canvas the size of `source` (an image or canvas whose transparent pixels
 * are bare card), white where nothing is drawn and black where anything is.
 */
export function toMask(source) {
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  if (!(w > 0) || !(h > 0)) throw new Error('the finish picture has no size');
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0);
  const image = ctx.getImageData(0, 0, w, h);
  const px = image.data;
  for (let i = 0; i < px.length; i += 4) {
    const value = px[i + 3] >= COVERED ? 0 : 255;
    px[i] = value;
    px[i + 1] = value;
    px[i + 2] = value;
    px[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/** The file name of a card's mask: `001-bolt.png` → `001-bolt-foil.png`. */
export function maskFileName(cardFile, finish) {
  const stem = String(cardFile).replace(/\.[^./]+$/, '');
  return `${stem}-${finish}.png`;
}

/**
 * The folder a run's masks go to. A folder of cards stays a folder of cards —
 * the print and tabletop dialogs take every picture in one — so the masks go
 * beside it in their own; loose exports keep them beside the card.
 */
export function maskFolder(folder) {
  return folder ? `${folder}-masks` : '';
}
