# Templates, slots and project files

Both file types are plain JSON in `workspace/`. You can edit them by hand, diff
them in git, and share them as ordinary files.

## The slot system

A **slot** is a string on a layer (`tcgSlot`). It does two things:

1. it makes that layer appear as a field in the **Card Fields** panel, and
2. it gives templates a stable name to write into.

Text layers with a slot get a text or multi-line input. Layers whose kind is
`art` (or which are images) get an image picker: the incoming picture is scaled
to **cover** the slot's box and clipped to it, so artwork never spills over the
frame no matter its aspect ratio.

To add a slot to any layer: select it, open **Properties → Typography → Field
slot** (text) — or set it while authoring a template. Common names, used by the
starter templates: `title`, `cost`, `type`, `rules`, `flavor`, `stats`, `icon`,
`art`, `footer`.

Renaming a slot in a project with several cards carries every card's words
(and its art framing) to the new name, and a layer whose condition names the
slot follows it. Typing a name another field already has joins that field:
the layer then shows that field's words. The old name's words stay in each
card's record, so an undo of the rename finds them where they were.

## Choice fields

A text field can offer its words as a list. Select the slot's layer and type
the words into **Properties → Typography → Choices**, one per line:

```
Common
Uncommon
Rare
```

Card Fields then shows that field as a drop-down instead of a box, and so
does the card table — a rarity, a card type or a colour is picked, not typed,
on every card. Blank lines and repeats are dropped; spaces around a word are
trimmed. Empty the box to make the field free text again. A list needs a field
slot; the box is greyed out on a layer without one.

The list belongs to the layout (it is stored as `tcgChoices` on the layer, an
array of strings), so every card offers the same words and a template carries
them. What a card holds is still plain text: a spreadsheet row or an older
project whose words are not on the list keeps them, and the drop-down shows
them marked *(not in the list)* until something else is picked. A choice may
hold `{icon}` names and `<b>`/`<i>` tags; a layer set to UPPERCASE still reads
its capitals as the choice they came from. At most 100 choices of 200
characters each are taken from the box.

Choices pair with conditional layers: the **Value** box of a rule on that
field suggests the same words, so the rarity symbol's `rare` is spelt as the
list spells it. A file with choices opened in a version before 0.39.0 shows
the field as an ordinary box.

## Conditional layers

A layer can follow a field. Select it and choose **Properties → Layer → Show this
layer**:

- **Only when “cost” is filled** — the layer is on the card while the `cost`
  field holds any visible text or placed artwork, and gone while it is empty.
  This is the cost gem that should not appear on a card with no cost, or the
  stats plate that should not appear on a spell.
- **Only when “cost” is empty** — the reverse: a "no cost" marker, or a
  decorative filler for a card with nothing in that box.
- **Only when “rarity” is…** — the layer is on the card while the field
  says exactly what you type in the **Value** box that appears: a gold set
  symbol while `rarity` is `rare`, a red frame while `colour` is `red`. One
  layer per value, so a set with three rarities has three symbols stacked in
  one place, each following its own value.
- **Only when “rarity” is not…** — the reverse: the plain plate on every
  card that is not a `spell`.

A value is compared with the field's words as a reader sees them: case and
spacing do not matter, `<b>`/`<i>` tags are ignored, and an icon matches
its `{name}` — so `Rare`, a spreadsheet's `rare ` and the UPPERCASE
toggle's `RARE` are all `rare`. The whole field must match: `rare` does not
match `rare-ish`, and an empty value matches an empty field. Pictures can
only be filled or empty; the value choices are offered for text fields. A
slot whose own name starts with `!` cannot be used in a condition (`!foil`
already means "foil is empty"), so it is not offered.

It is stored as `tcgShowIf` on the layer: the slot's name, or the name with a
leading `!` for the reverse, followed by `=value` for a value rule
(`rarity=rare`, `!type=spell`). A file with a value rule opened in a version
before 0.27.0 shows that layer on no card. Whitespace alone counts as empty, and so does an
art slot still holding the template's placeholder box. The condition is
re-checked on every change, so typing in a field, loading a project, and every
row of a batch run each decide for themselves — a batch file only has to leave a
cell blank.

A conditional layer's visibility belongs to its condition. The Layers panel
marks it `if cost` or `unless cost` (`if rarity = rare` for a value rule)
and greys out its eye toggle; set the
condition back to **Always** to hide or show it by hand again.

The Classic Spell template uses both kinds of ornament: its cost gem follows
`cost` and its stats plate follows `stats`.

## Card numbering

A text layer can write its own text from where the card sits in its set — a
collector number, "3 of 12", a page count. Select the layer and type a pattern
into **Properties → Text → Card numbering**:

