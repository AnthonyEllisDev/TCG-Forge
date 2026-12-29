/*
 * Showcase pictures — a few finished cards set out as one image.
 *
 * A rulebook shows a hand of cards; a set announcement shows a row of them on
 * a table. Both are made the same way people make them by hand in an image
 * editor: each card turned and placed, a soft shadow under it, and for the
 * row a faded reflection on the floor in front. Like the print and tabletop
 * sheets this is composition of finished images and nothing else — the cards
 * are drawn first by the usual render path, so every card here looks exactly
 * as it exports.
 *
 * `planShowcase()` is pure arithmetic in card pixels, so its geometry can be
 * checked without decoding a picture; `composeShowcase()` paints a plan.
 */

import { loadImage } from './printSheet.js';

export const SHOWCASE_STYLES = {
  fan: 'A hand of cards, fanned out',
  row: 'A row of cards on a reflecting floor',
};

// More than a dozen and a fan is a semicircle of slivers and a row is too
// long to read at any size a page or a post shows it.
export const MAX_SHOWCASE_CARDS = 12;
export const SHOWCASE_FILE_SUFFIX = '-showcase.png';

// The fan turns about a point below the cards, as a hand holds them. The
// step narrows as cards are added so the whole fan never opens past
// FAN_WIDEST degrees.
const FAN_RADIUS = 2.2;        // × card height
const FAN_STEP = 9;            // degrees between neighbours
const FAN_WIDEST = 66;         // degrees, first card to last
const ROW_GAP = 0.08;          // × card width
const REFLECTION_SHARE = 0.32; // × card height
const REFLECTION_ALPHA = 0.32;
const MARGIN_SHARE = 0.1;      // × card height, round the whole picture
const SHADOW_SHARE = 0.035;    // × card height, blur of the shadow

/* ---------------------------------------------------------------- plan -- */

/**
 * Where each card goes. Returns `{width, height, cards: [{x, y, angle}],
 * reflection}` with `x`/`y` the card's centre in the picture and `angle` in
 * radians; cards are listed in drawing order (the last on top). `scale`
 * sizes the cards against their own pixels.
 */
export function planShowcase({ count, cardWidth, cardHeight, style = 'fan', reflection = true, scale = 1 }) {
  const n = Math.max(0, Math.min(Math.floor(count) || 0, MAX_SHOWCASE_CARDS));
  if (!n) throw new Error('no cards to show');
  if (!(cardWidth > 0 && cardHeight > 0)) throw new Error('the cards have no size');
  if (!SHOWCASE_STYLES[style]) throw new Error(`unknown showcase style "${style}"`);
  const w = cardWidth * scale;
  const h = cardHeight * scale;
  const margin = h * MARGIN_SHARE;

  if (style === 'row') {
    const gap = w * ROW_GAP;
    const floor = reflection ? h * REFLECTION_SHARE : 0;
    const width = Math.round(n * w + (n - 1) * gap + margin * 2);
    const height = Math.round(h + floor + margin * 2);
    const cards = [];
    for (let i = 0; i < n; i += 1) {
      cards.push({ x: margin + w / 2 + i * (w + gap), y: margin + h / 2, angle: 0 });
    }
    return { style, width, height, cardWidth: w, cardHeight: h, cards, reflection: floor > 0, floor };
  }

  const step = n > 1 ? Math.min(FAN_STEP, FAN_WIDEST / (n - 1)) : 0;
  const radius = h * FAN_RADIUS;
  const turned = [];
  for (let i = 0; i < n; i += 1) {
    const angle = ((i - (n - 1) / 2) * step * Math.PI) / 180;
    // Centres on a circle round a pivot at the origin, the pivot below them.
    turned.push({ x: radius * Math.sin(angle), y: -radius * Math.cos(angle), angle });
  }
  // The picture is the box round every turned corner, plus the margin.
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const card of turned) {
    for (const [cx, cy] of cardCorners(card, w, h)) {
      left = Math.min(left, cx);
      right = Math.max(right, cx);
      top = Math.min(top, cy);
      bottom = Math.max(bottom, cy);
    }
  }
  const cards = turned.map((card) => ({
    x: card.x - left + margin,
    y: card.y - top + margin,
    angle: card.angle,
  }));
  return {
    style,
    width: Math.round(right - left + margin * 2),
    height: Math.round(bottom - top + margin * 2),
    cardWidth: w,
    cardHeight: h,
    cards,
    reflection: false,
    floor: 0,
  };
}

