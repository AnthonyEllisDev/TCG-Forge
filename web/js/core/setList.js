/**
 * A set list: one page showing every card of a project as it was just
 * exported, with its words beneath it as text. It is how a set is shared
 * with people who will read it, search it and talk about it rather than
 * edit it — playtesters, a group chat, a forum thread.
 *
 * The page is written beside the card images and names them by file, so the
 * folder is the whole thing: open `index.html` from disk, zip the folder, or
 * put it on any static host. The page has no script and loads nothing but
 * the images next to it.
 */

import { plainText } from './markup.js';

export const SET_LIST_FILE = 'index.html';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHTML(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
}

/**
 * A field's words as HTML: `<b>` and `<i>` keep their meaning, as they do on
 * the card (core/markup.js — case-insensitive, open until closed, a stray
 * closer ignored), and everything else is text. Every run is wrapped on its
 * own, so the HTML is balanced whatever the tags were: an unclosed `<b>` in
 * one field must not run on into the next card.
 */
export function markupHTML(text) {
  let bold = 0;
  let italic = 0;
  let html = '';
  for (const part of String(text ?? '').split(/(<\/?[bi]>)/i)) {
    const tag = /^<(\/?)([bi])>$/i.exec(part);
    if (tag) {
      const step = tag[1] ? -1 : 1;
      if (tag[2].toLowerCase() === 'b') bold = Math.max(0, bold + step);
      else italic = Math.max(0, italic + step);
      continue;
    }
    if (!part) continue;
    let run = escapeHTML(part).replace(/\r\n?|\n/g, '<br>');
    if (italic) run = `<i>${run}</i>`;
    if (bold) run = `<b>${run}</b>`;
    html += run;
  }
  return html;
}

/* A file name as the last part of a relative URL. */
const fileHref = (file) => encodeURIComponent(file);

/**
 * The page. `cards` is the set in strip order:
 * `{number, file, heading, qty, fields: [{label, text}]}`, where `file` is
 * the image's name in the same folder and `fields` the words worth listing
 * (empty ones already left out).
 */
export function setListHTML({ title, made = '', cards = [] }) {
  const copies = cards.reduce((sum, card) => sum + (card.qty || 1), 0);
  const count = `${cards.length} ${cards.length === 1 ? 'card' : 'cards'}`;
  const summary = copies === cards.length ? count : `${count} · ${copies} in the deck`;
  const articles = cards.map((card) => {
    const fields = card.fields.map(({ label, text }) =>
      `<dt>${escapeHTML(label)}</dt><dd>${markupHTML(text)}</dd>`).join('');
    const qty = card.qty > 1 ? ` <span class="qty">×${card.qty}</span>` : '';
    return [
      `<article class="card" id="card-${card.number}">`,
      `<a href="${fileHref(card.file)}"><img src="${fileHref(card.file)}" alt="${escapeHTML(plainText(card.heading))}" loading="lazy"></a>`,
      `<h2><span class="num">#${card.number}</span> ${markupHTML(card.heading)}${qty}</h2>`,
      fields ? `<dl>${fields}</dl>` : '',
      '</article>',
    ].join('\n');
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(title)}</title>
<style>
  :root { color-scheme: light dark; --ink: #1d1b22; --muted: #6b6775; --line: #dedbe5; --paper: #faf9fc; }
  @media (prefers-color-scheme: dark) { :root { --ink: #ece9f2; --muted: #a29eac; --line: #34313c; --paper: #17151b; } }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 24px 48px; font: 15px/1.5 system-ui, sans-serif; color: var(--ink); background: var(--paper); }
  header { max-width: 1200px; margin: 0 auto 24px; }
  h1 { margin: 0 0 4px; font-size: 28px; }
  header p { margin: 0; color: var(--muted); }
  main { max-width: 1200px; margin: 0 auto; display: grid; gap: 28px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
  .card { break-inside: avoid; }
  .card img { display: block; width: 100%; height: auto; border-radius: 10px; box-shadow: 0 2px 10px rgb(0 0 0 / 0.18); }
  h2 { margin: 12px 0 6px; font-size: 17px; line-height: 1.3; }
  .num, .qty { color: var(--muted); font-weight: 500; }
  dl { margin: 0; font-size: 14px; }
  dt { margin-top: 6px; color: var(--muted); font-size: 12px; }
  dd { margin: 0; overflow-wrap: anywhere; }
  @media print { body { background: none; padding: 0; } .card img { box-shadow: none; } }
</style>
</head>
<body>
<header>
<h1>${escapeHTML(title)}</h1>
<p>${escapeHTML(summary)}${made ? ` · ${escapeHTML(made)}` : ''}</p>
</header>
<main>
${articles.join('\n')}
</main>
</body>
</html>
`;
}
