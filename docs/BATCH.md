# Batch generation

Turn a spreadsheet into a finished card set. One template, one CSV, one click.

Open it with the **Batch** button in the top bar, or `Ctrl/⌘ + B`.

![The batch generator dialog](images/batch.png)

## How it works

Batch generation is built on the slot system: for every row it resets the card
to the current layout, writes the row's values into the matching slots, renders
the image, and saves it. Nothing accumulates between rows, so card 60 looks
exactly like card 1 with different words in it.

The canvas you started from is always restored when the run finishes — even if
a row fails or you cancel halfway.

## 1 · Data

Load a `.csv`, `.tsv`, `.json` or Excel `.xlsx` file from anywhere on your
disk, or drop it into `workspace/batch/` and pick it from the list.

The CSV parser handles quoted fields, escaped quotes (`""`) and newlines inside
quotes, so exports from Excel, Numbers, Google Sheets and LibreOffice work
as-is. The delimiter is detected from the header row (`,` `;` tab `|`).

### Excel workbooks

An `.xlsx` file is read as it is — no need to save a CSV copy after every
change, or to remember which sheet it came from. Anything that writes `.xlsx`
works: Excel, Google Sheets (*File → Download → Microsoft Excel*), Numbers
(*Export To → Excel*) and LibreOffice (*Save As → Excel 2007-365*).

- **The first sheet with rows is read.** A front sheet of notes, or an empty
  `Sheet1` left in front, is passed over. When the workbook has more than one
  sheet a **Sheet** list appears under the file name; choosing another reads
  that sheet and guesses its mapping afresh. A sheet with nothing below its
  header is refused and the one already loaded is kept.
- **Cells are read as the spreadsheet last showed them.** A formula gives the
  value it had when the file was saved; `TRUE`/`FALSE` stay words; a number
  is written the short way (`0.1`, not `0.10000000000000001`); a line break
  inside a cell is a line break on the card. Fonts, colours and merged cells
  are not read.
- **A formula with no saved result reads as empty, and the summary says how
  many.** Files saved by a spreadsheet program always carry the result; a file
  written by a script may not. Open it in a spreadsheet program and save it.
- **Dates arrive as the number Excel stores** (`45291` for 1 January 2024).
  Format a date column as text in the sheet if a card shows one.
- Password-protected workbooks, and the older binary `.xls` format, are not
  read; save as `.xlsx` or CSV.

The workbook is unpacked by the browser itself (the same compression every
`.zip` uses), so nothing is installed and nothing leaves the machine.

### JSON

JSON is accepted as an array of objects:

```json
[
  { "title": "Ember Wyrm", "cost": "3", "rules": "Flying, haste." },
  { "title": "Void Pilgrim", "cost": "2", "rules": "Flying." }
]
```

A worked example ships in `workspace/batch/sample-set.csv` — six cards for the
*Classic Spell Frame* template, with a `qty` column asking for eighteen.

