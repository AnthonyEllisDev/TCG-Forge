/*
 * Reading an Excel workbook (.xlsx) as rows of text.
 *
 * Most card sets live in a spreadsheet program, and saving a copy as CSV
 * after every change is the step people forget — or do from the wrong sheet,
 * or in a code page that mangles every accented letter. An .xlsx file is a
 * zip of XML parts, and the browser already has what it takes to read one:
 * DecompressionStream inflates the parts and DOMParser reads them. No
 * library, nothing to install.
 *
 * Only what a card needs is read: each sheet's name and the text of its
 * cells, as the spreadsheet last showed them. A formula gives the value the
 * file was saved with; styling, merged cells and dates' formats are left
 * behind (a date is the serial number Excel stores, so keep such columns as
 * text).
 */

/** No part of a workbook may inflate past this; a real card sheet is far smaller. */
export const MAX_PART_BYTES = 64 * 1024 * 1024;
/** The last row a spreadsheet can hold; a place past it is a damaged file. */
export const MAX_ROWS = 1048576;

/** File names this module reads. */
export const WORKBOOK_FILE = /\.xlsx$/i;

/* ------------------------------------------------------------------ zip -- */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_MARK = 0xffffffff;

/**
 * The entries of a zip archive, by name: `{method, size, offset, length}`.
 * Read from the central directory at the end, which is the zip's own index —
 * a local header's sizes may be zero when the writer streamed the file.
 * Names are kept in lower case: a workbook's part names are matched without
 * case, and some writers store `xl/SharedStrings.xml` while the workbook's
 * relationships name `sharedStrings.xml`.
 */
function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is 22 bytes plus a comment of up to 65535.
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === EOCD_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('this is not an .xlsx file (no zip directory found)');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (at === ZIP64_MARK) throw new Error('the workbook is too large to read here');
  const names = new TextDecoder();
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      throw new Error('the workbook’s zip directory is damaged');
    }
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const length = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (flags & 1) throw new Error('the workbook is password-protected');
    if (length === ZIP64_MARK || size === ZIP64_MARK || offset === ZIP64_MARK) {
      throw new Error('the workbook is too large to read here');
    }
    entries.set(name.toLowerCase(), { method, size, offset, length });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Inflate raw deflate data, refusing to grow past the limit. */
async function inflate(data, limit) {
  const reader = new Blob([data]).stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw new Error('a part of the workbook is too large to read');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** One entry's bytes, or null when the archive has no such entry. */
async function readEntry(bytes, entries, name) {
  const entry = entries.get(name.toLowerCase());
  if (!entry) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.offset + 30 > bytes.length || view.getUint32(entry.offset, true) !== LOCAL_SIGNATURE) {
    throw new Error(`the workbook’s ${name} is damaged`);
  }
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  const data = bytes.subarray(start, start + entry.length);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflate(data, Math.min(MAX_PART_BYTES, entry.size || MAX_PART_BYTES));
  throw new Error(`the workbook’s ${name} is packed in a way this cannot read`);
}

/* ------------------------------------------------------------------ xml -- */

async function readXML(bytes, entries, name) {
  const data = await readEntry(bytes, entries, name);
  if (!data) return null;
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(data), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error(`the workbook’s ${name} is not valid XML`);
  return doc;
}

// Parts name their elements in namespaces whose names are web addresses; the
// local name alone is unambiguous inside each part, and keeps them out of here.
const all = (node, name) => [...node.getElementsByTagNameNS('*', name)];
const first = (node, name) => node.getElementsByTagNameNS('*', name)[0] || null;

/** The relationship id on a node (`r:id`), whatever the prefix is called. */
function relationId(node) {
  for (const attr of node.attributes) {
    if (attr.localName === 'id' && attr.namespaceURI) return attr.value;
  }
  return '';
}

/** A part's relationships, `Id` → absolute part name. */
async function relations(bytes, entries, part) {
  const slash = part.lastIndexOf('/');
  const dir = part.slice(0, slash + 1);
  const doc = await readXML(bytes, entries, `${dir}_rels/${part.slice(slash + 1)}.rels`);
  const out = new Map();
  if (!doc) return out;
  for (const rel of all(doc, 'Relationship')) {
    out.set(rel.getAttribute('Id'), { type: rel.getAttribute('Type') || '', target: resolvePart(dir, rel.getAttribute('Target') || '') });
  }
  return out;
}

/** A relationship target as an archive name: relative to `dir`, or rooted. */
function resolvePart(dir, target) {
  const parts = (target.startsWith('/') ? target.slice(1) : dir + target).split('/');
  const out = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

/* ---------------------------------------------------------------- cells -- */

/**
 * Excel writes a character it cannot put in XML as `_x000D_`; a literal
 * `_x…_` is itself escaped as `_x005F_x…_`. Line ends become plain `\n`, as
 * a CSV's would.
 */
export function cellText(value) {
  return String(value)
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/\r\n?/g, '\n');
}

