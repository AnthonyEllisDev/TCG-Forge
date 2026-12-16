/*
 * Card names from picture file names: "ember-wyrm.png" is Ember Wyrm.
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
