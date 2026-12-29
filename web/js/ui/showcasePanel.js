/*
 * Showcase dialog — the UI over core/showcase.js.
 *
 * A picture of some of the project's cards, fanned as a hand or stood in a
 * row, for a rulebook page or a set announcement. The cards are drawn the way
 * an export draws them (borrowing the canvas like a batch run), then laid out
 * as finished images.
 */

import { $, downloadURL, el, on, slugify } from '../util/dom.js';
import { api } from '../core/api.js';
import { state } from '../core/state.js';
import { cardList, matchingCards, renderCardsByIds } from '../core/cards.js';
import { isRendering } from '../core/batch.js';
import {
  MAX_SHOWCASE_CARDS,
  SHOWCASE_FILE_SUFFIX,
  SHOWCASE_STYLES,
  buildShowcase,
} from '../core/showcase.js';
import { openModal, toast } from './dialogs.js';

const SIZES = { '0.5': 'Half the card size', '1': 'The card size' };

export function initShowcasePanel() {
  on(document, 'click', (e) => {
    if (e.target.closest('[data-action="showcase"]')) openShowcaseDialog();
  });
}

export function openShowcaseDialog() {
  const cardCount = cardList().length;
  const style = el('select', { id: 'showcaseStyle' });
  for (const [value, label] of Object.entries(SHOWCASE_STYLES)) {
    style.append(el('option', { value, text: label }));
  }
  style.value = SHOWCASE_STYLES[state.settings.lastShowcaseStyle] ? state.settings.lastShowcaseStyle : 'fan';
  const size = el('select', { id: 'showcaseSize' });
  for (const [value, label] of Object.entries(SIZES)) size.append(el('option', { value, text: label }));
  size.value = '0.5';
  const reflection = el('input', { type: 'checkbox', id: 'showcaseReflection', checked: true });
  const reflectionRow = el('label', { class: 'check' }, [reflection, ' Reflection on the floor in front']);
  const transparent = el('input', { type: 'checkbox', id: 'showcaseTransparent', checked: true });
  const colour = el('input', { type: 'color', id: 'showcaseColour', value: '#20232a', disabled: true });
  on(transparent, 'change', () => { colour.disabled = transparent.checked; });

  // The cards the strip filter shows, when it shows some: the usual way to
  // pick "these five" for a picture. Ticked when offered — unlike an export,
  // a picture of part of the set is the normal case, and nothing is lost.
  const filterText = $('#cardFilter')?.value || '';
  const shownCount = matchingCards(filterText)?.length ?? 0;
  const onlyShown = el('input', { type: 'checkbox', id: 'showcaseOnlyShown', checked: true });
  const onlyShownRow = el('label', { class: 'check' }, [
    onlyShown,
    shownCount === 1
      ? ' Only the card the strip filter shows'
      : ` Only the ${shownCount} cards the strip filter shows`,
  ]);
  onlyShownRow.hidden = !shownCount || shownCount >= cardCount;

  const fit = el('p', { class: 'hint', id: 'showcaseFit' });
  const status = el('div', { class: 'hint', id: 'showcaseStatus', text: 'Choose a style and press Preview.' });
  const preview = el('div', { class: 'batch-preview' });

  // One drawing at a time, kept by this dialog: a flag shared between dialogs
  // outlived a closed one and left the next doing nothing.
  let busy = false;
  // Save pressed while a preview draws: the user asked for a file, so it is
  // made once the preview is done rather than dropped.
  let saveAfter = false;

  /** The ids to draw, in set order, at most the picture's limit. */
  function chosenIds() {
    const cards = cardList();
    const indices = !onlyShownRow.hidden && onlyShown.checked
      ? matchingCards(filterText) || []
      : cards.map((_, index) => index);
    return { ids: indices.slice(0, MAX_SHOWCASE_CARDS).map((index) => cards[index].id), offered: indices.length };
  }

  function describe() {
    reflectionRow.hidden = style.value !== 'row';
    const { offered } = chosenIds();
    fit.className = offered > MAX_SHOWCASE_CARDS ? 'hint warn' : 'hint';
    fit.textContent = offered > MAX_SHOWCASE_CARDS
      ? `The first ${MAX_SHOWCASE_CARDS} of ${offered} cards — filter the strip to choose which.`
      : offered === 1 ? 'One card.' : `${offered} cards, each once, in set order.`;
  }
  for (const node of [style, onlyShown]) on(node, 'change', describe);
  describe();

  const body = el('div', { class: 'stack' }, [
    el('div', { class: 'field-row' }, [
      el('label', { class: 'field' }, [el('span', { text: 'Style' }), style]),
      el('label', { class: 'field' }, [el('span', { text: 'Cards drawn at' }), size]),
    ]),
    onlyShownRow,
    fit,
    reflectionRow,
    el('div', { class: 'field-row' }, [
      el('label', { class: 'check' }, [transparent, ' Transparent background']),
      el('label', { class: 'field' }, [el('span', { text: 'Background' }), colour]),
    ]),
    el('p', {
      class: 'hint',
      text: api.online
        ? `A PNG is written into workspace/exports as <project>${SHOWCASE_FILE_SUFFIX}; an earlier one is kept.`
        : 'Without the local server the picture downloads.',
    }),
    status,
    preview,
  ]);

  openModal({
    title: 'Showcase picture',
    wide: true,
    body,
    // Not while the picture is being written either: its result, or its
    // failure, is told in this dialog.
    canClose: () => (!isRendering() && !busy) || 'Still making the picture — close the dialog once it is done.',
    buttons: [
      { label: 'Close', onClick: (close) => close() },
      { label: 'Preview', onClick: () => run({ save: false }) },
      { label: 'Save picture', primary: true, onClick: () => run({ save: true }) },
    ],
  });

  async function run({ save }) {
    if (busy) {
      if (save) {
        saveAfter = true;
        status.textContent = `${status.textContent.replace(/ — then saved$/, '')} — then saved`;
      }
      return;
    }
    busy = true;
    saveAfter = false;
    try {
      status.className = 'hint';
      status.textContent = 'Drawing cards…';
      state.set('lastShowcaseStyle', style.value);
      const { ids, offered } = chosenIds();
      if (!ids.length) throw new Error('there are no cards to show');
      let drawn = 0;
      // Each card once, at its export size; the picture scales them.
      const { urls } = await renderCardsByIds({
        onlyIds: ids,
        multiplier: 1,
        onProgress: ({ status: step, total }) => {
          if (step !== 'working') return;
          drawn += 1;
          status.textContent = `Drawing cards… ${drawn} / ${total}${saveAfter ? ' — then saved' : ''}`;
        },
      });
      const built = await buildShowcase(urls, {
        style: style.value,
        reflection: reflection.checked,
        scale: Number(size.value),
        background: transparent.checked ? null : colour.value,
      });
      const dataURL = built.canvas.toDataURL('image/png');
      preview.innerHTML = '';
      preview.append(el('img', { src: dataURL, alt: `Showcase of ${built.shown} cards` }));
      const more = offered > built.shown ? ` (the first ${built.shown} of ${offered})` : '';
      const summary = `${built.shown} ${built.shown === 1 ? 'card' : 'cards'}${more} · ${built.plan.width} × ${built.plan.height} px`;
      if (!save && !saveAfter) {
        status.textContent = summary;
        return;
      }
      saveAfter = false;
      const filename = `${slugify(state.project.name, 'cards')}${SHOWCASE_FILE_SUFFIX}`;
      let where = 'your downloads';
      if (api.online) {
        where = (await api.exportImage({ filename, dataURL })).path;
      } else {
        downloadURL(dataURL, filename);
      }
      status.textContent = `${summary} → ${where}`;
      toast(`Showcase picture saved to ${where}`, 'ok', 5000);
    } catch (err) {
      saveAfter = false;
      status.className = 'hint warn';
      status.textContent = `Showcase failed: ${err.message}`;
    } finally {
      busy = false;
    }
  }
}
