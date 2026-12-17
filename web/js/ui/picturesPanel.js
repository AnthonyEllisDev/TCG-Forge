/*
 * Cards and pictures, many at a time.
 *
 * A set often starts as a folder of artwork: each picture becomes a card on
 * this project's layout, with the picture in its art slot and, if wanted, a
 * name made from the file's. Nothing is drawn: a picture becomes the same
 * values a spreadsheet row does (cards.addRows), so the cards are ordinary
 * ones, framed, edited and exported like any other.
 *
 * As often the words come first and the artwork later. Then the same list of
 * pictures is matched to the cards already here, by name, and each goes on
 * the card it is named after (cards.placePictures).
 */

import { el, on } from '../util/dom.js';
import { api } from '../core/api.js';
import { state } from '../core/state.js';
import { assets } from '../core/assets.js';
import {
  addPictureCards, artUses, cardList, matchPictures, placePictures, slotKinds,
} from '../core/cards.js';
import { namesFromFiles } from '../core/fileNames.js';
import { openModal, toast } from './dialogs.js';

const ALL = '*';

/** What a card keeps for a library picture: its path, or the picture itself offline. */
const sourceOf = (item) => item.path || item.url;

/** The folder a picture sits in under assets/art, `''` for none. */
const folderOf = (item) => item.group || '';

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** "card 3", "cards 3, 8", from 0-based places. */
function cardsText(places) {
  const shown = places.slice(0, 4).map((index) => index + 1).join(', ');
  return `${places.length === 1 ? 'card' : 'cards'} ${shown}${places.length > 4 ? ', …' : ''}`;
}

/**
 * Open the dialog. `onAdded(index)` is called, once it has closed, with the
 * strip place of the first new card.
 */
