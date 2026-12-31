# TCG Forge

**A local, open-source trading card design studio that runs in your browser.**

TCG Forge is a card layout editor with the workflow of a real desktop app: a
launcher script starts a tiny local server, your browser becomes the workspace,
and every asset, template and project lives in ordinary folders on your disk.
No account, no cloud, no network connection required.

![The TCG Forge editor](docs/images/editor.png)

---

## Quick start

**Requirements:** Python 3.8 or newer and any modern browser. That is the whole
list — no npm install, no build step, no internet.

| Platform | Command |
| --- | --- |
| Windows | double-click **`run.bat`** |
| macOS / Linux | **`./run.sh`** |
| Any | `python launch.py` |

The launcher picks a free port (7870 by default), opens your browser and prints
the workspace path it is using. Press `Ctrl+C` in the terminal to stop it.

Useful flags:

```bash
python launch.py --port 8123          # choose a port
python launch.py --no-browser         # don't auto-open a browser
python launch.py --workspace ~/cards  # keep your work outside the repo
python launch.py --verbose            # log every request
```

> **Use the launcher, not the HTML file.** Modern browsers refuse to load ES
> modules from `file://` URLs, so double-clicking `web/index.html` will not
> start the app. The launcher exists precisely to serve those files locally —
> it still never touches the network. If the server stops while you are working,
> the app keeps running in the page and falls back to browser downloads for
> saving until you restart it.

---

## What it does

