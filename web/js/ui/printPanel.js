/*
 * Print sheet dialog — the UI over core/printSheet.js.
 *
 * Pick what to lay out, pick a page, look at the preview, write the sheets.
 * Everything it composes is already-rendered images, so nothing in here can
 * reach the card you are editing — except drawing every card of a project,
 * which borrows the canvas the way a batch run does.
 */

import { $, downloadURL, el, on, slugify } from '../util/dom.js';
import { api } from '../core/api.js';
import { state } from '../core/state.js';
import { editor } from '../core/editor.js';
import { cardList, cardQuantities, isSettled, matchingCards, renderCardsByIds, settled } from '../core/cards.js';
import { isRendering } from '../core/batch.js';
import {
  BACK_MODES,
  BACK_ORDERS,
  CUT_GUIDES,
  DECK_FILE,
  FLIP_EDGES,
  PAGE_SIZES,
  buildSheets,
  expandByQuantity,
  parseDeck,
  planSheet,
} from '../core/printSheet.js';
import { buildPDF, dataURLToBytes, pdfDataURL } from '../core/pdf.js';
import { openModal, toast } from './dialogs.js';

const JPEG_QUALITY = 0.94;

let busy = false;

export function initPrintPanel() {
  on(document, 'click', (e) => {
    if (e.target.closest('[data-action="print-sheet"]')) openPrintDialog();
  });
}

/* --------------------------------------------------------------- helpers -- */

/** Folders under workspace/exports, which is where a batch run leaves a set. */
export async function listExportFolders() {
  if (!api.online) return [];
  try {
    const data = await api.request('/api/list?path=exports');
    return (data.entries || []).filter((entry) => entry.dir);
  } catch {
    return [];
  }
}

/**
 * Read the deck list a batch run leaves beside its cards, if there is one.
 *
 * Its absence is the normal case and not an error: a folder of images with no
 * list is simply one of each.
 */
export async function loadDeck(path) {
  try {
    return parseDeck(await api.readJSON(`${path}/${DECK_FILE}`));
  } catch {
    return null;
  }
}

/**
 * The file name an image URL points at, as the folder and a deck list spell
 * it. A URL encodes each name, so `fire card.png` arrives as `fire%20card.png`
 * and would never match the list.
 */
export function imageFileName(url) {
  return decodeURIComponent(url.split('/').pop());
}

export async function listExportImages(path) {
  const data = await api.request(`/api/list?path=${encodeURIComponent(path)}`);
  return (data.entries || [])
    .filter((entry) => !entry.dir && /\.(png|jpe?g|webp)$/i.test(entry.name))
    .map((entry) => api.fileURL(entry.path));
}

function num(node, fallback) {
  const value = parseFloat(node.value);
  return Number.isFinite(value) ? value : fallback;
}

/* ---------------------------------------------------------------- dialog -- */