| Token | Becomes |
| --- | --- |
| `{n}` | the card's position in the set, counting from 1 |
| `{total}` | how many cards the set has |
| `{n:3}`, `{total:3}` | the same, padded with zeros to three digits (`007`) |

Anything else is kept as typed, so `No. {n} of {total}` and `{n:3}/{total:3}`
both work. "The set" depends on what is drawing the card:

- **In the editor**, it is the project's card list: card 3 of a twelve-card
  project is `{n}` = 3, `{total}` = 12. Adding, deleting, reordering or
  switching cards renumbers at once. A project with one card is 1 of 1.
- **In a batch run** — rendering a spreadsheet, *Export → Every card in this
  project*, *Print → Every card in this project* — each row is a card of the run
  and is numbered in row order, the same `{n}` its filename pattern uses. The
  batch dialog's preview is row 1 of however many rows are loaded.

Copies do not change numbering: a card wanted four times is one design with one
number, as on a real collector's list.

The pattern owns the text, the way a condition owns a layer's visibility. While
it is set the layer cannot be typed into — on the canvas or in the Text box —
and the Layers panel marks it `#`. Clear the pattern to type into it again; the
last number stays as ordinary text. A numbered layer cannot also be a slot
(each box is disabled while the other is set), because a slot's text belongs to
the card and a numbered layer's belongs to the set.

It is stored as `tcgNumbering` on the layer. The text saved beside it is just
what was on screen at the time; it is worked out again whenever the card is
loaded. The Classic Spell template numbers its cards in the bottom-right corner
with `{n:3}/{total:3}`.

## Arced text

A text box can bend its words along a circle — a title arched like a banner
across the top of a card, a type line that smiles under the art. Select the
layer and drag **Properties → Typography → Arc**, or use the arrow keys on it
(5° a press, Home and End for the extremes). Above zero arches the words,
below zero curves them the other way; **Straighten** puts them back.

The angle is how much of a circle the **box's width** spans, from 5° for a
gentle lift to 180° for a half circle. So the same angle bends a wide box's
words more gently than a narrow box's would: short words in a wide box sit on
the flat top of a big arc. Centre the text (the alignment buttons beside the
style toggles) for an arch that is even on both sides; left and right
alignment start the words at that end of the curve.

When you arc a layer, the ends of its line stay where the words were and the
middle bends away — upwards for an arch, downwards for a smile — and the box
grows by the height of the bend, so selecting, snapping and aligning see the
words where they are drawn. Text that wraps onto several lines is drawn as
parallel arcs. Auto-fit still fits the words, not the bend, so arcing a rules
box does not shrink its text.

The bend is worked out from the box each time the text is measured, so it
follows everything that changes the box or its words: resizing it, a
spreadsheet row, Card Fields, a card switch, a per-card width (*Only on this
card*). It is drawn in every output.

It is stored as `tcgArc` on the layer — just the angle; nothing else in the
file changes. A build from before 0.24.0 opens the layer with straight text.
Only text boxes can arc (every text layer TCG Forge makes is one); the row
does not appear for other layers. Typing on the canvas works as usual on an
arced layer, though the caret is drawn on the straight line.

## Bold and italic words

Rules text is rarely one style from start to finish: a keyword in bold, the
reminder text after it in italics, a line of flavour in the same box. Wrap
the words in tags:

```
<b>Flying</b>, haste. <i>(This creature can block creatures with flying.)</i>
```

The tags work wherever text goes in — a Card Fields box, Properties → Text,
a spreadsheet cell, typing on the card. In a Card Fields box or Properties →
Text, select some words and press **Ctrl+B** or **Ctrl+I** (⌘ on a Mac) to
wrap them; press it again on the same words to take the tags away.

On the card the tags take no room and are never drawn. The words between
them are set in the layer's own font, bold or italic, and measured that way,
so wrapping and auto-fit see them at their real width; arced text bends them
like any other word. `<b>` and `<i>` can be nested and run on across line
breaks until they are closed — or to the end of the text if they never are.
Capitals work too (`<B>`, which is what an UPPERCASE layer makes of them).
Only these four tags mean anything: `<u>` or any other text in angle
brackets is shown as typed.

A font usually has its bold and italic faces in separate files. Put them in
`assets/fonts` and the browser uses them where it can; where a face is
missing it draws a slanted or thickened version of the regular one.

The tags are part of the text, so they are saved, exported to a spreadsheet
and read back exactly as typed, and they work on every card of a set and in
every batch row. The card strip shows and searches a card's words without
them. A literal `<b>` cannot be shown on a card; the angle brackets on their
own (`a < b`) are fine. A build from before 0.25.0 shows the tags as text.

