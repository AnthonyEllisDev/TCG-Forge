# Roadmap

Ordered roughly by how much they improve day-to-day card making. Nothing here is
a promise; it is a shared to-do list. Issues and pull requests welcome on any of
it.

## Shipped

- **Batch generation from CSV/JSON** (0.2.0) — see [`BATCH.md`](BATCH.md).
- **Print sheets** (0.3.0) — cards laid out on A4/Letter/Legal/A3/Tabloid at
  their true physical size, with crop marks or cut lines, bleed handling and
  PDF or PNG output. See [`PRINT.md`](PRINT.md).
- **Card backs, duplex and gutterfold sheets** (0.4.0) — a shared or per-card
  back, mirrored back pages with a choice of flip edge, a millimetre alignment
  shift for printer drift, and fold-over sheets for people without a duplex
  printer. See [`PRINT.md`](PRINT.md).
- **Per-card quantities** (0.5.0) — a count column in a batch file, recorded in
  a `deck.json` beside the rendered cards and honoured by the print sheet
  builder, so a deck is `4 × Lightning Bolt` rather than four duplicated
  spreadsheet rows. See [`BATCH.md`](BATCH.md).
- **Conditional layers** (0.6.0) — a layer tied to a field is shown only while
  that field is filled (or only while it is empty), so an empty spreadsheet cell
  hides the ornament behind a field and not just its text. See
  [`TEMPLATES.md`](TEMPLATES.md).
- **Multi-card projects** (0.7.0) — one layout and a list of cards in a single
  project file, with a card strip to switch between them, spreadsheet rows
  added as editable cards, and export or print of every card at once. See
  [`CARDS.md`](CARDS.md).
- **Copies per card in a project** (0.8.0) — a count on each card, honoured by
  printing every card and written as a `deck.json` by exporting every card. See
  [`CARDS.md`](CARDS.md).
- **Distribute** (0.9.0) — equal gaps between three or more layers, across or
  down the card, from the view toolbar or **Alt + Shift + H / V**.
- **Card numbering** (0.10.0) — a text layer written from the card's place in
  its set (`{n:3}/{total}`), in the editor, batch runs, exports and print
  sheets. See [`TEMPLATES.md`](TEMPLATES.md).