export function openPrintDialog() {
  /* The dialog's controls are named, so anything driving them — a test, a
     future preset — can ask for one by what it is. */
  const source = el('select', { id: 'printSource' });
  source.append(
    el('option', { value: 'card', text: 'The current card, repeated' }),
    el('option', { value: 'folder', text: 'A folder in workspace/exports' })
  );
  const cardCount = cardList().length;
  if (cardCount > 1) {
    source.append(el('option', { value: 'project', text: `Every card in this project (${cardCount})` }));
  }
  const copies = el('input', { type: 'number', id: 'printCopies', min: '1', max: '500', value: '9' });
  const folder = el('select', { id: 'printFolder' });
  folder.append(el('option', { value: '', text: 'exports/ …' }));

  const page = el('select', { id: 'printPage' });
  for (const [key, size] of Object.entries(PAGE_SIZES)) {
    page.append(el('option', { value: key, text: size.label }));
  }
  const orientation = el('select', { id: 'printOrientation' });
  orientation.append(
    el('option', { value: 'portrait', text: 'Portrait' }),
    el('option', { value: 'landscape', text: 'Landscape' })
  );
  const guides = el('select', { id: 'printGuides' });
  for (const [key, label] of Object.entries(CUT_GUIDES)) {
    guides.append(el('option', { value: key, text: label }));
  }
  const margin = el('input', { type: 'number', min: '0', max: '40', step: '0.5', value: '6' });
  const gap = el('input', { type: 'number', min: '0', max: '40', step: '0.5', value: '0' });
  const bleed = el('input', { type: 'number', id: 'printBleed', min: '0', max: '10', step: '0.5', value: '0' });
  // Bleed either comes with the images or is made from their edges. Cards
  // designed at their finished size — the usual case — have none of their own.
  const bleedFrom = el('select', { id: 'printBleedFrom' });
  bleedFrom.append(
    el('option', { value: 'mirror', text: 'Mirrored from the card edges' }),
    el('option', { value: 'images', text: 'Already in the images' })
  );
  const dpi = el('select');
  for (const value of [150, 300, 600]) {
    dpi.append(el('option', { value: String(value), text: `${value} dpi` }));
  }
  dpi.value = '300';

  /* --- backs --- */
  const backMode = el('select', { id: 'printBackMode' });
  for (const [key, label] of Object.entries(BACK_MODES)) {
    backMode.append(el('option', { value: key, text: label }));
  }
  const backFolder = el('select', { id: 'printBackFolder' });
  backFolder.append(el('option', { value: '', text: 'exports/ …' }));
  const flipEdge = el('select', { id: 'printFlipEdge' });
  for (const [key, label] of Object.entries(FLIP_EDGES)) {
    flipEdge.append(el('option', { value: key, text: label }));
  }
  const shiftX = el('input', { type: 'number', min: '-10', max: '10', step: '0.1', value: '0' });
  const shiftY = el('input', { type: 'number', min: '-10', max: '10', step: '0.1', value: '0' });
  const pageLabels = el('input', { type: 'checkbox', id: 'printPageLabels' });
  const backOrder = el('select', { id: 'printBackOrder' });
  for (const [key, label] of Object.entries(BACK_ORDERS)) {
    backOrder.append(el('option', { value: key, text: label }));
  }

  const format = el('select', { id: 'printFormat' });
  format.append(
    el('option', { value: 'pdf', text: 'PDF — one file, real page size' }),
    el('option', { value: 'png', text: 'PNG — one file per page' })
  );

  /* Ids so the readouts can be found by what they are rather than by where
     they happen to sit in the dialog. */
  const fit = el('div', { class: 'hint', id: 'printFit' });
  const status = el('div', { class: 'hint', id: 'printStatus', text: 'Choose a source and press Preview.' });
  const preview = el('div', { class: 'batch-preview' });

  const useQty = el('input', { type: 'checkbox', id: 'printUseQty', checked: true });
  // Part of the set, when the strip is filtered to it: the cards just fixed,
  // printed again without the rest. Never by default, as in the export
  // dialog — a filter left on must not quietly print half a set.
  const filterText = $('#cardFilter')?.value || '';
  const shownCount = matchingCards(filterText)?.length ?? 0;
  const onlyShown = el('input', { type: 'checkbox', id: 'printOnlyShown' });
  const onlyShownRow = el('label', { class: 'check' }, [
    onlyShown,
    shownCount === 1
      ? ' Only the card the strip filter shows'
      : ` Only the ${shownCount} cards the strip filter shows`,
  ]);
  const deckHint = el('p', { class: 'hint', id: 'printDeckHint' });

  const folderRow = el('label', { class: 'field' }, [el('span', { text: 'Folder' }), folder]);
  const copiesRow = el('label', { class: 'field' }, [el('span', { text: 'Copies' }), copies]);
  const qtyRow = el('label', { class: 'check' }, [useQty, ' Repeat each card by its deck quantity']);
  const backFolderRow = el('label', { class: 'field' }, [el('span', { text: 'Backs from' }), backFolder]);
  const flipRow = el('label', { class: 'field' }, [el('span', { text: 'Printer flips on' }), flipEdge]);
  const shiftRow = el('div', { class: 'field-row' }, [
    el('label', { class: 'field' }, [el('span', { text: 'Back shift X (mm)' }), shiftX]),
    el('label', { class: 'field' }, [el('span', { text: 'Back shift Y (mm)' }), shiftY]),
  ]);
  const backHint = el('p', { class: 'hint' });
  const backOrderRow = el('label', { class: 'field' }, [el('span', { text: 'Back pages' }), backOrder]);

  /* Paper controls that mean nothing on a page the size of the card. */
  const orientationRow = el('label', { class: 'field' }, [el('span', { text: 'Orientation' }), orientation]);
  const marginRow = el('label', { class: 'field' }, [el('span', { text: 'Margin (mm)' }), margin]);
  const gapRow = el('label', { class: 'field' }, [el('span', { text: 'Gap (mm)' }), gap]);
  const guidesRow = el('label', { class: 'field' }, [el('span', { text: 'Cut guides' }), guides]);
  const labelsRow = el('label', { class: 'check' }, [pageLabels, ' Number the sheets in the bottom margin']);
  const cardPageHint = el('p', {
    class: 'hint',
    id: 'printCardPageHint',
    text: 'Each page is one card and its bleed, with no marks — the PDF a print-on-demand service asks for. Set Bleed to what the shop wants (often 3 mm, or ⅛ in = 3.2 mm) and Resolution to 300 dpi.',
  });
  const paperHint = el('p', {
    class: 'hint',
    text: 'Cards are placed at the size their dpi says they are, so print at 100% — never "fit to page". Bleed is either mirrored out from each card\'s own edges or taken from images that already carry it; either way the guides mark the trim line inside it.',
  });
  const gutterfoldOption = [...backMode.options].find((o) => o.value === 'gutterfold');
  const perCard = () => !!PAGE_SIZES[page.value]?.perCard;

  /* The deck list belongs to the folder, so it is looked up when the folder
     changes rather than when the sheets are built — otherwise the first the
     user hears of forty cards is forty cards. */
  let deck = null;
  let deckFolder = '';
  let deckToken = 0;
  async function syncDeck() {
    const isFolder = source.value === 'folder';
    const isProject = source.value === 'project';
    onlyShownRow.hidden = !isProject || !shownCount || shownCount >= cardCount;
    qtyRow.hidden = !isFolder && !isProject;
    deckHint.hidden = !isFolder && !isProject;
    if (isProject) {
      // A project's counts are on its cards, not in a file.
      deckToken += 1;
      const all = cardQuantities();
      const shown = !onlyShownRow.hidden && onlyShown.checked ? matchingCards(filterText) : null;
      const counts = shown ? shown.map((index) => all[index]) : all;
      const total = counts.reduce((n, qty) => n + qty, 0);
      const anyCounts = total !== counts.length;
      useQty.disabled = !anyCounts;
      deckHint.textContent = anyCounts
        ? `${shown ? 'The cards shown' : "This project's cards"} ask for ${total} copies of ${counts.length} design${counts.length === 1 ? '' : 's'}. ` +
          'Untick to print one of each instead.'
        : `Every card ${shown ? 'shown' : 'in this project'} is one copy. Set Copies in the card strip to print more of some.`;
      return;
    }
    // The listing populating the folder select and the user changing it can
    // both land here, so a slower lookup must not overwrite a newer one.
    const token = (deckToken += 1);
    const path = isFolder ? folder.value : '';
    const found = path ? await loadDeck(path) : null;
    if (token !== deckToken) return;
    deck = found;
    deckFolder = path;
    useQty.disabled = !deck;
    if (!isFolder) return;
    deckHint.textContent = deck
      ? `${DECK_FILE} in this folder asks for ${deck.reduce((n, c) => n + c.qty, 0)} cards ` +
        `from ${deck.length} designs. Untick to print one of each instead.`
      : `No ${DECK_FILE} here — one of each. Map a quantity column in the batch dialog ` +
        'to have a run write one.';
  }

  const syncSource = () => {
    const isFolder = source.value === 'folder';
    folderRow.hidden = !isFolder;
    copiesRow.hidden = source.value !== 'card';
  };
  on(source, 'change', () => {
    syncSource();
    syncDeck();
    describe();
  });
  on(onlyShown, 'change', syncDeck);
  on(folder, 'change', () => {
    syncDeck();
    describe();
  });
  syncSource();
  syncDeck();

  let lastBackMode = backMode.value;
  const syncBacks = () => {
    const cardPages = perCard();
    // A card page cannot be folded; fall back to backs on their own pages.
    gutterfoldOption.disabled = cardPages;
    if (cardPages && backMode.value === 'gutterfold') backMode.value = 'duplex';
    const mode = backMode.value;
    const duplex = mode === 'duplex';
    backFolderRow.hidden = mode === 'off';
    flipRow.hidden = !duplex || cardPages;
    shiftRow.hidden = !duplex || cardPages;
    backOrderRow.hidden = !duplex || !cardPages;
    backHint.hidden = mode === 'off';
    backHint.textContent = cardPages
      ? 'Backs go on their own card pages, in the order the shop asks for. Most want every face first and a back the whole deck shares as one last page; check its guide.'
      : duplex
        ? 'Print the pages in order, both sides. If the backs land on the wrong cards the printer flips on the other edge; if they are a millimetre or two out, nudge them with the shift boxes.'
        : 'Fronts print below the fold and backs above it, upside down. Fold on the dashed line, glue the halves together, then cut — backs line up every time, at half the cards per sheet.';
    // One sheet of paper now carries two pages of output, so say which is
    // which — once, on the way in. Going from duplex to gutterfold is not a
    // reason to overrule someone who has just unticked it.
    if (mode !== 'off' && lastBackMode === 'off') pageLabels.checked = true;
    lastBackMode = mode;
  };
  on(backMode, 'change', () => {
    syncBacks();
    describe();
  });
  const syncPage = () => {
    const cardPages = perCard();
    for (const row of [orientationRow, marginRow, gapRow, guidesRow, labelsRow, paperHint]) row.hidden = cardPages;
    cardPageHint.hidden = !cardPages;
    syncBacks();
    // After the back mode may have moved off gutterfold, not before.
    describe();
  };
  on(page, 'change', syncPage);
  syncPage();

  /* Every geometry control changes how many cards fit, so say so immediately
     rather than making the user press Preview to find out. */
  function currentPlan() {
    return planSheet({
      cardWidth: state.card.width,
      cardHeight: state.card.height,
      cardDpi: state.card.dpi || 300,
      page: page.value,
      landscape: orientation.value === 'landscape',
      dpi: Number(dpi.value),
      marginMm: num(margin, 6),
      gapMm: num(gap, 0),
      bleedMm: num(bleed, 0),
      backMode: backMode.value,
      flipEdge: flipEdge.value,
      shiftXMm: num(shiftX, 0),
      shiftYMm: num(shiftY, 0),
      backOrder: backOrder.value,
    });
  }

  function describe() {
    try {
      const plan = currentPlan();
      const [w, h] = plan.trimInches;
      const sides = { off: '', duplex: ' · double-sided', gutterfold: ' · gutterfold' };
      fit.className = 'hint';
      if (plan.perCard) {
        const pageIn = plan.pagePoints.map((p) => (p / 72).toFixed(3));
        fit.textContent =
          `One card per page · page ${pageIn[0]} × ${pageIn[1]} in` +
          ` (card ${w.toFixed(3)} × ${h.toFixed(3)} in + bleed)` +
          ` · ${plan.pageWidth} × ${plan.pageHeight} px` +
          sides[plan.backMode];
        return;
      }
      fit.textContent =
        `${plan.cols} × ${plan.rows} = ${plan.perPage} cards per ${plan.label}` +
        ` · each ${w.toFixed(2)} × ${h.toFixed(2)} in` +
        ` · sheet ${plan.pageWidth} × ${plan.pageHeight} px` +
        sides[plan.backMode];
    } catch (err) {
      fit.className = 'hint warn';
      fit.textContent = err.message;
    }
  }
  for (const node of [page, orientation, margin, gap, bleed, dpi, flipEdge, shiftX, shiftY, backOrder]) {
    on(node, 'change', describe);
    on(node, 'input', describe);
  }
  describe();

  const body = el('div', { class: 'stack' }, [
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '1 · What to print' }),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Source' }), source]),
        copiesRow,
        folderRow,
      ]),
      onlyShownRow,
      qtyRow,
      deckHint,
    ]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '2 · Page' }),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Paper' }), page]),
        orientationRow,
      ]),
      el('div', { class: 'field-row' }, [
        marginRow,
        gapRow,
        el('label', { class: 'field' }, [el('span', { text: 'Bleed (mm)' }), bleed]),
        el('label', { class: 'field' }, [el('span', { text: 'Bleed comes from' }), bleedFrom]),
      ]),
      el('div', { class: 'field-row' }, [
        guidesRow,
        el('label', { class: 'field' }, [el('span', { text: 'Resolution' }), dpi]),
      ]),
      fit,
      cardPageHint,
      paperHint,
    ]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '3 · Card backs' }),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Both sides' }), backMode]),
        backFolderRow,
      ]),
      el('div', { class: 'field-row' }, [flipRow, backOrderRow]),
      shiftRow,
      backHint,
      el('p', {
        class: 'hint',
        text: 'A folder holding one image gives every card the same back; a folder holding one image per card gives each its own, paired in the order the files are listed.',
      }),
    ]),
    el('div', { class: 'subgroup' }, [
      el('h3', { text: '4 · Output' }),
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Format' }), format]),
      ]),
      labelsRow,
      el('p', {
        class: 'hint',
        text: api.online
          ? 'Sheets are written into workspace/exports.'
          : 'Without the local server each sheet downloads separately.',
      }),
      status,
      preview,
    ]),
  ]);

  openModal({
    title: 'Print sheet',
    wide: true,
    body,
    // Drawing every card of a project borrows the canvas; the dialog stays
    // until that part is done. Laying out images afterwards touches nothing.
    canClose: () => !isRendering() || 'Still drawing the cards — close the dialog once they are done.',
    buttons: [
      { label: 'Close', onClick: (close) => close() },
      { label: 'Preview', onClick: () => run({ previewOnly: true }) },
      { label: 'Make sheets', primary: true, onClick: () => run({ previewOnly: false }) },
    ],
  });

  listExportFolders().then((folders) => {
    for (const entry of folders) {
      folder.append(el('option', { value: entry.path, text: entry.name }));
      backFolder.append(el('option', { value: entry.path, text: entry.name }));
    }
    if (folders.length) folder.value = folders[0].path;
    syncDeck();
  });

  /* ------------------------------------------------------------------ run */

  /**
   * The designs to print, and how many of each.
   *
   * `quantities` is null when every card is one of itself, which keeps the
   * ordinary path exactly as it was.
   */
  async function sourceDesigns(plan) {
    if (source.value === 'folder') {
      if (!folder.value) throw new Error('pick a folder of rendered cards first');
      const urls = await listExportImages(folder.value);
      if (!urls.length) throw new Error(`no images in ${folder.value}`);
      // The list shown is the one looked up for this folder; one still on its
      // way belongs to the folder before, so ask again rather than use it.
      const list = !useQty.checked ? null
        : deckFolder === folder.value ? deck
        : await loadDeck(folder.value);
      if (!list) return { urls, quantities: null };

      // The list names files; the folder holds them. Match on the name alone
      // and print what is actually there, so a card deleted from the folder is
      // simply missing rather than fatal.
      const byName = new Map(urls.map((url) => [imageFileName(url), url]));
      const present = list.filter((card) => byName.has(card.file));
      if (!present.length) {
        throw new Error(`${DECK_FILE} in ${folder.value} names none of the images that are there`);
      }
      // The list is in the order the run wrote the cards, the folder in file
      // name order; a folder of per-card backs is in file name order too, so
      // `picked` says which image of the folder each design is.
      const place = new Map(urls.map((url, index) => [url, index]));
      return {
        urls: present.map((card) => byName.get(card.file)),
        quantities: present.map((card) => card.qty),
        picked: present.map((card) => place.get(byName.get(card.file))),
        listed: urls.length,
      };
    }
    const multiplier = Number(dpi.value) / (state.card.dpi || 300);
    // Mirrored bleed is made around the trim, so the corners are drawn square
    // for it to continue; buildSheets() adds the edges.
    const squareCorners = mirrorEdges();
    if (source.value === 'project') {
      // Drawn straight onto the sheet, once per card, without writing a folder
      // first; the cards' copies repeat the drawn images like a deck list's.
      // Read again as the button is pressed, and kept by id.
      const shown = !onlyShownRow.hidden && onlyShown.checked ? matchingCards(filterText) : null;
      const cards = cardList();
      let drawn = 0;
      const { urls, picked, quantities, total } = await renderCardsByIds({
        onlyIds: shown ? shown.map((index) => cards[index].id) : null,
        multiplier,
        squareCorners,
        onProgress: ({ status: step, total: wanted }) => {
          if (step !== 'working') return;
          drawn += 1;
          status.textContent = `Drawing cards… ${drawn} / ${wanted}`;
        },
      });
      const anyCounts = quantities.some((qty) => qty !== 1);
      return {
        urls,
        quantities: anyCounts && useQty.checked ? quantities : null,
        // A folder of one back per card pairs by the card's place in the
        // whole set, which part of it no longer is (see run()).
        picked: shown ? picked : undefined,
        listed: total,
        part: shown ? { drawn: urls.length, total } : null,
      };
    }
    // One render of the current card, reused for every copy: the browser
    // caches the decode, and a data URL costs nothing to repeat. Mid-switch
    // the canvas still shows the card being left, so wait for it.
    while (!isSettled()) await settled();
    const url = editor.toDataURL({ multiplier, format: 'png', squareCorners });
    const count = Math.max(1, Math.min(500, Math.round(num(copies, plan.perPage))));
    return { urls: Array.from({ length: count }, () => url), quantities: null };
  }

  const mirrorEdges = () => num(bleed, 0) > 0 && bleedFrom.value === 'mirror';

  async function backURLs() {
    if (backMode.value === 'off') return [];
    if (!backFolder.value) throw new Error('pick the folder holding your card backs');
    const urls = await listExportImages(backFolder.value);
    if (!urls.length) throw new Error(`no images in ${backFolder.value}`);
    return urls;
  }

  async function run({ previewOnly }) {
    if (busy) return;
    busy = true;
    try {
      const plan = currentPlan();
      status.className = 'hint';
      status.textContent = 'Loading cards…';
      const stem = slugify(
        source.value === 'folder' ? folder.value.split('/').pop() : state.project.name,
        'print-sheet'
      );
      const designs = await sourceDesigns(plan);
      const backs = await backURLs();

      // Backs pair against designs and are then repeated with them, so "one
      // back per card" keeps meaning one per design rather than one per copy.
      // A single back is the shared back even when there is a single design:
      // repeating it would turn a card page's "shared back once" into a back
      // page per copy, and every other layout repeats one back anyway.
      const urls = designs.quantities
        ? expandByQuantity(designs.urls, designs.quantities)
        : designs.urls;
      // One back per image in the folder pairs by file name order, which a
      // deck list reorders (and may leave images out of): take each design's
      // own back before repeating it.
      const designBacks =
        designs.picked && backs.length > 1 && backs.length === designs.listed
          ? designs.picked.map((index) => backs[index])
          : backs;
      const pairedBacks =
        designs.quantities && designBacks.length > 1 && designBacks.length === designs.urls.length
          ? expandByQuantity(designBacks, designs.quantities)
          : designBacks;

      const pages = await buildSheets(urls, plan, {
        backs: pairedBacks,
        guides: guides.value,
        pageLabel: pageLabels.checked ? stem : '',
        mirror: mirrorEdges(),
        onProgress: ({ loaded, total }) => {
          status.textContent = `Loading cards… ${loaded} / ${total}`;
        },
      });

      preview.innerHTML = '';
      preview.append(
        el('img', {
          src: pages[0].canvas.toDataURL('image/jpeg', 0.7),
          alt: `Page 1 of ${pages.length}`,
        })
      );

      const summary =
        `${pages.length} page${pages.length === 1 ? '' : 's'} · ${urls.length} cards` +
        (designs.quantities ? ` from ${designs.urls.length} designs` : '') +
        (designs.part ? ` · ${designs.part.drawn} of the ${designs.part.total} in the set` : '') +
        (plan.backMode !== 'duplex' ? ''
          : plan.perCard && plan.backOrder === 'after' ? ' · faces first, then backs'
            : ' · fronts and backs interleaved');

      if (previewOnly) {
        status.textContent = `${summary} · showing page 1`;
        return;
      }

      status.textContent = 'Writing sheets…';
      const written =
        format.value === 'pdf'
          ? await writePDF(pages, plan, stem)
          : await writePNGs(pages, stem, plan);

      status.textContent = `${summary} → ${written}`;
      toast(`Print sheet ready: ${written}`, 'ok', 5000);
    } catch (err) {
      status.className = 'hint warn';
      status.textContent = `Print sheet failed: ${err.message}`;
    } finally {
      busy = false;
    }
  }
}