## Text that does not fit

**Auto-fit text to box** (Properties → Typography) shrinks a layer's words
until they fit its box, never past the size it was designed at. Beside it,
**Smallest size** says how far it may shrink them: rules text set to 26 px
with a smallest size of 14 shrinks for a long card and stops at 14. Left
empty, the floor is 6 px, which is how auto-fit has always behaved.

Words that still do not fit at the smallest size run past the bottom of
their box rather than becoming unreadable, and TCG Forge says so wherever
you would look:

- on the canvas, the words are outlined in red (never in an export or a
  print);
- in **Card Fields**, a notice names the layer, with **Select** to pick it;
- **Export → Every card** ends with the cards whose text did not fit, by
  their number in the strip (`text too long to fit on cards #4, #12`);
- a batch run marks those rows in its log and counts them in its summary.

The cards are still drawn, so a run never stops for a long card — but
nothing reaches a print shop without a warning. Shorten the words, or lower
the smallest size. A layer without auto-fit is never reported: its box grows
with its words.

It is stored as `tcgFitMin` on the layer, in pixels. A build from before
0.28.0 ignores it and shrinks to 6 px as before.

## Words in the box

An auto-fitted layer has a box of its own height, and its words used to sit
at the top of it — so a card with one line of rules left the rest of the
rules box empty. **Words in the box** (Properties → Typography, under
*Auto-fit text to box*) places them **at the top**, **in the middle** or **at
the bottom**. It is part of the layout: every card in the set, every batch
row, export, print sheet and tabletop sheet places its own words, however
many lines they run to.

- The layer keeps its designed height on screen while its words fit, so the
  selection, snapping, *Align* and the guides see the box as laid out, and
  the layer's top stays where it was.
- Words that do not fit even at the smallest size are not moved: they start
  at the top and run past the bottom, outlined and reported as described
  above.
- The list needs *Auto-fit text to box* — without it a box has no height of
  its own, only its words' — and is disabled for arced text, whose box
  already makes room for the bend.

It is stored as `tcgVAlign` on the layer, `"middle"` or `"bottom"` (nothing
for the top). A build from before 0.42.0 puts the words at the top.

## QR codes

A text layer can be drawn as a QR code of its words, for a phone to follow:
a link to a rules video, a playtest feedback form, a card's page in an
online card list. Select the layer and choose a **QR code** in *Properties →
Typography → Draw the words as*. Everything that works on words works on the
code: give the layer a field slot and each card holds its own link in Card
Fields, in the card table, in a spreadsheet column for a batch run or *Add
rows as cards*, and in the strip filter. Every export, print sheet, card page
and tabletop sheet draws each card's own code.

- **The four choices** are the standard's error correction levels: low
  (7 % of the code can be lost and it still reads), medium (15 %), high
  (25 %) and highest (30 %). Higher levels read through scuffs, sleeves and
  an icon printed over the middle, but need more modules for the same
  words, so a bigger box. Medium suits most cards.
- **The box is square** — as tall as it is wide — and holds the clear
  margin four modules wide that readers need round a code. Resize it by its
  width. A code turned on is given at most 30 % of the card's shorter side
  (225 px on a poker card); give it more room on the card if it will be
  scanned from across a table.
- **Dark on light.** The modules are drawn in the layer's colour, on its
  background colour — white when the code is turned on. A light layer
  colour is changed to black then, since a pale code on white does not read.
  Untick *White behind the code* to put the code straight on the card, and
  keep enough contrast if you do. A gradient or texture fill draws the code
  in black.
- **Words a code cannot hold** (more than 2,953 bytes at the lowest level,
  1,273 at the highest — a link is far less) draw as a red crossed box, are
  outlined on the card and are named with *Text that does not fit* in Card
  Fields and when the cards are exported.
- Bold and italic tags are left out of the code; a code's words are typed in
  Card Fields or Properties, not on the canvas. Auto-fit and *Words in the
  box* do not apply to a code; the arc is hidden for it. *UPPERCASE* never
  reaches a code — the part of a link after the site name is case-sensitive,
  so the code holds the words exactly as typed, and the button is off while
  the layer is a code. Words already capitalised on the card on screen when
  the code is turned on stay as they are; type them again if they were a
  link.
- On a layer the card on screen changes for itself (*Only on this card*),
  turning the code on narrows the box and darkens a light colour for every
  card, as it does on any other layer. Words are encoded as UTF-8, which every
  phone reader takes; there is no special Wi-Fi or contact format — type the
  text such a code holds (`WIFI:S:…;T:WPA;P:…;;`) and it is encoded as it is.
