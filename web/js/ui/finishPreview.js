/*
 * The print-finish masks of the card on screen, shown before anything is
 * exported — the quickest way to see that a title laid over a foil banner
 * really is cut out of it.
 */

import { el } from '../util/dom.js';
import { editor } from '../core/editor.js';
import { renderFinishMasks } from '../core/project.js';
import { isSwitching, settled } from '../core/cards.js';
import { isRendering } from '../core/batch.js';
import { finishLabel } from '../core/finish.js';
import { openModal, toast } from './dialogs.js';

/* Half the card's size is enough to judge a shape, and quick to draw. */
const PREVIEW_MULTIPLIER = 0.5;

export async function openFinishPreview() {
  if (isRendering()) {
    toast('Wait for the cards being drawn to finish.', 'warn');
    return;
  }
  if (isSwitching()) await settled();
  // Drawing a mask drops the selection, like every render; the layer being
  // worked on is picked again afterwards.
  const picked = editor.canvas.getActiveObjects();
  let masks;
  try {
    masks = await renderFinishMasks({ multiplier: PREVIEW_MULTIPLIER });
  } catch (err) {
    toast(`Could not draw the masks: ${err.message}`, 'err');
    return;
  } finally {
    if (picked.length) editor.select(picked);
  }

  const body = el('div', { class: 'stack' }, [
    el('p', {
      class: 'hint',
      text: masks.length
        ? 'Black is where the press lays the finish. Layers drawn over a finish layer are cut out of it; '
          + 'layers hidden on this card by their field are left out.'
        : 'No layer shown on this card carries a print finish, so it gets no mask.',
    }),
    el('div', { class: 'finish-previews', id: 'finishPreviews' }, masks.map(({ finish, dataURL }) => (
      el('figure', { class: 'finish-preview' }, [
        el('img', { src: dataURL, alt: `${finishLabel(finish)} mask of the card on screen`, dataset: { finish } }),
        el('figcaption', { text: finishLabel(finish) }),
      ])
    ))),
  ]);
  openModal({
    title: 'Print finish masks',
    body,
    buttons: [{ label: 'Close', primary: true, onClick: (close) => close() }],
  });
}