A multi-card project can write its own cards out as a sheet (**Save as CSV**
in the card strip), with an `_id` column that lets **Add rows as cards** update
those same cards when the sheet comes back. See
[`CARDS.md`](CARDS.md#the-cards-as-a-spreadsheet-and-back).

## 2 · Mapping

Every column is matched to a slot automatically when the names line up
(`title` → `title`, `Rules Text` → `rules`). Fix anything it got wrong with the
dropdowns, or set a column to *ignore*. A slot goes to one column: the one
named after it, or failing that the first whose name contains it, so `subtitle`
does not compete with `title`. If you give a slot two columns yourself, the
dialog says so, and the last one fills it. Columns whose names start with `_`
(such as `_id`) are the app's own bookkeeping and are never matched to a
slot.

- **Text slots** take the cell value verbatim. Line breaks inside a quoted cell
  are preserved, and auto-fit shrinks text that would overflow its box —
  down to the layer's smallest size; a row whose words still do not fit is
  drawn, marked in the log and counted in the summary. An
  icon's name in braces — `Deal 2 {element-fire} damage` — becomes the icon;
  see [`ICONS.md`](ICONS.md).
- **Art and icon slots** resolve the cell to an image: an asset name from the
  library (`dragon`), a workspace path (`assets/art/dragon.png`), or a URL. The
  image is scaled to cover the slot and clipped to it.
- **An empty text cell clears that field** rather than leaving the template's
  placeholder copy on the card. An empty art cell gives the layout's own art
  window — the placeholder, or whatever picture the template ships in that
  slot — even when the card on screen has artwork of its own.
- **Numbered layers need no column.** A text layer with a card-numbering
  pattern (`{n:3}/{total}`) is numbered by row: the first row is card 1 of
  however many rows the run has. That is why the sample file has no collector
  numbers in its footer — Classic Spell writes `001/006` to `006/006` itself.
  See [`TEMPLATES.md`](TEMPLATES.md#card-numbering).

## 3 · Output

| Setting | What it does |
| --- | --- |
| Filename pattern | `{column}` inserts any column, `{n}` the row number, `{n:3}` pads it to three digits. Names are slugified, so `{n:3}-{title}` gives `001-ember-wyrm.png`. |
| Subfolder | Groups the run inside `workspace/exports/`, e.g. `core-set`. The name is made into a plain folder name first — `Core Set/2` becomes `core-set-2` — and that one name is used for the images, the deck list and the project files. |
| Format | PNG (lossless, transparency) or JPEG. |
| Resolution | 1× to 4× of the card's pixel size. 2× of a 750 × 1050 card is 1500 × 2100. |
| Bleed (mm) | Millimetres added on every side by mirroring the card's own edges, for a print shop. 0 is none. See [`PRINT.md`](PRINT.md#bleed-for-a-print-shop). |
| Save project files | Also writes an editable `.json` per card into `workspace/projects/<subfolder>/`, so any single card can be opened and tweaked afterwards. A file a run writes is marked as the run's (`meta.batchRun`), and the next run into the same folder writes over it; a project of the same name that was saved by hand — including a run's file opened and saved again — is never replaced, and the run's file goes beside it as `name-2.json`. |
| Quantity column | How many of each card the deck wants. See below. |

Existing files with the same name are **overwritten** during a batch run — that
way re-running a set after a template tweak replaces it instead of piling up
`-2`, `-3` copies. Single exports never overwrite.

Within one run, though, every card gets its own file. If two rows fill the
pattern the same way — `{title}` over two printings of the same card — the
second is written as `goblin-2.png`, the third as `goblin-3.png`, and the deck
list counts each one separately. Put `{n}` in the pattern if you would rather
the numbering came from the spreadsheet.

## 3a · Quantities

A real deck is four of one card and one of another. Rather than repeating a row
four times — which renders the same picture four times and names the copies as
if they were different cards — give the file a count column and point
**Quantity column** at it:

```
title,cost,rules,qty
Ember Wyrm,3,"Flying, haste.",4
Frostbite Colossus,6,Vigilance.,1
```

A column called `qty`, `quantity`, `count`, `copies`, `number` or `amount` is
picked up on its own; anything else you choose from the dropdown. Each card is
still rendered **once**. The counts are written beside the images as a small
`deck.json`:

```json
{
  "format": "tcgforge.deck",
  "version": 1,
  "name": "Sample Set",
  "designs": 6,
  "total": 18,
  "cards": [{ "file": "01-ember-wyrm.png", "qty": 4 }]
}
```

The print sheet builder finds that file on its own and lays out the right
number of copies — see [`PRINT.md`](PRINT.md). A later run into the same
folder *without* a quantity column moves an old `deck.json` to the trash, so a
list from the earlier run never decides what gets printed from the new one. A blank, zero or unreadable cell
counts as one, and a single card is capped at 999 copies.

Leave the dropdown on *one of each* and no list is written, which is the
behaviour every run had before.

## 4 · Render

**Preview first row** renders row 1 without saving anything, so you can check
the mapping before committing to 200 cards.

**Add rows as cards** does not render anything: it adds every row to the open
project as a card, through the same mapping, so the set can be edited card by
card in the editor and rendered later with **Export → Every card in this
project**. See [`CARDS.md`](CARDS.md).

**Render set** runs the whole file with a progress bar and a per-card log. The
button becomes **Cancel** while it runs; cancelling stops after the current card
and still restores your canvas.

Roughly: a 750 × 1050 card at 2× takes about a third of a second, so a
60-card set finishes in well under a minute.

## Scripting it

Everything the dialog does is available on `window.TCGForge` and the batch
module, so a whole set can be rendered from the browser console:

```js
const b = await import('/js/core/batch.js');
const text = (await (await fetch('/files/batch/sample-set.csv')).text());
const { columns, rows } = b.parseTable(text);
const mapping = Object.fromEntries(columns.map((c) => [c, c]));

await b.runBatch({
  rows,
  mapping,
  options: { multiplier: 2, pattern: '{n:3}-{title}', subfolder: 'core-set' },
  onProgress: ({ index, total, name }) => console.log(`${index + 1}/${total} ${name}`),
});
```

## Tips

- Keep one CSV per template. Column names that match slot ids make the mapping
  step disappear.
- Put the artwork filenames in a column and drop the files into
  `workspace/assets/art/` — the library lookup is by filename without the
  extension, so `dragon.png` is just `dragon`.
- Rendering happens in the page, so leave the tab focused for the fastest run;
  browsers throttle timers in background tabs.