- Print at 300 dpi or more and keep each module at least about 0.4 mm
  across: a 225 px code holding a 40-character link at medium is fine on a
  poker card.

It is stored as `tcgQr` on the layer, `"L"`, `"M"`, `"Q"` or `"H"` (nothing
for words); the code itself is never saved, only worked out from the words.
A build from before 0.48.0 draws the layer's words.

## Template file

`workspace/templates/<id>.json`

```json
{
  "format": "tcgforge.template",
  "version": 1,
  "id": "classic-spell",
  "name": "Classic Spell Frame",
  "description": "Ornate fantasy frame with cost, type line, rules box and stats.",
  "author": "TCG Forge",
  "tags": ["fantasy", "starter"],
  "card": {
    "width": 750, "height": 1050, "dpi": 300,
    "radius": 36, "background": "#1a1410", "preset": "poker",
    "guides": { "x": [375], "y": [140, 600] }
  },
  "fields": [
    { "id": "title", "label": "Card name",  "type": "text",      "order": 1 },
    { "id": "art",   "label": "Artwork",    "type": "image",     "order": 3 },
    { "id": "rules", "label": "Rules text", "type": "multiline", "order": 5 }
  ],
  "canvas": { "version": "6.9.1", "objects": [ … Fabric objects … ] }
}
```

| Key | Notes |
| --- | --- |
| `id` | filename stem; must be unique |
| `card` | geometry applied when the template loads; `guides` (optional) holds the layout's guides in card pixels — `x` vertical, `y` horizontal |
| `fields` | form definition. `type` is `text`, `multiline` or `image`; `order` sorts the panel. A field's choices live on its layer (`tcgChoices`), not here |
| `canvas` | exactly what `canvas.toObject()` produced, including the `tcg*` properties. Images name their file by workspace path (`tcgAsset`, with `src` under `/files/`), never by a full URL |

Any layer carrying a `tcgSlot` that is *not* listed in `fields` is still picked
up automatically and appended to the form — `fields` exists so you can control
labels and ordering.

## Project file

`workspace/projects/<name>.json`

```json
{
  "format": "tcgforge.project",
  "version": 2,
  "name": "Ember Wyrm",
  "templateId": "classic-spell",
  "card": { "...": "same shape as above" },
  "fields": [ "...inherited from the template..." ],
  "canvas": { "...": "the layout, showing the active card" },
  "cards": [ { "id": "card_k3j9x2a", "values": { "title": "Ember Wyrm", "art": "assets/art/wyrm.png" } } ],
  "activeCard": 0,
  "meta": { "app": "TCG Forge", "embedded": false, "modified": "2026-01-01T00:00:00.000Z" }
}
```

`version` is `2` from 0.7.0, which added `cards` and `activeCard`: the values
each card puts into the layout's slots, and which of them `canvas` is showing.
A version-1 file has neither and opens as a project of one card. See
[`CARDS.md`](CARDS.md).

`meta.embedded` records how images were stored:

- **`false` (default)** — image layers keep `tcgAsset` (a workspace-relative
  path) and their `src` points at `/files/…`. Small files; share the whole
  workspace folder and everything resolves.
- **`true`** — every image is inlined as a base64 data URL, including the
  artwork the other cards in `cards` name. One self-contained file, much
  larger, portable anywhere.

Toggle it with **Insert → Embed images in project file**.

## Authoring a template by hand

The reliable route is to build the layout in the app and use **Save current card
as template…**. If you would rather script it, `tools/build_templates.mjs` shows
the pattern used for the starter set: drive the running app in a headless
browser, build objects with Fabric, then `POST /api/write`. Generating templates
through the real runtime means the JSON can never drift from what the app
expects.

## Sizing reference

| Preset | Inches | 300 dpi | 600 dpi |
| --- | --- | --- | --- |
| Poker / TCG | 2.5 × 3.5 | 750 × 1050 | 1500 × 2100 |
| Bridge | 2.25 × 3.5 | 675 × 1050 | 1350 × 2100 |
| Tarot | 2.75 × 4.75 | 825 × 1425 | 1650 × 2850 |
| Square | 2.75 × 2.75 | 825 × 825 | 1650 × 1650 |
| Mini | 1.75 × 2.5 | 525 × 750 | 1050 × 1500 |

Most print shops want 300 dpi minimum plus a 1/8 in bleed. Design at the final
size, keep anything that must survive the cut inside the **Safe zone**, and
export at 1× with **Bleed** set to 3 mm: the card's own edges are mirrored out
to make the bleed (see [`PRINT.md`](PRINT.md#bleed-for-a-print-shop)). Design at
1× and export at 2× if you want headroom.
