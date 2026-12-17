/*
 * Card names from picture file names — "ember-wyrm.png" is Ember Wyrm — and
 * back: which card a picture is named after.
 */

const spaced = (file) => String(file || '')
  .replace(/\.[a-z0-9]{1,5}$/i, '')
  .replace(/[-_\s]+/g, ' ')
  .trim();

const LEADING_NUMBER = /^\d+[ .)]+(?=\S)/;

/**
 * Names for a whole list of files at once, because a number in front can only
 * be read beside the others: when every file starts with one it is their
 * order ("001-ember-wyrm"), and when only some do it is part of the name
 * ("7 Samurai"). A name in small letters throughout is given capitals; any
 * other is left as its owner wrote it.
 */
export function namesFromFiles(files) {
  const names = files.map(spaced);
  const numbered = names.length > 1 && names.every((name) => LEADING_NUMBER.test(name));
  return names.map((name) => {
    const words = numbered ? name.replace(LEADING_NUMBER, '') : name;
    if (words !== words.toLowerCase()) return words;
    return words.replace(/(^|\s)(\p{L})/gu, (_, gap, letter) => gap + letter.toUpperCase());
  });
}

/**
 * A name as it is compared: letters and digits only, small, without accents.
 * A file name cannot hold a colon or a question mark, and few people type the
 * comma in "Kael, the Burned" or the accent in "Éowyn" into one.
 */
export const nameKey = (words) => String(words ?? '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/**
 * The names a file may be the picture of, likeliest first: its own, and its
 * own without a number in front ("001-ember-wyrm"). Unlike a list of new
 * names, a match can be tried both ways — the cards say which is meant.
 */
export function fileNameKeys(file) {
  const name = spaced(file);
  return [...new Set([nameKey(name), nameKey(name.replace(LEADING_NUMBER, ''))])].filter(Boolean);
}