export async function openPicturesDialog({ onAdded } = {}) {
  const kinds = slotKinds();
  const artSlots = [...kinds.keys()].filter((slot) => kinds.get(slot) === 'image');
  const textSlots = [...kinds.keys()].filter((slot) => kinds.get(slot) === 'text');
  if (!artSlots.length) {
    toast('This layout has no picture field — add an art box and give it a field slot first.', 'warn', 5200);
    return;
  }
  const labels = new Map((state.project.fields || []).map((field) => [field.id, field.label || field.id]));
  const options = (slots) => slots.map((slot) => el('option', { value: slot, text: labels.get(slot) || slot }));

  const artSelect = el('select', { id: 'picturesArtSlot' }, options(artSlots));
  const nameSelect = el('select', { id: 'picturesNameSlot' }, [
    el('option', { value: '', text: '— leave the words empty —' }),
    ...options(textSlots),
  ]);
  const modeSelect = el('select', { id: 'picturesMode' }, [
    el('option', { value: 'add', text: 'Add a card for each picture' }),
    el('option', { value: 'match', text: 'Put each picture on the card it is named after', disabled: !textSlots.length }),
  ]);
  const replace = el('input', { type: 'checkbox', id: 'picturesReplace' });
  const replaceRow = el('label', { class: 'check', hidden: true }, [replace, ' Also replace artwork the cards already have']);
  const intro = el('p', { class: 'hint' });
  const nameCaption = el('span');
  const matching = () => modeSelect.value === 'match';
  artSelect.value = artSlots.includes('art') ? 'art' : artSlots[0];
  nameSelect.value = ['title', 'name'].find((slot) => textSlots.includes(slot)) || textSlots[0] || '';
  const folderSelect = el('select', { id: 'picturesFolder' });
  const list = el('div', { class: 'picture-list', id: 'picturesList', role: 'group', 'aria-label': 'Pictures' });
  const status = el('div', { class: 'hint', id: 'picturesStatus', role: 'status' });
  const files = el('input', { type: 'file', id: 'picturesFiles', accept: 'image/*', multiple: true, hidden: true });
  const choose = el('button', { class: 'btn', type: 'button', id: 'picturesChoose', text: 'Add files…' });
  const toggle = el('button', { class: 'btn', type: 'button', id: 'picturesToggle', text: 'Tick all' });

  const ticked = new Set();   // sourceOf() of every picture chosen, in any folder
  let used = new Map();       // picture -> places in the strip already showing it
  let working = false;

  const pictures = () => assets.list('art');
  const shown = () => pictures().filter((item) => folderSelect.value === ALL || folderOf(item) === folderSelect.value);
  const inputs = (items) => items.map((item) => ({ picture: sourceOf(item), file: item.file }));
  const matchOptions = () => ({ artSlot: artSelect.value, nameSlot: nameSelect.value, replace: replace.checked });
  // In the order they are listed, whatever order they were ticked in.
  const chosen = () => pictures().filter((item) => ticked.has(sourceOf(item)));

  function drawFolders(keep = folderSelect.value || ALL) {
    const folders = [...new Set(pictures().map(folderOf))].sort();
    folderSelect.replaceChildren(
      el('option', { value: ALL, text: 'Everything in assets/art' }),
      ...folders.map((folder) => el('option', {
        value: folder,
        text: folder ? `assets/art/${folder}` : 'assets/art, outside any folder',
      }))
    );
    folderSelect.value = keep === ALL || folders.includes(keep) ? keep : ALL;
  }

  function drawList() {
    const items = shown();
    list.replaceChildren(...items.map((item) => {
      const source = sourceOf(item);
      const box = el('input', { type: 'checkbox', dataset: { picture: source } });
      box.checked = ticked.has(source);
      on(box, 'change', () => {
        if (box.checked) ticked.add(source);
        else ticked.delete(source);
        describe();
      });
      const places = used.get(source);
      return el('label', { class: 'check picture-row' }, [
        box,
        el('img', { src: item.path ? api.fileURL(item.path) : item.url, alt: '', loading: 'lazy' }),
        el('span', { class: 'picture-file', text: item.file, title: item.path || item.file }),
        el('span', { class: 'picture-name', dataset: { nameFor: source } }),
        // Matching says it in its own words, for the card that counts.
        places && !matching() ? el('span', { class: 'picture-used', text: `on card ${places[0] + 1}` }) : null,
      ]);
    }));
    if (!items.length) {
      list.append(el('div', { class: 'grid-empty', text: 'No pictures here yet. Add files, or put them in workspace/assets/art.' }));
    }
    describe();
  }

  /** Which card each picture goes on, said beside it, and how many that makes. */
  function describeMatches() {
    const picked = chosen();
    const planFor = (items, options) =>
      new Map(matchPictures(inputs(items), { ...matchOptions(), ...options }).map((match) => [match.picture, match]));
    const plan = planFor(picked);
    // An unticked picture says where it would go on its own.
    const rest = planFor(shown().filter((item) => !ticked.has(sourceOf(item))), { alone: true });
    for (const node of list.querySelectorAll('[data-name-for]')) {
      const match = plan.get(node.dataset.nameFor) || rest.get(node.dataset.nameFor);
      if (!match) continue;
      node.textContent = describeMatch(match);
      node.classList.toggle('none', !match.cards.length);
    }
    const placed = [...plan.values()].filter((match) => match.cards.length);
    const cards = new Set(placed.flatMap((match) => match.cards)).size;
    const unmatched = [...plan.values()].filter((m) => !m.cards.length && !m.shown.length && !m.kept.length).length;
    return {
      ready: placed.length > 0,
      label: placed.length ? `Place ${plural(placed.length, 'picture')}` : 'Place pictures',
      note: placed.length ? ` ${placed.length === 1 ? 'It goes' : 'They go'} on ${plural(cards, 'card')}.` : '',
      unmatched: unmatched ? ` ${unmatched} ${unmatched === 1 ? 'has' : 'have'} no card of that name.` : '',
    };
  }

  function describeMatch({ cards, shown: showing, kept }) {
    if (cards.length) return `→ ${cardsText(cards)}`;
    if (showing.length) return `already on ${cardsText(showing)}`;
    if (kept.length) return `${cardsText(kept)} ${kept.length === 1 ? 'has' : 'have'} other art`;
    return 'no card of that name';
  }

  /** The names as they will be. */
  function describeNames() {
    const picked = chosen();
    const names = nameSelect.value ? namesFromFiles(picked.map((item) => item.file)) : [];
    const nameOf = new Map(picked.map((item, i) => [sourceOf(item), names[i]]));
    for (const node of list.querySelectorAll('[data-name-for]')) {
      node.textContent = nameOf.get(node.dataset.nameFor) || '';
      node.classList.remove('none');
    }
    return {
      ready: picked.length > 0,
      label: `Add ${plural(picked.length, 'card')}`,
      note: '',
      unmatched: '',
    };
  }

  /** What pressing the button would do, the button itself, and the toggle. */
  function describe() {
    const picked = chosen();
    const { ready, label, note, unmatched } = matching() ? describeMatches() : describeNames();
    const items = shown();
    toggle.disabled = !items.length;
    toggle.textContent = items.length && items.every((item) => ticked.has(sourceOf(item))) ? 'Untick all' : 'Tick all';
    const add = document.querySelector('#modalFoot .btn.primary');
    if (add) {
      add.textContent = label;
      add.disabled = !ready || working;
    }
    const elsewhere = picked.length - items.filter((item) => ticked.has(sourceOf(item))).length;
    status.textContent = `${picked.length} of ${pictures().length} pictures ticked` +
      (elsewhere ? `, ${elsewhere} of them in other folders.` : '.') + note + unmatched;
  }

  /** Dress the dialog for adding cards or for filling in the ones here. */
  function showMode() {
    const match = matching();
    intro.textContent = match
      ? 'Each ticked picture goes on the card whose words are its file name: “001-ember-wyrm.png” is for Ember Wyrm. Capitals, accents, punctuation and a number in front do not matter.'
      : 'Each ticked picture becomes a card at the end of the strip, on this layout. Pictures a card already shows say so.';
    nameCaption.textContent = match ? 'Compare the file name with' : 'Name from the file goes in';
    replaceRow.hidden = !match;
    // "Leave empty" is no name to compare with.
    nameSelect.options[0].disabled = match;
    if (match && !nameSelect.value) nameSelect.value = textSlots[0];
    tickMatches();
    drawList();
  }

  /** With nothing ticked yet, tick the pictures that have a card to go on. */
  function tickMatches() {
    if (!matching() || ticked.size) return;
    for (const match of matchPictures(inputs(pictures()), matchOptions())) {
      if (match.cards.length) ticked.add(match.picture);
    }
  }

  async function importFiles() {
    const picked = Array.from(files.files || []).filter((file) => !file.type || file.type.startsWith('image/'));
    files.value = '';
    if (!picked.length || working) return;
    working = true;
    choose.disabled = true;
    describe();
    let failed = '';
    try {
      // One at a time, so a file that cannot be copied does not take the
      // ones after it along.
      for (const [i, file] of picked.entries()) {
        status.textContent = `Copying ${i + 1} of ${picked.length}…`;
        try {
          const [added] = await assets.importFiles([file], 'art');
          if (added) ticked.add(sourceOf(added));
        } catch (err) {
          failed ||= `${file.name} could not be added: ${err.message}`;
        }
      }
    } finally {
      working = false;
      choose.disabled = false;
    }
    drawFolders(ALL);
    drawList();
    if (failed) toast(failed, 'err', 5200);
  }

  async function add(close) {
    const picked = chosen();
    if (working || !picked.length) return;
    working = true;
    describe();
    try {
      if (matching()) {
        const done = await placePictures(inputs(picked), matchOptions());
        working = false;
        close();
        toast(`Placed ${plural(done.pictures, 'picture')} on ${plural(done.cards, 'card')}.`, 'ok', 4200);
        return;
      }
      const first = cardList().length;
      const added = await addPictureCards(
        inputs(picked),
        { artSlot: artSelect.value, nameSlot: nameSelect.value }
      );
      working = false;
      close();
      toast(`Added ${added === 1 ? '1 card' : `${added} cards`} — the project now holds ${cardList().length}.`, 'ok', 4200);
      onAdded?.(first);
    } catch (err) {
      working = false;
      describe();
      status.textContent = `Could not ${matching() ? 'place the pictures' : 'add the cards'}: ${err.message}`;
    }
  }

  on(folderSelect, 'change', drawList);
  for (const node of [artSelect, nameSelect, replace]) on(node, 'change', describe);
  on(modeSelect, 'change', showMode);
  on(choose, 'click', () => files.click());
  on(files, 'change', importFiles);
  on(toggle, 'click', () => {
    const items = shown();
    const all = items.every((item) => ticked.has(sourceOf(item)));
    for (const item of items) {
      if (all) ticked.delete(sourceOf(item));
      else ticked.add(sourceOf(item));
    }
    drawList();
  });

  openModal({
    title: 'Cards and pictures',
    wide: true,
    body: el('div', { class: 'stack' }, [
      el('label', { class: 'field' }, [el('span', { text: 'What to do' }), modeSelect]),
      intro,
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Picture goes in' }), artSelect]),
        el('label', { class: 'field' }, [nameCaption, nameSelect]),
      ]),
      replaceRow,
      el('div', { class: 'field-row picture-tools' }, [
        el('label', { class: 'field' }, [el('span', { text: 'Show' }), folderSelect]),
        toggle,
        choose,
        files,
      ]),
      list,
      status,
    ]),
    canClose: () => !working || 'Still working — a moment.',
    buttons: [
      { label: 'Cancel', onClick: (close) => close() },
      { label: 'Add cards', primary: true, onClick: add },
    ],
  });
  drawFolders();
  showMode();

  // Files put in the folder by hand since the library was last read show up
  // too. The list is drawn first so the dialog never opens empty.
  await assets.refresh();
  if (!list.isConnected || working) return;
  used = artUses();
  drawFolders();
  drawList();
}