/* ---------------------------------------------------------------- output -- */

async function writePDF(pages, plan, stem) {
  const [widthPt, heightPt] = plan.pagePoints;
  const pdf = buildPDF(
    pages.map(({ canvas }) => ({
      jpeg: dataURLToBytes(canvas.toDataURL('image/jpeg', JPEG_QUALITY)),
      pixelWidth: canvas.width,
      pixelHeight: canvas.height,
      widthPt,
      heightPt,
    })),
    { title: `${stem} ${plan.perCard ? 'cards' : 'print sheet'}` }
  );

  const dataURL = pdfDataURL(pdf);
  // Its own name, so a shop's file and a home printer's sheets can sit side
  // by side in exports/print.
  const filename = `${stem}-${plan.perCard ? 'cards' : 'sheets'}.pdf`;
  if (api.online) {
    const res = await api.exportImage({ filename, dataURL, folder: 'print' });
    return res.path;
  }
  downloadURL(dataURL, filename);
  return filename;
}

async function writePNGs(pages, stem, plan) {
  const written = [];
  let sheet = 0;
  for (let i = 0; i < pages.length; i += 1) {
    // A front and its back belong to the same sheet of paper, so they share a
    // number and differ by their side — the order to feed the printer in.
    // Card pages are numbered in the order the shop reads them.
    if (pages[i].side !== 'back') sheet += 1;
    const side = pages[i].side === 'front' ? '' : `-${pages[i].side}`;
    const dataURL = pages[i].canvas.toDataURL('image/png');
    const filename = plan.perCard
      ? `${stem}-page-${String(i + 1).padStart(3, '0')}.png`
      : `${stem}-sheet-${String(sheet).padStart(2, '0')}${side}.png`;
    if (api.online) {
      const res = await api.exportImage({ filename, dataURL, folder: 'print' });
      written.push(res.path);
    } else {
      downloadURL(dataURL, filename);
      written.push(filename);
    }
  }
  return written.length === 1 ? written[0] : `${written.length} files in exports/print`;
}