/** The text of a string item: its runs joined, its phonetic guides left out. */
function richText(node) {
  return all(node, 't')
    .filter((t) => t.parentNode?.localName !== 'rPh' && t.parentNode?.parentNode?.localName !== 'rPh')
    .map((t) => t.textContent)
    .join('');
}

/** `B12` → column 1 (zero-based), or -1. */
export function columnIndex(ref) {
  const letters = /^([A-Za-z]{1,3})\d*$/.exec(ref || '');
  if (!letters) return -1;
  let index = 0;
  for (const char of letters[1].toUpperCase()) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/** One cell's text, as the spreadsheet showed it when saved. */
function cellValue(cell, shared) {
  const type = cell.getAttribute('t') || 'n';
  if (type === 'inlineStr') {
    const inline = first(cell, 'is');
    return inline ? cellText(richText(inline)) : '';
  }
  const v = first(cell, 'v');
  if (!v) return '';
  const raw = v.textContent;
  if (type === 's') return cellText(shared[Number(raw)] ?? '');
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  if (type === 'n') {
    // Stored as binary floating point and written out long-hand: 0.1 can
    // arrive as 0.10000000000000001. The shortest form reads it back exactly.
    const number = Number(raw);
    return raw.trim() !== '' && Number.isFinite(number) ? String(number) : raw;
  }
  return cellText(raw);
}

/**
 * A worksheet part as `{records, unsaved}`: rows of strings in row order,
 * gaps kept as '', and how many formulas had no saved result (a file written
 * by a script rather than a spreadsheet program), which read as empty.
 */
function sheetRecords(doc, shared) {
  const records = [];
  let unsaved = 0;
  let nextRow = 0;
  for (const row of all(doc, 'row')) {
    // Rows and cells carry their place; a writer may leave it out, and then
    // they follow on from the last.
    const number = Number(row.getAttribute('r'));
    const rowIndex = Number.isInteger(number) && number > 0 ? number - 1 : nextRow;
    // Rows are kept by place, so a damaged place would have the reader build
    // billions of empty rows before failing.
    if (rowIndex >= MAX_ROWS) throw new Error(`the sheet is damaged: it has a row ${rowIndex + 1}, past the last row a spreadsheet can hold`);
    nextRow = rowIndex + 1;
    const values = [];
    let nextColumn = 0;
    for (const cell of [...row.children].filter((child) => child.localName === 'c')) {
      const at = columnIndex(cell.getAttribute('r'));
      const columnAt = at >= 0 ? at : nextColumn;
      nextColumn = columnAt + 1;
      if (first(cell, 'f') && !first(cell, 'v')) unsaved += 1;
      const text = cellValue(cell, shared);
      // A cell that is only formatted has no value; it must not stretch the
      // table out to wherever someone once coloured a column.
      if (text === '') continue;
      while (values.length < columnAt) values.push('');
      values[columnAt] = text;
    }
    records[rowIndex] = values;
  }
  return { records: Array.from(records, (values) => values || []), unsaved };
}

/* ------------------------------------------------------------- workbook -- */

/**
 * Read an .xlsx file's bytes (ArrayBuffer or Uint8Array) into
 * `{sheets: [{name, records, unsaved}]}` — every sheet in the workbook's own
 * order, each as rows of cell text.
 */
export async function readWorkbook(data) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('this browser cannot unpack .xlsx files — save the sheet as CSV instead');
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const entries = zipEntries(bytes);
  const root = await relations(bytes, entries, '');
  const office = [...root.values()].find((rel) => rel.type.endsWith('/officeDocument'));
  const bookPart = office?.target || 'xl/workbook.xml';
  const book = await readXML(bytes, entries, bookPart);
  if (!book || !first(book, 'sheets')) {
    throw new Error('this is not an Excel workbook (no sheet list found)');
  }
  const links = await relations(bytes, entries, bookPart);

  const shared = [];
  const stringsLink = [...links.values()].find((rel) => rel.type.endsWith('/sharedStrings'));
  const strings = await readXML(bytes, entries, stringsLink?.target || resolvePart(bookPart.replace(/[^/]*$/, ''), 'sharedStrings.xml'));
  if (strings) for (const item of all(strings, 'si')) shared.push(richText(item));

  const sheets = [];
  for (const sheet of all(first(book, 'sheets'), 'sheet')) {
    const link = links.get(relationId(sheet));
    // A chart sheet has no cells to read.
    if (!link || !link.type.endsWith('/worksheet')) continue;
    const doc = await readXML(bytes, entries, link.target);
    if (!doc) continue;
    sheets.push({ name: sheet.getAttribute('name') || `Sheet ${sheets.length + 1}`, ...sheetRecords(doc, shared) });
  }
  if (!sheets.length) throw new Error('the workbook has no sheets with cells');
  return { sheets };
}