/** A placed card's four corners, turned with it. */
export function cardCorners({ x, y, angle }, w, h) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]
    .map(([dx, dy]) => [x + dx * cos - dy * sin, y + dx * sin + dy * cos]);
}

/**
 * A point given in a card's own pixels (from its centre, before it is
 * turned), in picture pixels. The checks sample cards through it.
 */
export function pointOnCard({ x, y, angle }, dx, dy) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [x + dx * cos - dy * sin, y + dx * sin + dy * cos];
}

/* ------------------------------------------------------------- compose -- */

/**
 * Paint a plan with `images` in its order. `background` is a CSS colour or
 * `null` for a transparent picture; `shadow` draws the soft shadow under
 * each card.
 */
export function composeShowcase(images, plan, { background = null, shadow = true } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = plan.width;
  canvas.height = plan.height;
  const ctx = canvas.getContext('2d');
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.imageSmoothingQuality = 'high';
  const w = plan.cardWidth;
  const h = plan.cardHeight;

  // The reflections lie on the floor, under every card's shadow.
  if (plan.reflection) {
    plan.cards.forEach((card, i) => {
      if (images[i]) ctx.drawImage(reflectionOf(images[i], w, plan.floor), card.x - w / 2, card.y + h / 2);
    });
  }
  plan.cards.forEach((card, i) => {
    const image = images[i];
    if (!image) return;
    ctx.save();
    ctx.translate(card.x, card.y);
    ctx.rotate(card.angle);
    if (shadow) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = h * SHADOW_SHARE;
      ctx.shadowOffsetY = h * SHADOW_SHARE * 0.4;
    }
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    ctx.restore();
  });
  return canvas;
}

/**
 * The card upside down and fading out, `height` tall: the strip of floor in
 * front of it. Drawn on its own canvas so the fade cuts only the reflection.
 */
function reflectionOf(image, w, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  const h = (w * image.height) / image.width;
  // Mirrored about the card's bottom edge, which sits on the reflection's
  // top; the canvas keeps only the strip nearest the floor line.
  ctx.save();
  ctx.translate(0, h);
  ctx.scale(1, -1);
  ctx.drawImage(image, 0, 0, w, h);
  ctx.restore();
  ctx.globalCompositeOperation = 'destination-in';
  const fade = ctx.createLinearGradient(0, 0, 0, canvas.height);
  fade.addColorStop(0, `rgba(0, 0, 0, ${REFLECTION_ALPHA})`);
  fade.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Decode `urls` (each card once, in order) and paint them. The card size is
 * the first image's, scaled by `scale`; at most `MAX_SHOWCASE_CARDS` are
 * shown, and `shown` says how many were.
 */
export async function buildShowcase(urls, { style = 'fan', reflection = true, scale = 1, background = null, onProgress = () => {} } = {}) {
  const list = urls.slice(0, MAX_SHOWCASE_CARDS);
  if (!list.length) throw new Error('no cards to show');
  const images = [];
  for (const url of list) {
    images.push(await loadImage(url));
    onProgress({ loaded: images.length, total: list.length });
  }
  const plan = planShowcase({
    count: images.length,
    cardWidth: images[0].width,
    cardHeight: images[0].height,
    style,
    reflection,
    scale,
  });
  return { canvas: composeShowcase(images, plan, { background }), plan, shown: images.length };
}