**Full layout control.** Everything on the card is a layer you can move, scale,
rotate, reorder, lock, hide, group and rename. Align layers to the card, to
each other or to a key layer that stays put, give several layers one layer's
width or height, and distribute them — a row of cost pips, a column of stat
icons — with equal gaps or a gap you type, measured from the key. Rulers and
guides you pull from them line things up across a whole set, and are saved
with the layout. Fill text and shapes with a colour, a gradient or a picture
tiled from your textures folder — a title in gold leaf, a plate in stone.
Copy one layer's style — fill, outline, shadow, font — and paste it onto
others. Mark a layer *Not printed* and it stays on screen while
you work — a print shop's template overlay, a sketch to trace — and out of
every export and sheet (see [`docs/LAYOUT.md`](docs/LAYOUT.md)). A picture
stretched past its own pixels is named before it prints soft, with how many
pixels per inch it will print at (see
[`docs/PRINT.md`](docs/PRINT.md#pictures-that-will-print-soft)). Nothing about
the layout is hard-coded to a particular game.

**Your own art.** Drop frames, backgrounds, icons, textures and fonts into the
workspace folders and they appear in the Asset Library with thumbnails. Click to
place, or drag straight onto the card. Files from anywhere on your computer can
be dragged onto the canvas too.

**Templates with named slots.** A template stores a complete layout plus a list
of fields. Load one and the right-hand **Card Fields** panel becomes a form:
type a name, paste rules text, choose artwork. Art dropped into a slot is scaled
to cover the slot and clipped to it, so swapping images never breaks the design.
Any layout you build can be saved as a template. A layer can follow a field,
too — a cost gem shown only when the card has a cost, a stats plate that
disappears from spells — so an empty spreadsheet cell removes the ornament as
well as the words. It can follow what a field *says* as well: a gold gem only
while the rarity reads "rare", a frame for each card type. A field can offer
its words as a list — Common, Uncommon, Rare — picked in Card Fields and the
card table rather than typed (see [`docs/TEMPLATES.md`](docs/TEMPLATES.md#choice-fields)).
And a text layer can number itself: give it a pattern like
`{n:3}/{total}` and every card shows its own place in the set — `007/060` —
through reordering, batch runs, exports and print sheets, with nothing typed by
hand.

**Real layer effects.** Solid, linear-gradient and radial-gradient fills;
strokes with dashed and dotted styles and stroke-behind-fill for crisp text;
drop shadows and coloured glows; see-through colours for any of them; all
sixteen canvas blend modes; opacity;
clipping to the card; corner radii; image crop and pan; brightness, contrast,
saturation, blur, grayscale, sepia and invert adjustments; and a colour for
any picture — dyed with its shading kept or painted over its shape — so one
grey frame or one icon serves every faction (see
[`docs/LAYOUT.md`](docs/LAYOUT.md#colouring-a-picture)).

**Typography that behaves.** Any `.ttf`/`.otf`/`.woff` in `assets/fonts` is
registered automatically and appears in the font list. Line height, letter
spacing, alignment, uppercase transform, and auto-fit that shrinks rules text
until it fits its box (and never grows past the size the template intended,
or shrinks below the smallest size you allow — words that still do not fit
are outlined, and named when you export every card; see
[`docs/TEMPLATES.md`](docs/TEMPLATES.md#text-that-does-not-fit)). Short
words can sit in the middle or at the bottom of their box instead of the top
(see [`docs/TEMPLATES.md`](docs/TEMPLATES.md#words-in-the-box)).
Text can arc, too — a title arched like a banner or a line curved under the
art, wrapped lines running parallel (see
[`docs/TEMPLATES.md`](docs/TEMPLATES.md#arced-text)). And words inside a
line can be bold or italic — `<b>Flying</b>`, `<i>(reminder text)</i>` —
typed into a field or a spreadsheet cell, or with **Ctrl+B / Ctrl+I** (see
[`docs/TEMPLATES.md`](docs/TEMPLATES.md#bold-and-italic-words)). A text layer
can be drawn as a **QR code** of its words instead — a link to a rules video,
a playtest form or the card's own page — and with a field slot every card
carries its own, filled from Card Fields or a spreadsheet column like any
other field (see [`docs/TEMPLATES.md`](docs/TEMPLATES.md#qr-codes)).

**Icons in the rules text.** Type `{gem}` or `{element-fire}` into a field, a
spreadsheet cell or the card itself, or pick from the **Icons** palette, and the
symbol sits in the line of text — wrapping, shrinking and printing with the
words around it. The icons come from a font built from the SVGs in
`assets/icons` by `tools/build_icon_font.py`, so your own symbols are one
command away. An icon takes the text's colour, or one of its own — a red
flame, a blue drop — set once on the layer for the whole set. See
[`docs/ICONS.md`](docs/ICONS.md).

**Print-ready output.** Card presets are sized in real inches at your chosen dpi
(Poker 2.5 × 3.5 in at 300 dpi = 750 × 1050 px). Export PNG or JPEG at 1× to 4×,
with optional transparency, saved straight into `workspace/exports`. Add a
print shop's **bleed** in millimetres and the card's own edges are mirrored out
to make it, so a card designed at its finished size goes to the printer as it
is. Safe-zone and bleed guides, your own guides and layers marked *Not
printed* are on-screen only and never appear in the export.

**Foil and spot gloss.** Mark a frame, a title or a set symbol **Foil** or
**Spot gloss** in Properties, and exporting writes the black-and-white mask
a print shop asks for beside each card — the finish as it is seen on that
card, cut where other layers lie over it, with the same size and bleed as
the card. See [`docs/FINISHES.md`](docs/FINISHES.md).

**Sheets you can actually cut.** **Print** (`Ctrl/⌘ + P`) lays the current card
or a whole rendered set onto A4, Letter, Legal, A3 or Tabloid at the cards' true
physical size, with crop marks or cut lines, margins, gaps and bleed (mirrored
from the card's edges, or taken from images that already carry it). Save as a
PDF — which carries a real page size, so "print at 100%" means something — or as
one PNG per page. For a print shop, **One card per page** writes the PDF most
print-on-demand services ask for: each page the card plus its bleed, no marks,
faces first and a shared back once (or each face followed by its back). See
[`docs/PRINT.md`](docs/PRINT.md#one-card-per-page).

**Two-sided cards.** The same dialog puts backs on the paper: **double-sided**
writes mirrored back pages so each back lands behind its own card when the
printer turns the sheet over, with a flip-edge setting and a millimetre shift to
absorb printer drift; **gutterfold** puts fronts and backs either side of a fold
on one page, for anyone without a duplex printer. One back for the whole set, or
one per card.

**Decks for virtual tables.** **Tabletop** lays the set out as the deck sheets
Tabletop Simulator and similar tables import — ten by seven at most, the
hidden-card slot kept, copies repeated, a back beside them — and lists the
numbers the table's import asks for. See [`docs/TABLETOP.md`](docs/TABLETOP.md).

**Pictures of the cards.** **Showcase** sets some of the project's cards out as
one picture — fanned as a hand for a rulebook, or in a row on a reflecting
floor for a set announcement — drawn exactly as they export, on a transparent
or coloured background. See [`docs/SHOWCASE.md`](docs/SHOWCASE.md).

**Whole sets from a spreadsheet.** Point the batch generator at a CSV or an
Excel workbook (any sheet of it), map the columns to slots once, and render the
set into `workspace/exports/` — with a preview, a progress log and a cancel
button. See [`docs/BATCH.md`](docs/BATCH.md).

**A whole set in one project.** A strip of cards under the canvas: every card
shares the layout and keeps its own words and artwork, so a set-wide change is
one edit. Add, duplicate, reorder and delete cards (and bring a deleted one
back), turn a spreadsheet — or a folder of pictures — into cards you can go on
editing, hand finished artwork to the cards it is named after, give each card
a number of copies, nudge or recolour a layer on one card without touching the
rest, move and zoom each card's picture in its art window, see at a glance
which cards have their own changes (and reset them), point every card at a
picture that was moved or renamed in one go, and export or print every card at
once. **Table…** shows every card's fields side by side, to change them in one
place; **Save as CSV** writes the whole set out as a spreadsheet; edit it
there and load it back, and the same cards are updated in place. In a big set,
the strip's **filter** finds cards by any field — `type:sorcery`, `"draw a
card"`, `#12`, `has:changes` — and Page Down steps through the matches. Each
card can carry **notes** that are never printed — playtest results, questions,
"needs new art" — and `has:notes` finds them. Exporting every card can also
write a **set list page** beside the images: the whole set, picture and words,
as one `index.html` to share — or draw again **only the cards the filter
shows**, each under its own number, into the same folder, and print just
those on a sheet. See
[`docs/CARDS.md`](docs/CARDS.md).

**Decks, not just sets.** A count column in the spreadsheet — `qty`, `copies`,
whatever you call it — makes a deck out of a set: four of this, one of that.
Each card is still rendered once, and the print sheet builder repeats it as many
times as the deck asks for.

![Six cards generated from one CSV](docs/images/sample-set.png)

**Built for keyboards.** Undo/redo, duplicate, copy/paste, nudge, distribute,
layer ordering, zoom, fit, and space-drag panning. Press `?` in the app for the full
list.

---

## The workspace

Everything you make lives in one folder tree that you can copy, back up, or
version-control:

```
workspace/
├── assets/
│   ├── frames/        card-sized frame overlays (PNG/SVG/WebP…)
│   ├── backgrounds/   full-card backgrounds
│   ├── icons/         mana symbols, element icons, set symbols
│   ├── art/           illustrations
│   ├── textures/      overlays: foil, grain, hatching
│   └── fonts/         .ttf / .otf / .woff / .woff2, and the icon font
├── templates/         reusable layouts (.json)
├── projects/          saved projects — one card or a whole set (.json)
├── batch/             spreadsheets for batch generation (.csv / .xlsx / .json)
└── exports/           rendered PNG / JPEG
```

Add files with the **Import files…** button, or just copy them into the folders
and press **⟳** in the Asset Library. Subfolders are supported and shown as
groups.

Projects reference images by path by default, which keeps project files small
and lets a whole folder be shared as a set. Tick **Embed images in project
file** if you would rather have one self-contained file per card.

Nothing is ever hard-deleted by the app: removing a workspace file through the
API moves it to `workspace/.trash/`. The one exception is
`workspace/.recovery/`, where the editor keeps a copy of unsaved work while
you edit and deletes it once the work is saved — if the browser crashes, the
next start offers that copy back. See [`docs/RECOVERY.md`](docs/RECOVERY.md).

---

## Building a card in five steps

1. **Templates → pick one** (or start from *Blank Starter*).
2. **Card Fields** — type the name, type line and rules text.
3. **Asset Library → Art** — click an illustration to drop it into the art slot.
4. **Layers / Properties** — nudge anything that needs nudging; add a glow, a
   gradient panel, a set symbol.
5. **Export** — choose 2× for a crisp print file. It lands in
   `workspace/exports`. Ready to print? **Print** (`Ctrl/⌘ + P`) turns it into a
   page of nine, with crop marks — and a page of backs to go behind them.

Making more than one card? **+ Card** in the strip under the canvas adds
another card to the same project, sharing the layout. Or fill a spreadsheet
and use **Batch**
(`Ctrl/⌘ + B`) — `workspace/batch/sample-set.csv` is a working example, and its
`qty` column turns those six cards into a playable eighteen when you print
them.

To make the layout reusable, give the text layers slot names in
*Properties → Typography → Field slot* and hit **Save current card as
template…**. Your slots become that template's form fields.

---

## Documentation

| Document | What is in it |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | How the app is put together, module by module |
| [`docs/TEMPLATES.md`](docs/TEMPLATES.md) | Template and project file format, slot system, QR codes |
| [`docs/LAYOUT.md`](docs/LAYOUT.md) | Aligning, matching sizes and distributing layers; texture fills; colouring a picture; rulers and guides; layers that are not printed |
| [`docs/CARDS.md`](docs/CARDS.md) | Multi-card projects: one layout, a list of cards |
| [`docs/BATCH.md`](docs/BATCH.md) | Generating a whole set from a spreadsheet |
| [`docs/PRINT.md`](docs/PRINT.md) | Laying cards out on a printable page |
| [`docs/FINISHES.md`](docs/FINISHES.md) | Foil and spot gloss: the masks a print shop needs |
| [`docs/TABLETOP.md`](docs/TABLETOP.md) | Deck sheets for Tabletop Simulator and similar tables |
| [`docs/SHOWCASE.md`](docs/SHOWCASE.md) | A picture of some cards, fanned as a hand or in a row |
| [`docs/ICONS.md`](docs/ICONS.md) | Icons in rules text, and building an icon font |
| [`docs/RECOVERY.md`](docs/RECOVERY.md) | Unsaved work kept through a crash, and getting it back |
| [`docs/API.md`](docs/API.md) | The local HTTP API exposed by `launch.py` |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What is planned next, and where help is welcome |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Development setup and code conventions |

---

## Design principles

1. **Local first.** The app must work with the network cable unplugged, forever.
   Dependencies are vendored, never fetched from a CDN.
2. **Plain files.** Templates and projects are readable JSON; assets are normal
   images in normal folders. Nothing is locked in a database.
3. **No build step.** The front end is plain ES modules. Edit a file, reload the
   page, see the change. That keeps the contribution barrier at zero.
4. **The editor is generic.** Nothing in the core knows what "mana cost" means.
   Games are described by templates and assets, not by code.

---

## Tech

- **Fabric.js 6** (vendored in `web/vendor/`, MIT) for canvas objects
- **Vanilla ES modules** — no framework, no bundler, no transpiler
- **Python standard library** for the launcher and file API — no pip install

CI runs static checks plus a headless browser smoke test on every push. Run the
same suite locally with the app running:

```bash
npm i playwright && npx playwright install chromium
node tools/smoke_test.mjs
```

---

## Privacy

TCG Forge makes no outbound requests. The server binds to `127.0.0.1` only, so
it is not reachable from other machines on your network unless you deliberately
pass `--host 0.0.0.0`. Even then it answers only to an IP address, this
computer's own name, and any name you add with `--allow-host cards.lan`. There
is no telemetry of any kind.

Binding to loopback is not by itself enough to keep a local server private —
any web page you have open can send requests to `127.0.0.1`. The API therefore
refuses requests carrying a foreign `Origin`, or a `Host` it does not answer to,
so a website cannot read or rewrite your workspace while TCG Forge is running.
Nothing changes for curl or scripts, which send no `Origin` at all.

---

## Licence

MIT — see [`LICENSE`](LICENSE). The bundled sample assets and starter templates
are released under the same terms; use them in commercial projects freely.

Fabric.js is MIT licensed; its notice is kept in `web/vendor/fabric.LICENSE`.