- **Per-card layout changes** (0.11.0) — *Only on this card* lets one card move,
  resize, turn, fade or recolour a layer without changing it for the rest of
  the set. See [`CARDS.md`](CARDS.md#a-change-for-one-card).
- **Icons in rules text** (0.12.0) — `{gem}` in a field, a cell or on the card
  becomes an inline symbol from an icon font, which
  `tools/build_icon_font.py` builds from a folder of SVGs. See
  [`ICONS.md`](ICONS.md).
- **Cards to a spreadsheet and back** (0.13.0) — *Save as CSV* writes a
  project's cards as a sheet with each card's id; loading it back with *Add
  rows as cards* updates those cards in place. See
  [`CARDS.md`](CARDS.md#the-cards-as-a-spreadsheet-and-back).
- **Bleed made from the card's edges** (0.14.0) — exports, batch runs and print
  sheets mirror the card's outermost strip into a print shop's bleed, so cards
  designed at their finished size need no redesign. See
  [`PRINT.md`](PRINT.md#bleed).
- **Filtering the card strip** (0.15.0) — find cards in a big set by any
  field, a field's words, an icon, artwork or number, and step through the
  matches. See [`CARDS.md`](CARDS.md#finding-a-card).
- **Tabletop deck sheets** (0.16.0) — a project's cards or a rendered folder
  laid out as Tabletop Simulator custom-deck sheets, with the hidden-card slot,
  copies and a back. See [`TABLETOP.md`](TABLETOP.md).
- **Art framing per card** (0.17.0) — move, zoom and turn a card's picture in
  its art window, kept with the card through switches, saves, exports, prints
  and tabletop sheets. See
  [`CARDS.md`](CARDS.md#framing-a-cards-artwork).
- **A card's own changes, seen and reset** (0.18.0) — strip tiles mark cards
  with their own layer changes or art framing, `has:changes` filters for
  them, and *Reset to layout* in Card Fields puts the card back. See
  [`CARDS.md`](CARDS.md#seeing-and-undoing-a-cards-own-changes).
- **Relinking missing pictures** (0.19.0) — the pictures a project's cards
  name that are not in the workspace are listed, matched by file name, and
  pointed at their new place for every card at once. See
  [`CARDS.md`](CARDS.md#when-a-picture-goes-missing).
- **A key layer, Align to and Match size** (0.20.0) — several selected layers
  are measured against a key layer (the first one picked, or one chosen in
  Properties); align them to the selection, the key or the card, and give
  them the key's width, height or both. See [`LAYOUT.md`](LAYOUT.md).
- **Spacing by a typed gap** (0.21.0) — several layers set an exact number of
  pixels apart across or down the card, from the key layer, which stays put.
  See [`LAYOUT.md`](LAYOUT.md#space-by-a-gap).
- **Coloured icons in text** (0.22.0) — a text layer gives each icon, or all
  of them, a colour of its own, kept through Card Fields, batch rows, card
  switches and every output. See [`ICONS.md`](ICONS.md#colouring-icons).
- **Rulers and guides** (0.23.0) — guides pulled from the rulers, moved and
  typed exactly, snapped to and from, saved with the layout and never
  exported. See [`LAYOUT.md`](LAYOUT.md#rulers-and-guides).

- **Arced text** (0.24.0) — a text box's words bent along a circle by an
  angle, upwards or downwards, with wrapped lines as parallel arcs. See
  [`TEMPLATES.md`](TEMPLATES.md#arced-text).
- **Bold and italic words** (0.25.0) — `<b>…</b>` and `<i>…</i>` in any
  text, typed or from a spreadsheet, set those words bold or italic inside
  the line; Ctrl+B / Ctrl+I wrap a selection. See
  [`TEMPLATES.md`](TEMPLATES.md#bold-and-italic-words).
- **One card per page for print shops** (0.26.0) — a PDF whose every page is
  one card and its bleed, with no marks, faces first and a shared back once
  or each face followed by its back. See
  [`PRINT.md`](PRINT.md#one-card-per-page).
- **Layers shown by a field's value** (0.27.0) — a layer appears only while
  a field says a given value (or anything but it), so rarity symbols and
  frames per card type follow the spreadsheet. See
  [`TEMPLATES.md`](TEMPLATES.md#conditional-layers).
- **Text that does not fit** (0.28.0) — a smallest size for auto-fit, and
  the words that still do not fit outlined on the card, named in Card
  Fields and listed by card when every card is exported. See
  [`TEMPLATES.md`](TEMPLATES.md#text-that-does-not-fit).

- **Unsaved work kept** (0.29.0) — a copy of unsaved work in
  `workspace/.recovery`, removed when saved and offered back after a crash.
  See [`RECOVERY.md`](RECOVERY.md).
- **Foil and spot gloss masks** (0.30.0) — a layer marked *Foil* or *Spot
  gloss* is written, as it is seen on each card, into the black-and-white
  mask a print shop asks for beside the card. See
  [`FINISHES.md`](FINISHES.md).
- **Card notes** (0.31.0) — words about a card that are never drawn on it,
  in Card Fields, marked on the strip, found by `has:notes`, carried in Save
  as CSV's `_notes` column. See [`CARDS.md`](CARDS.md#notes).
- **A set list page** (0.32.0) — exporting every card can also write an
  `index.html` of the whole set, each card's picture with its words as text,
  to open, zip or host as it is. See
  [`CARDS.md`](CARDS.md#a-page-of-the-whole-set).
- **Cards from a folder of pictures** (0.33.0) — a card for each ticked
  picture, named after its file, from the library or straight from disk. See
  [`CARDS.md`](CARDS.md#cards-from-a-folder-of-pictures).
- **See-through colours** (0.34.0) — an opacity for each fill, gradient end,
  stroke and shadow colour, apart from the layer's own. See
  [`LAYOUT.md`](LAYOUT.md#see-through-colours).
- **Pictures matched to cards by name** (0.35.0) — a folder of finished artwork
  goes on the cards its files are named after, shown before anything is
  placed. See [`CARDS.md`](CARDS.md#pictures-for-the-cards-you-have).
- **Every card in a table** (0.36.0) — each card's fields side by side, changed
  in place and applied in one go, sortable by any field. See
  [`CARDS.md`](CARDS.md#every-card-in-a-table).
- **Copy style, paste style** (0.37.0) — one layer's fill, outline, shadow and
  font given to others in one step, each taking what its kind has. See
  [`LAYOUT.md`](LAYOUT.md#copy-style-paste-style).
- **Deleted cards come back** (0.38.0) — a card deleted by mistake is listed
  until another project is opened, and restored to its place with everything
  it had. See [`CARDS.md`](CARDS.md#bringing-a-deleted-card-back).
- **Choice fields** (0.39.0) — a field offers its words as a list (rarity,
  type, colour) in Card Fields and the card table, so a condition comparing
  them is never missed by a typo. See
  [`TEMPLATES.md`](TEMPLATES.md#choice-fields).
- **Layers that are not printed** (0.40.0) — a print shop's template overlay,
  a sketch or a note kept on the card while you work and left out of every
  export and sheet. See
  [`LAYOUT.md`](LAYOUT.md#layers-that-are-not-printed).
- **Pictures that will print soft** (0.41.0) — a picture stretched past its
  own pixels is named in Card Fields, Properties and every-card exports with
  the ppi it will print at. See
  [`PRINT.md`](PRINT.md#pictures-that-will-print-soft).
- **Words in the box** (0.42.0) — an auto-fitted text layer's words placed at
  the top, in the middle or at the bottom of its box, so short rules text
  sits where a set editor's rules box keeps it. See
  [`TEMPLATES.md`](TEMPLATES.md#words-in-the-box).
- **Texture fills** (0.43.0) — a picture from `assets/textures` tiled through
  a text or shape layer's fill at a chosen size, drawn everywhere the card is,
  with the fill underneath for when the picture is missing. See
  [`LAYOUT.md`](LAYOUT.md#texture-fills).
- **Exporting part of a set** (0.44.0) — *Every card* limited to the cards
  the strip filter shows, each drawn under its number and file name in the
  whole set, with the deck list still naming every card. See
  [`CARDS.md`](CARDS.md#only-some-of-the-cards).
- **Printing part of a set** (0.45.0) — the print dialog's *Every card in
  this project* limited the same way, each card with its own copies and its
  own back from a folder of one back per card. See
  [`PRINT.md`](PRINT.md#1--what-to-print).
- **Showcase pictures** (0.46.0) — some of the project's cards set out as one
  picture, fanned as a hand or in a row on a reflecting floor, for a
  rulebook or a set announcement. See [`SHOWCASE.md`](SHOWCASE.md).
- **Excel workbooks** (0.47.0) — the batch generator reads `.xlsx` files
  directly, any sheet of them, with no CSV copy in between. See
  [`BATCH.md`](BATCH.md#excel-workbooks).
- **QR codes** (0.48.0) — a text layer drawn as a QR code of its words, so
  every card can carry its own link from a field or a spreadsheet column. See
  [`TEMPLATES.md`](TEMPLATES.md#qr-codes).
- **Colouring a picture** (0.49.0) — a picture dyed a colour with its shading
  kept, or painted over its shape, so one grey frame or icon serves every
  faction. See [`LAYOUT.md`](LAYOUT.md#colouring-a-picture).

## Next

- **Text on any path.** Arcs are covered; a free curve (a wave, an S) would
  need a way to draw and edit the path itself.
- **Many-coloured icons in text.** An icon is one colour (its own or the
  text's). Full-colour symbols in a line of text would need image runs drawn
  inside Fabric's text layout.

## Soon after

- **Layer masking.** Use one layer as an alpha mask for another (currently only
  rectangular clipping to a slot or the card is supported).
- **Effect presets.** Save a stack of fill + stroke + shadow settings and reapply
  it to any layer — house styles in one click.
- **Template inheritance.** A "common" template that others extend, so a set-wide
  frame change does not mean editing twelve files.
- **Undo grouping.** Treat a drag or a slider sweep as one history step rather
  than several.
- **Colour palette panel.** Per-project swatches shared across layers.

## Later / bigger

- **Holographic overlays on screen.** Finish masks ship (0.30.0); a
  blend-mode shimmer to preview a foil layer in the editor would not.
- **Plugin API.** A `plugins/` folder scanned at startup; plugins register tools,
  panels and export formats against the existing event bus.
- **Optional desktop shell.** A Tauri wrapper so there is a double-clickable
  binary for people who do not want Python installed. The web app stays the
  source of truth.
- **Community asset packs.** A documented pack format (`pack.json` + folders)
  that can be dropped into `assets/` and shared.

## Deliberately not planned

- **Accounts, cloud sync, or telemetry.** The app should keep working with the
  network cable unplugged.
- **A bundler or framework rewrite.** The zero-build setup is what keeps the
  contribution barrier low.
- **Bundled copyrighted card frames.** The sample pack stays original and MIT
  licensed; recreations of specific published games belong in user asset packs.
