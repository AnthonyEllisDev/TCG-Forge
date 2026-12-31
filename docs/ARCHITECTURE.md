# Architecture

TCG Forge is deliberately boring under the hood: a static front end talking to a
small file server. There is no build step, no framework and no transpiler, so
anything you read here is exactly what runs.

```
                       ┌──────────────────────────────┐
 run.sh / run.bat ───▶ │  launch.py                   │
                       │  · serves web/ on 127.0.0.1  │
                       │  · REST API over workspace/  │
                       └──────────────┬───────────────┘
                                      │ fetch()
                       ┌──────────────▼───────────────┐
                       │  browser (the whole UI)      │
                       │  · Fabric.js canvas          │
                       │  · ES modules, no bundler    │
                       └──────────────────────────────┘
```

## Back end — `launch.py`

Python 3.8+, standard library only. It serves `web/` statically, streams
workspace files under `/files/…`, and exposes the JSON API documented in
[`API.md`](API.md).

Safety rules it enforces:

- every path is resolved against the workspace root and rejected if it escapes
- uploads are capped at 64 MB and must be base64 data URLs
- deletes are moves into `workspace/.trash/<date>/`, except `POST /api/forget`,
  which removes only a kept copy of unsaved work directly inside
  `workspace/.recovery/`
- the socket binds to `127.0.0.1` unless `--host` says otherwise
- requests carrying a foreign `Origin`, or a `Host` this server does not answer
  to, are refused — see below

**Loopback is not a security boundary.** Any page you visit can `POST` to
`127.0.0.1`, and a form-style content type needs no CORS preflight, so a server
that simply trusts local connections hands the whole workspace to whichever
website you happen to have open. Two checks close that:

- **`Origin`** must match the host the request was sent to. Absent is fine —
  curl, CI and plain navigation send none — but a foreign one is refused.
- **`Host`** must be a name this server answers to. Without it, an attacker can
  point their own DNS record at `127.0.0.1`, making their page same-origin with
  yours. Binding to something other than loopback with `--host` is a deliberate
  choice to serve the network, so the server then also answers to any IP
  address (an address cannot be rebound — only a name can), to this
  computer's own name (`hostname`, `hostname.local`) and to every
  `--allow-host` name. Any other name is still refused.

A refused request is answered `403` and the connection is closed, because its
body was never read and the socket can no longer be trusted to start at a
request line. `HEAD` answers to the same checks. Nothing sends
`Access-Control-Allow-Origin`.

Workspace files under `/files/` are served with `Content-Security-Policy:
sandbox`. They are pictures, fonts and data to the app, which is unaffected;
but an SVG from an asset pack can carry a script, and opened on its own it
would otherwise run as this origin and could call the API.

If the API is unreachable — the server was stopped, or the page was opened some
other way — `core/api.js` detects it at startup and the app degrades instead of
breaking: the status pill turns red, saving becomes a browser download, and the
asset library only holds files imported during that session.

Note that the launcher is required to *start* the app: browsers refuse to load
ES modules from `file://` URLs, so `web/index.html` cannot be opened directly.

## Front end

```
web/
├── index.html          markup for every panel; ids are the contract with the JS
├── css/
│   ├── theme.css       design tokens + form controls  ← restyle here
│   └── app.css         layout and components
├── vendor/fabric.min.js
└── js/
    ├── main.js         bootstrap and start-up order
    ├── util/
    │   ├── dom.js      $, el(), colour and file helpers
    │   └── bus.js      pub/sub + the canonical event-name list
    ├── core/
    │   ├── api.js      backend client, online/offline detection
    │   ├── state.js    card geometry, current project, persisted settings
    │   ├── objects.js  object factories + the custom props we persist
    │   ├── editor.js   the Fabric canvas: zoom, snapping, guides, ordering, clipboard
    │   ├── guides.js   the card's own guides: what a valid list and a file hold
    │   ├── history.js  undo/redo snapshots
    │   ├── layerStyle.js copy style, paste style: a layer's look as plain JSON
    │   ├── effects.js  fills, strokes, shadows, filters, crop
    │   ├── assets.js   asset index and font registration
    │   ├── icons.js    icons in text: reads icon fonts, {name} tokens
    │   ├── arc.js      arced text: the angle, its curve, and Fabric's text-on-path
    │   ├── textPlace.js words placed at the top, middle or bottom of their box
    │   ├── texture.js  a picture tiled through a layer's fill, drawn in place of it
    │   ├── qr.js       QR codes worked out from text (byte mode, every version and level)
    │   ├── qrLayer.js  a text layer drawn as a QR code of its words
    │   ├── markup.js   <b>/<i> tags in text: bold and italic words, drawn not stored
    │   ├── templates.js template load/save and the slot system
    │   ├── cards.js    multi-card projects: the card list and switching
    │   ├── fileNames.js card names made from picture file names
    │   ├── setList.js  the set list page written beside an export of every card
    │   ├── batch.js    spreadsheet parsing and set rendering
    │   ├── workbook.js .xlsx sheets read as rows of cell text
    │   ├── printSheet.js page geometry and sheet composition
    │   ├── bleed.js    bleed made by mirroring a rendered card's edges
    │   ├── finish.js   foil and spot gloss: a rendered finish turned into a print mask
    │   ├── tabletop.js deck sheets for virtual tabletops
    │   ├── showcase.js a picture of some cards, fanned or in a row
    │   ├── pdf.js      a small one-JPEG-per-page PDF writer
    │   ├── project.js  serialise, save, open, export
    │   └── recovery.js copies of unsaved work in workspace/.recovery
    └── ui/
        ├── panels.js      collapsing panels, dock splitters
        ├── toolbar.js     top bar, card setup, view toolbar, status bar
        ├── layers.js      layer list, drag reorder, rename, lock, hide
        ├── properties.js  the contextual property inspector
        ├── assetPanel.js  thumbnail browser, click-to-place, drag & drop
        ├── templatePanel.js
        ├── fieldsPanel.js the form view of a template
        ├── iconPalette.js the icon palette, and {name} typed into a box
        ├── iconColours.js Properties → Icon colours, per text layer
        ├── batchPanel.js  the batch generator dialog
        ├── printPanel.js  the print sheet dialog
        ├── tabletopPanel.js the tabletop deck sheet dialog
        ├── showcasePanel.js the showcase picture dialog
        ├── missingPanel.js  missing card pictures, and relinking them
        ├── cardStrip.js   the card list under the canvas
        ├── picturesPanel.js cards from pictures, and pictures for cards
        ├── cardTable.js   Table…, every card's fields side by side
        ├── shortcuts.js   keyboard map
        ├── rulers.js      rulers, guide marks, Card Setup → Guides
        ├── recoveryPanel.js the status bar's offer of work kept by a closed session
        ├── finishPreview.js Properties → Masks…, the card on screen's finish masks
        └── dialogs.js     modal + toasts
```

### Rules of the layout

**UI modules never touch Fabric directly.** They call `editor.*` and listen on
the bus. That is what keeps it possible to change the canvas library, or add a
second view of the same document, without rewriting panels.

**The bus is the only cross-module channel.** Event names live in
`util/bus.js`; if you add one, add it there so the list stays readable.

| Event | Meaning |
| --- | --- |
| `editor:selection` | selection changed (payload: array of objects) |
| `editor:objects` | the layer list changed |
| `editor:modified` | something dirtied the project (drives history + autosave dot) |
| `editor:card` | card size, dpi, radius or background changed |
| `editor:zoom` | zoom level changed |
| `history:changed` | undo/redo availability |
| `assets:changed` / `fonts:changed` | library rescanned |
| `icons:changed` | an icon font was read; payload is the icon list |
| `templates:applied` | a template was loaded |
| `project:changed` | project name / path / dirty flag |
| `project:cards` | the card list changed, or another card is on screen |
| `ui:status` | backend went online or offline |

**State lives in one place.** `core/state.js` holds the card geometry, the
current project and the persisted UI settings (localStorage). Fabric owns the
layers themselves; we do not keep a second copy of them.

### Custom properties

Fabric serialises its own properties. TCG Forge adds a small set, listed in
`core/objects.js` as `CUSTOM_PROPS`, and passes that list to
`canvas.toObject()` so they round-trip through save/load:

| Property | Purpose |
| --- | --- |
| `tcgName` | label in the Layers panel |
| `tcgKind` | `frame`, `art`, `icon`, `background`, `text`, `shape`, `group` |
| `tcgSlot` | template field this layer is bound to |
| `tcgAsset` | workspace-relative source path for an image |
| `tcgArtBox` | the art window an image was fitted into |
| `tcgAutoFit`, `tcgFitHeight`, `tcgFitSize` | auto-shrinking text |
| `tcgFitMin` | the smallest size auto-fit may shrink a layer to (6 px when absent); words that do not fit at it are reported, not shrunk further |
| `tcgVAlign` | on an auto-fitted text box: `"middle"` or `"bottom"` places its words in the box (absent is the top) |
| `tcgTexture` | on a text or shape layer: `{path, scale}` (and `data` when images are embedded) — a picture tiled through the fill, drawn in place of it |
| `tcgUppercase` | force uppercase on field updates |
| `tcgClip` | clip this layer to the card rectangle |
| `tcgCardClip` | marks the clipPath `tcgClip` installed, so it can be removed again |
| `tcgChoices` | on a slot's text layer: the words Card Fields and the card table offer for that field, as a list of strings |
| `tcgShowIf` | a slot name (`"cost"`, or `"!cost"` for the reverse): the layer is shown only while that slot is filled; `"rarity=rare"` (or `"!rarity=rare"`) compares the slot's words with a value instead |
| `tcgNumbering` | a pattern (`"{n:3}/{total}"`): the text layer's text is written from the card's place in its set |
| `tcgIconColors` | on a text layer: a colour per icon name (`{"gem": "#3fa0ff"}`, `"*"` for every other icon), applied as the text is drawn |
| `tcgArc` | on a text box: degrees of circle its width spans (positive arches, negative smiles); the curve is made from it, never saved |
| `tcgFinish` | a print finish, `"foil"` or `"gloss"`: the layer is drawn into that finish's mask when cards are exported |
| `tcgNoPrint` | `true`: the layer is drawn while editing and left out of every picture of the card |
| `tcgPlaceholder` | on art placed in a slot: the serialised layer it replaced, so the slot can be emptied again |
| `tcgArtLook` | on the box a slot shows while a card has no art: how the layout styles the art itself, for the next picture placed there |
| `tcgBase` | on a layer the card on screen has changed for itself: the layout's own values for what it changed. In undo snapshots only — saved files never carry it |
| `_baseWidth`, `_baseHeight` | natural image size, used by the crop sliders |

> One gotcha worth knowing: serialised Fabric objects use capitalised type names
> (`"Image"`, `"Textbox"`) while live instances report lower case (`"image"`).
> Code that walks raw JSON compares case-insensitively — and walks into groups:
> `forEachImageJSON()` in `core/objects.js` is the one way to visit every image
> in saved canvas JSON, so a grouped image is relinked and embedded like any
> other.

> A second one: this list is passed down into an object's `clipPath` as well, so
> a marker parked there survives. It is **not** passed into a `fill`, so nothing
> can be stored on a `Gradient` — `effects.js` reads a gradient's angle back out
> of its coordinates instead of keeping a copy.

A colour's transparency lives in the colour string itself (`rgba(…)`, hex when
solid): `effects.alphaOf()` and `withAlpha()` read and write it, and the
setters (`editSolidFill`, `editGradient`, `setStroke`, `editShadow`) take a
colour and an alpha separately and keep whichever was not given.

### Rendering and coordinates

Objects are positioned in **card coordinates** (0,0 to width,height at the
card's pixel size). Zoom is applied with `canvas.setZoom()` plus a matching
`setDimensions()`, so nothing has to be rescaled when the view changes and
exports are always computed from the true card size.

Rounded card corners are a canvas-level `clipPath`, which means they clip the
background too and survive export.

An icon in text (`docs/ICONS.md`) is a Private Use Area character drawn by
font fallback: `core/icons.js` wraps Fabric's `_getFontDeclaration()` so every
text run's CSS font lists the icon fonts after the layer's own, and Fabric's
width measurements go through the same declaration. When an icon font arrives,
`editor.remeasureText()` clears Fabric's width cache and re-fits every text
layer. `{name}` tokens are turned into characters on the way in —
`setFieldText()` (Card Fields, batch rows, card switches), the Properties text
box, and the end of on-canvas editing — so the text always holds the
character, never the token. Icon colours (`tcgIconColors`) are drawn the same
way, without touching the text: `getCompleteStyleDeclaration()` is wrapped to
give an icon character its layer's colour — only while `_renderChars()` is
drawing, because Fabric's copy and text drag ask the same question and would
write the colour into the pasted characters' own styles — and
`isEmptyStyles()` (on every class that owns it: Textbox's own and the parent
FabricText and IText inherit) to stop Fabric drawing a line holding one in a
single call. `editor.setIconColour()` sets one and marks the layer's cached
drawing stale.

Arced text (`tcgArc`, `docs/TEMPLATES.md#arced-text`) uses Fabric's own text
on a path, with the path derived rather than stored. `core/arc.js` wraps
`Textbox.prototype.initDimensions()`: after Fabric has wrapped the words to
the box's width it builds a circular arc whose chord is that width
(`arcGeometry()`), sets it as the layer's `path` (marked `tcgArcPath`), and
makes the box `calcTextHeight() + sag` tall so its bounds hold the bend. Every
path that changes a text box's width or words already ends in
`initDimensions()`, so a resize, a per-card width, auto-fit, a batch row or a
card switch re-bend the text without knowing about arcs. Fabric lays every
line of a path text on the same curve, so `_measureLine()` is wrapped to move
each wrapped line off the curve along its normal by its place in the block;
`toObject()` drops the derived `path` so a file holds only the angle.
`textHeightOf()` (height less the bend) is what `autoFitText()` and the
Properties Height box measure. `editor.setTextArc()` keeps the line the words
were on in place: the ends of an arch stay put and its middle rises — scaled
by the layer's `scaleY` (and the other way when flipped), and on a layer the
card changes for itself (`tcgBase`) the layout's own place is moved by the
layout's own bend too, since the arc is layout. A justified arc is laid out
by `arc.js` itself (`justifyOnArc()`): Fabric places path text by left,
centre or right and only widens spaces afterwards, which left it drawn
left-aligned.

Words placed in their box (`tcgVAlign`, 0.42.0,
`docs/TEMPLATES.md#words-in-the-box`) follow the arc's pattern: only the
word is saved. `core/textPlace.js` wraps `initDimensions()` after `arc.js`
(it is imported after it) and, for an auto-fitted, unarced box whose words
are shorter than `tcgFitHeight`, adds the spare height to the box as
`_placeRoom`; `_getTopOffset()` moves the words down by half of it or all of
it. Fabric draws the lines, background, decorations, caret and selection
from that offset and hit-tests the pointer against it, so editing on the
canvas needs nothing more. `textHeightOf()` subtracts `_placeRoom` as well
as the bend, so auto-fit, overflow reporting and the Properties Height box
measure the words. `editor.setTextPlace()` sets it;
`editor.measureText()` re-measures after a box setting changes (auto-fit
turned off drops the room). It is layout: not an override key, not pasted
by *Paste style* (the auto-fit box never is). Anything that keeps the words
where they are while the room comes or goes moves the box by the change in
`wordsDrop()` (how far the words' middle sits below the box's): arcing does,
for the card's own copy and for the layout's place.

A picture's colour (0.49.0, `docs/LAYOUT.md#colouring-a-picture`) is an image
filter like brightness, so it needs no property of its own: `core/effects.js`
defines a `Tint` filter (`mode` `dye` or `paint`, `color`, `alpha` = the
amount) on Fabric's `BaseFilter`, with a WebGL shader and a 2D path that give
the same pixels, and registers it in `fabric.classRegistry` so a saved
project's `{"type": "Tint", …}` comes back as one. Fabric's own `BlendColor`
was not enough: its multiply darkens by the amount instead of fading towards
the picture. `filterValues()` reads it as `tint: {mode, color, amount}` and
`applyFilters()` adds it after the colour adjustments and before blur, so
everything that already carries a picture's adjustments — slot art
(`pictureLook`), *Copy style*, saves and templates — carries the colour too.

QR codes (`tcgQr`, 0.48.0, `docs/TEMPLATES.md#qr-codes`) are a way of drawing
a text layer, so the slot system carries them untouched: the words are the
card value, and only the error correction level is layout. `core/qr.js` is a
pure encoder with no imports (byte mode over UTF-8, versions 1–40, the
standard's block tables, Reed–Solomon over GF(256), and the mask with the
lowest penalty), checked in the suite against codes from an independent
implementation. `core/qrLayer.js` wraps `Textbox.prototype.initDimensions()`
after `textPlace.js` (it imports it first): a code keeps the width it was
given — a link is one long word, which would widen a text box — and is as
tall as it is wide. It wraps `_render()` to draw the modules (one path, so
neighbouring modules leave no seams) inside a four-module margin, over the
background Fabric already paints from `backgroundColor`. The code is kept on
the layer (`_qrCode`, keyed by level and words) and never serialised.
`autoFitText()` leaves a code alone, `textOverflows()` answers
`qrTooLong()` for it, so overflow outlines, Card Fields and export reports
need nothing new, and `applyNumbering()` keeps it uneditable on the canvas.
`editor.setQrCode()` gives a code turned on a white background, black modules
if its colour is light and at most 30 % of the card's shorter side.

Texture fills (`tcgTexture`, 0.43.0, `docs/LAYOUT.md#texture-fills`) are drawn,
not stored in the fill. `core/texture.js` wraps
`FabricObject.prototype.render()`: for a layer whose texture has loaded it
swaps `fill` for a `fabric.Pattern` of the picture for the length of the draw
and puts the fill back, so everything that reads `fill` outside drawing —
Properties, a card's own colour, copy style, finish masks — sees the colour,
and the colour is what is drawn while the picture is missing. The size is set
on the browser's own `CanvasPattern` (`setTransform`) rather than as Fabric's
`patternTransform`, which on text makes Fabric paint the whole box into a new
canvas for every character. Pictures are loaded once per source into a canvas
kept at twice their size (up to 1024 px), so an export at twice the card's
size draws a drawn texture crisp. `editor.loadJSON()` awaits
`texturesReady()` for every layer it loaded, so a project, a template, an undo
step, a batch row and a card render are drawn with their textures from the
first picture; a texture that fails is passed over. Properties loads the
picture before calling `editor.setTexture()`. Saving with *Embed images* adds
the picture to `tcgTexture` as `data`; saving without it, and saving a
template, drops `data` wherever there is a path (`dropTextureCopies()`), as
images go back to their paths. Both walkers (`texturesIn()`, `texturedJSON()`)
also go into a placed picture's `tcgPlaceholder`, the box it will put back,
and `clearFieldImage()` waits for that box's texture before showing it;
`texturedJSON()` gives the file its own copy of the placeholder first, because
serialising hands over the live layer's object and the savers rewrite what it
returns.

**Bold and italic words** (`<b>…</b>`, `<i>…</i>`, 0.25.0,
`docs/TEMPLATES.md#bold-and-italic-words`) follow the icon colours' pattern:
the tags stay in the text and `core/markup.js` reads them at measure and draw
time rather than storing Fabric character styles, which are keyed by position
and wiped by every `set('text')`. `markupKinds()` gives every grapheme of the
typed lines a kind (plain, bold, italic, tag), cached per text on the layer.
`getCompleteStyleDeclaration()` is wrapped to add `fontWeight`/`fontStyle`
(and to give a tag no colour) — for measuring as well as drawing, so wrapping
and auto-fit see bold words at their bold width — except inside
`getSelectionStyles()`, where Fabric's copy would stamp the style into the
pasted characters. A Textbox names wrapped lines except while wrapping, so
the lookup maps through `_styleMap` exactly as Fabric's own
`_getStyleDeclaration()` does. `_getGraphemeBox()` gives a tag zero width
(letter spacing included), and `isEmptyStyles()` answers false for a line
with tags, or Fabric would draw it in one plain call. `cards.js` strips the
tags (`plainText()`) for strip labels and the filter, and so do batch file
names (`fillPattern()`) and the Layers panel's name for an unnamed text layer
(`labelOf()`, 0.26.0).

Everything that writes into a text box for the user — Ctrl+B / I, the icon
palette and a typed `{name}` (`ui/iconPalette.js`) — goes through
`replaceRange()`, which selects the range and uses the browser's
`insertText` editing command. A value set from script never reaches the
box's undo list and empties it, and the editor leaves Ctrl+Z in a text box to
the box, so before 0.26.0 nothing could be undone there after one of these.
`expandTyped()` takes the `input` event and leaves an undo or redo alone, or
undoing an icon back to its `{name}` would expand it again at once.

Smart guides, the safe zone, the bleed guide and the user's own guides are
painted in an `after:render` hook straight onto the canvas context. An
`exporting` flag suppresses them while `toDataURL()` runs, so guides never end
up in the output. `handleMoving()` calls `setCoords()` on the moving layer
before measuring it: Fabric moves the layer without refreshing its corners, so
the box was one mouse event behind and every snap landed off its target by the
last step (fixed in 0.23.0).

**Rulers and guides** (0.23.0). The user's guides are layout, so they live on
`state.card.guides` — `{x: [...], y: [...]}`, card pixels, `x` the vertical
ones — and ride along wherever the card does: undo snapshots, batch
snapshots, `replaceCard()`'s fallback. `core/guides.js` holds the pure part:
`cleanGuides(raw, card)` (finite numbers inside the card, a tenth of a pixel,
at most 64 per axis; a file without guides gives empty lists) and
`cardForFile(card)`, which drops `guides` when there are none so files without
guides are unchanged. Every place that `Object.assign`s a card from a file or a
snapshot sets `state.card.guides = cleanGuides(...)` straight after — a file
without the key would otherwise keep the previous project's guides — and
`newProject()` starts with none; `setCard()` drops guides a smaller size leaves
outside. The editor changes them only by replacing the list
(`addGuide`, `moveGuide`, `removeGuide`, `removeAllGuides`, all through
`setGuides()`: render, `EVT.GUIDES`, `touch()`), because the card is copied
shallowly everywhere. `guideDraft` is a guide being dragged (drawn, not yet
placed; `replaces` hides the one being moved); `snapGuide(axis, at)` snaps it
to the card's edges, centre and safe zone and to layers' edges and centres.
`handleMoving()` adds the guides to its targets. `guidesShown()` is
`state.settings.rulers`; hidden guides are neither drawn nor snapped to.
`ui/rulers.js` draws two canvases laid over the work area's edges (not inside
its scroll), mapping card pixels through the lower canvas element's client
rect; pointer capture on the ruler carries a drag over the card. The top
ruler pulls horizontal guides and carries the vertical guides' marks, the
left one the other way round; a drop past the card's end by 8 screen px
removes, a new guide dropped on its own ruler is not added. Card Setup's
`#guideList` rows (`#guideAt_<axis>_<i>`, `[data-guide-remove]`) are rebuilt
only when the counts change, so typing (committed on `input`) keeps focus.
Ctrl+; and `#showRulers` go through `showRulers()`.

Anything that arranges layers works from `getBoundingRect()`, which is in card
coordinates, rather than from `left`/`top`: a member of a multi-layer selection
keeps those relative to the selection's centre — and in the selection's own
scale and angle, which the user can change with its handles. `align()` and
`nudge()` only add deltas, so they can stay inside the selection, but a delta
in card pixels is turned into the selection's space first (`moveBy()`, through
the inverse of `group.calcTransformMatrix()`); `matchSize()` drops the
selection before it measures anything. A size the Properties boxes show
includes the layer's stroke, which a uniform stroke does not scale with, so
`scaleToShow(obj, axis, size)` solves for the scale from two samples rather
than dividing by `width` (0.21.0). They, `distribute()` and
`remove()` all leave locked layers alone: a locked layer can still be picked
from the Layers panel, so the lock is honoured by the commands, not only by the
canvas. `distribute()` measures every
layer first, then drops the selection (`memberSelection()`), moves each layer
so the gaps between neighbouring bounding boxes are equal — the first layer
stays, the last ends at the furthest edge — and selects them again so the
selection box is drawn around where they now are. It needs three layers and
returns `false` without moving anything below that.

**The key layer** (0.20.0). Fabric keeps a multi-selection's members in
stacking order (or in the order handed to `ActiveSelection`), which says
nothing about which layer the user meant to line the rest up with. The editor
keeps its own `picked` list from the selection events (`notePicks()`: a single
selection starts the list, layers added later are appended) and `keyChoice`,
a member chosen in Properties (`setKeyLayer()`). `keyLayer()` is that choice,
else the first picked member, else the first member; `null` below two layers.
`select()` and `memberSelection()` carry both across the drop-and-reselect
that `distribute()`, `align()` and `matchSize()` do — `discardActiveObject()`
fires `selection:cleared`, which would otherwise reset the order. The key is
outlined in `drawGuides()` (so never in an export). `align(mode, {to})` reads
`to` from `state.settings.alignTo` — `selection` (their own bounds, as before),
`key` (the key's bounding rect; the key does not move) or `card` — and
reselects afterwards so the selection box follows. `matchSize('width' |
'height' | 'both')` gives every unlocked member the key's `getScaledWidth()` /
`getScaledHeight()`: `scaleX`/`scaleY` (then `bakeScale()` for boxes and
triangles), a text box's `width` only (then `autoFitText()`), each layer's
top-left corner kept; it returns `{changed, skipped}` or `false`. Properties
shows `#pSeveral` (`#pKey`, `#pAlignTo`, `#pMatchW`/`#pMatchH`/`#pMatchBoth`)
for a multi-selection; the view toolbar had no room.

**Spacing by a typed gap** (0.21.0) is `distribute(axis, {gap})`. With a
finite `gap` it needs two layers, not three: the members are sorted by start
edge, the key layer keeps its place (a locked key is measured but never moved;
other locked layers are left out), and each start edge is computed outwards
from the key — those before it close up to it, those after it follow — so
every neighbouring pair is exactly `gap` apart. Without `gap` it is the equal
share as before. Properties' `#pGap`, `#pSpaceH` and `#pSpaceV` sit in
`#pSeveral`; the gap is `state.settings.spaceGap`.

### History

`core/history.js` snapshots `{card, canvas}` as a JSON string on a debounced
`editor:modified`, capped at 80 steps. Undo and redo take any snapshot still
waiting out the debounce first, so an edit made a moment before Ctrl+Z is the
one that is undone. Restoring a step awaits its images, so steps queue one
behind another rather than loading over each other, and a step is refused while
something else holds the history lock (a card switch, a batch run). Restoring re-applies the card geometry
and calls `canvas.loadFromJSON`. Snapshots are strings so no live object can be
mutated out from under a step. A module can keep its own state in every step
with `history.keep(name, {read, write})` (0.20.0): `cards.js` keeps
`unresolved` there, so undoing art placed over a missing picture brings the
picture's path back with the placeholder.

### Unsaved work kept

`core/recovery.js` (0.29.0) keeps a copy of unsaved work in
`workspace/.recovery/<tab>.json`, one file per tab so two tabs never write
over each other. A one-second timer writes once `state.revision` has been
still for two seconds (or fifteen seconds after the first unrecorded edit),
and only while `state.dirty` — so the copy is whatever `serializeProject()`
would save, wrapped as `{format: "tcgforge.recovery", savedAt, path,
project}`. It is skipped while a batch, export or print run holds the
canvas, a card switch is drawing or an undo step is loading, since the
canvas is then not the user's card. The copy goes as soon as the project
is clean again (`EVT.PROJECT` with `state.dirty` false: a save, New, Open),
through `POST /api/forget`, the one delete that bypasses the trash and the
only one confined to that folder.

At start-up, after the starter template, `ui/recoveryPanel.js` lists the
copies other tabs left and shows a status-bar button rather than a dialog —
a second tab opened beside a working one sees that tab's copy too, and must
not be stopped at the door. `restoreCopy()` goes through
`openProjectData()` with the original `path`, marks the project dirty,
writes this tab's own copy at once (`keepCopy()`) and only then forgets the
copy it came from — which stays if the new one could not be written, so the
work is never only in the page (0.30.0). The copy is never written to the
project file itself.

### Card notes

A card record may carry `notes` (0.31.0): a string that nothing draws.
`cards.notesOf()` reads it (absent, non-string or only spaces → `''`, cut at
`MAX_NOTES`), `setCardNotes(index, text)` sets it, dirties the project and
emits `EVT.CARDS`, like `setCardQty()`. `serializeCards()` writes it only
when there are some; `loadCards()` takes it back; `addCard({copy})` copies
it. `cardsTable()` adds a `_notes` column (`NOTES_COLUMN`), and `addRows()`
reads it back — a row whose table has the column sets or clears the notes, a
row without it leaves them. `parseFilter()` turns `has:notes` into `{has:
'notes'}` and `notes:words` into `{notes: true, text}` unless a slot has
that name; `cardMatches()` takes the notes as a fifth argument, and plain
words search them as well as the fields. Card Fields' `#cardNotes` box
writes on every `input` and remembers which card's notes it shows, so a
switch while it has focus redraws it rather than writing the old card's
words onto the new card. The strip marks a tile `.tile-notes` and puts the
start of the notes in its tooltip. No canvas, render, batch row or
recovery path needed a change: recovery copies are `serializeProject()`.

### Print finish masks

A layer carrying `tcgFinish` (0.30.0) is written into a black-and-white
mask beside each exported card. `editor.finishLayersURL(finish)` draws the
card with every shown layer below the first finish layer hidden, the
finish's own layers at full opacity without shadows, and every shown layer
above one set to `destination-out`, on a transparent background — so the
picture is the finish as it is seen, cut by whatever covers it. Objects are
put back in a `finally`. `core/finish.js` turns that picture into the mask
(alpha ≥ 128 → black, else white) and names it; `project.renderFinishMasks()`
pairs the two with `bleed.js`, so a mask has the card's size and bleed.
`exportImage()` and `runBatch()` write them when asked (`finishMasks`), the
batch run per row after conditions and card changes are applied — a card
none of whose finish layers is shown gets none. Masks of a folder of cards
go to `<folder>-masks`, because the print and tabletop dialogs take every
picture in a folder.

### Batch rendering

`core/batch.js` is deliberately thin: it snapshots the canvas, and for each
spreadsheet row restores that snapshot, writes values into slots via the same
`setFieldText` / `setFieldImage` the Card Fields panel uses, renders, and saves.
Restoring per row is what stops state (auto-fit font sizes, swapped art) leaking
from one card into the next, and the snapshot is restored again in a `finally`
so a failed row can never leave the user's canvas in a half-edited state.
History is locked for the duration, so a 200-card run does not flood undo.

Every source becomes rows of strings before anything else sees it:
`parseTable()` (CSV/TSV) and an `.xlsx` sheet both end in
`tableFromRecords()`, which names the columns from the first row that is not
blank, drops blank rows and trims every cell — so a workbook maps and renders
exactly as the same sheet saved as CSV. `core/workbook.js` (0.47.0) has no
imports: it finds the zip's central directory, inflates the parts it needs
with the browser's `DecompressionStream('deflate-raw')` (refusing any part
that grows past its declared size or 64 MB), and reads the workbook,
relationships, shared strings and each worksheet with `DOMParser`, matching
elements by local name so that no namespace address appears in `web/`. A
cell is read as it was last shown — a formula's saved `<v>`, booleans as
`TRUE`/`FALSE`, numbers in their shortest form, Excel's `_xHHHH_` escapes
undone — and a formula without a saved value is counted (`unsaved`) so the
batch dialog can say so. The dialog keeps the parsed workbook, not the file,
so choosing another sheet needs no second read; a workspace workbook is
fetched as bytes through `/files/`, since `/api/read` returns text.

Conditional layers need nothing from the batch renderer either.
`editor.applyConditions()` shows or hides every layer carrying a `tcgShowIf` by
whether its slot holds anything — or, for a `slot=value` rule (0.27.0),
whether its words are that value, compared by `conditionText()` (tags and
icons as typed, case and spacing ignored) — and `editor.touch()` calls it on
every change —
so the `setFieldText` a row goes through has already settled the ornaments by
the time the card is rendered, and the snapshot restore puts them back after.

Text that does not fit is read the same way (0.28.0). `autoFitText()` stops
at `fitFloor(obj)` — `tcgFitMin`, or 6 px — and `textOverflows(obj)` (both
private to `editor.js`) is true
when a fitted layer's words are still taller than `tcgFitHeight`, which
auto-fit only leaves at its floor. `editor.overflowing()` lists the shown
layers for which that holds, from the canvas as it stands, so nothing is
stored: `runBatch()` asks it after each row's `prepare` and returns the rows
in `overflow` (`{index, name, layers}`, also passed to `onProgress`), the
canvas outlines them in the `after:render` hook (skipped while exporting),
and Card Fields names them for the card on screen.

Card numbering works the same way from the other side. `editor.applyNumbering()`
rewrites every text layer carrying a `tcgNumbering` pattern from
`editor.cardNumber()`, and runs from `touch()`, at the end of `loadJSON()` and
on every `project:cards` event (a card added, deleted, moved or switched to).
`cardNumber()` is the project's active card and list length, unless a run has
set `editor.setNumberContext({n, total})`: `runBatch()` sets it to the row
before each row's snapshot restore, `renderRow()` takes it as an option for the
preview, and both set it back to `null` in the `finally` that restores the
canvas. A numbered layer is never a slot and never a card value, so nothing in
`cards.js` knows about it.

A quantity column does not change any of that. Each design is still rendered
once; the counts are collected as the run goes and written beside the images as
a `deck.json`, which is the only thing the print sheet builder needs in order to
lay out a deck rather than a set. Expanding at print time instead of at render
time is the whole point: four copies of a card are four `drawImage` calls
against one decoded picture, not four renders and four files.

### Multi-card projects

`core/cards.js` keeps a card as the values in its slots —
`{ title: 'Ember Wyrm', art: 'assets/art/wyrm.png' }` — never as a canvas. The
canvas is the layout with the active card's values in it, which is why
everything that is not a slot is shared by every card for free.

Switching cards is `applyRow()` from the batch renderer pointed at the project:
the card on screen is read back out of its slots, then every slot is written
from the next card. For the moment a switch is loading, the canvas is neither
card, so `syncActive()` does not read it and `saveProject()` waits for the
switch to finish. Everything waiting on `cards.settled()` wakes together, and
the first may start another switch, so whatever goes on to touch the canvas
asks again: `while (!isSettled()) await settled();`. *Every* slot, so a value one card lacks is emptied rather
than left over from the previous card; an art slot with no art of its own goes
back to the layer the art replaced, which placed art carries as
`tcgPlaceholder`. The canvas is the truth for the card on screen: its record in
the list is only brought up to date on a switch or a save.

Because every other card holds its words under a slot's name, renaming a
slot (Properties' *Field slot* box) goes through `cards.beginSlotRename(obj)`
and `renameSlot(rename, name)`: each keystroke rewrites the other cards'
values and framing — and the layers whose `tcgShowIf` names the slot — from
the records as they stood when the rename began, copying the old name's
words to the new one. Working from the start rather than the previous step
is what stops a name typed through another field's (`rules` on the way to
`rules2`) taking that field's words; copying rather than moving is what lets
an undo of the rename find them. A name another layer carries is joined,
not written over. The rename ends when the box loses focus, and
`renameSlot()` refuses (so a new one begins) once another card is on screen. History starts
afresh on each switch, since a snapshot from one card restored onto another
would carry its words across.

**A card can change a layer for itself** (0.11.0). `setOverride(obj, true)`
parks the layout's values for `OVERRIDE_KEYS` (`left`, `top`, `scaleX`,
`scaleY`, `width` and `height` as `overrideKeysFor()` allows, a text box's
auto-fit `tcgFitHeight` (0.43.0) when it has one, `angle`, `opacity`, and
`fill` when it is a plain colour) on the layer
as `tcgBase`; the live layer is then the card's version, and editing it edits
only that card. `syncActive()` writes the differences into the card's record as
`overrides: { <tcgId>: {left: 130, …} }`; `showOverrides()` puts every layer
back to its `tcgBase` and lays the incoming card's patches over the layout,
after its values, on every switch and when a project opens. Files hold the
layout only: `toLayoutJSON()` writes each `tcgBase` back over its layer before
a project or template is saved, so an older build opens the layout it expects.
Art slots and group members cannot be changed per card; a copied layer drops
`tcgBase`, and grouping hands its members back to the layout first. (A copied
or pasted layer drops `tcgSlot` too, and `editor.toggleGroup()` refuses a
selection holding a slot — the slot system only sees top-level layers, so a
slot inside a group would vanish from the card — or a numbered, conditional or
finish layer, which are found the same way.) Batch runs
start every row from the layout snapshot (`layoutSnapshot()`), and a project's
rows carry `_overrides`, which `runBatch()`'s `prepare` hook lays over the row
before it is drawn — `batch.js` itself knows nothing of cards.

**A card frames its own artwork** (0.17.0). The art layer is replaced from
card to card, so its position cannot be a per-layer override; it is kept as a
relation to the window instead. `templates.readFraming(img)` reads placed art
against its `tcgArtBox` as `{zoom, x, y, angle?}` — scale over the cover
scale, centre offset as a fraction of the window — or `null` for the plain
cover fit; `applyFraming(img, framing)` sets it back (a `null` framing is the
cover fit). `syncActive()` stores the card's framings as `framing: {<slot>:
…}`; `showFraming()` runs after `showOverrides()` on every switch and in the
`prepare` hook of *every card* renders (rows carry `_framing`), and sets
*every* art slot, so a picture kept on the canvas because the next card names
the same file does not keep the last card's zoom. `addRows()` drops a slot's
framing when the sheet changes its picture. Art the user places goes through
`cards.placeArt()`, which a switch, a save and every render wait for through
`settled()` — otherwise a switch started while the picture loaded carried it
to the next card. Since 0.18.0 a placement counts for `settled()` from the
moment it is asked for (it waits for switches and earlier placements itself),
`exportCards()`/`renderCards()` await `settled()` before reading the rows, and
Properties → *Replace…* is a placement too. The framing also carries flips,
`stretch` and `crop` (fractions of `_baseWidth`/`_baseHeight`), applied crop
first so the cover scale is worked out from what shows. `syncActive()` keeps
a slot's previous framing while its art is `unresolved` (the placeholder has
none).

**A slot styles its art** (0.33.0). The picture in an art slot is a new object
on every switch, row and render, so what Properties set on it has to be handed
on. `objects.pictureLook(layer)` reads it — opacity, blend, shadow, outline,
filters, locks, `tcgClip` — as JSON, `null` when all is plain, and
`setFieldImage()` puts it on the incoming picture before fitting it.
`clearFieldImage()` leaves it on the box as `tcgArtLook`, where the next
picture finds it; the box's own opacity or shadow stays the box's.
`tcgShowIf` and `tcgFinish` belong to the slot whatever it shows, and move with
it both ways (so `tcgPlaceholder` no longer carries them).
`standInForMissingArt()` does the same on JSON. Framing is not part of the
look: that is the card's.

**Showing a card is not an edit** (0.34.0). `applyRow(…, {shown: true})` — the
card switch's way in — has the field setters write through
`editor.asShown()`, in which `touch()` does everything but mark the project
edited. The flag used to be saved and put back round the whole switch, which
also took back whatever the user did to the layout while a picture loaded.

**A save belongs to the project it began with** (0.34.0).
`state.project.opened` is a new object each time New, Open or a template takes
the canvas. `saveProject()` sets the path and clears the dirty flag only if it
is still the one it saw, and `serializeProject()` reads everything it needs
before it waits for the first picture to embed.

**A copy of slot art is loose art** (0.34.0). `duplicate()` and `paste()` crop
the clone to the window (`effects.cropToBox()`) and drop `tcgArtBox`,
`tcgPlaceholder` and the window's clip, which is fixed to the card and would
stay behind when the copy moved.

**Cards from pictures are rows** (0.33.0). `cards.addPictureCards()` turns
`[{picture, file}]` into rows for `addRows()`, with names from
`fileNames.namesFromFiles()`, which needs the whole list because a leading
number is only an order when every file has one. `ui/picturesPanel.js` picks the
pictures; what is ticked is kept by path (or data URL offline), so it survives
changing folder.

**Pictures find cards by name** (0.35.0). `fileNames.nameKey()` reduces a card's
words to letters and digits; `fileNameKeys()` gives a file's own name and the
same without a leading number, and the cards decide which is meant.
`cards.matchPictures()` only reads — it returns, per picture, the cards it would
go on, those already showing it and those that keep what they have — so the
dialog shows exactly what `cards.placePictures()` then does. Records are
written as a relink writes them, and `redrawActive()` draws the card on screen
from its record again.

**The card table writes only what changed** (0.36.0). `ui/cardTable.js` draws
from `cards.cardsTable()` — the same rows Save as CSV writes, now with the
slot `kinds` and the copies column's name — and keeps the user's edits apart,
by card id and column. *Apply* hands `cards.editCards([{id, values, qty,
notes}])` only the cells that differ, so a field nobody touched keeps exactly
what the record holds (a picture kept inside the file, the original spacing of
icons). `editCards()` waits like `addRows()`, writes the records, redraws the
card on screen through `redrawActive()` if it was one of them, and counts a card
deleted meanwhile rather than making it again. Sorting reorders the table's
rows only.

**A copied style is plain JSON, applied by kind** (0.37.0).
`core/layerStyle.js` reads one layer (`readStyle()`) into a snapshot — opacity,
blend, shadow, outline, fill through `effects.fillOf()`, a text layer's type
settings except its size (each box is sized for its own words), a picture's
`filterValues()` — and `applyStyle()` gives each selected layer what its kind
(`styleKind()`: text, shape, image, group) can take. A pixel gradient is
painted again across the target with `effects.paintFill()`, after the words
have their new size, and auto-fit runs once at the end. Nothing that places or
identifies a layer is read, so no `tcg*` slot, condition, finish or override
key moves. `pasteStyle()` refuses (returns `null`) during a card switch or an
undo step, sets every layer, then one `touch()` — one undo step. `EVT.STYLE`
tells Properties a style is held. Pasting onto slot art needs nothing more:
every property it sets is in `PICTURE_LOOK`.

**A deleted card is kept whole, for the project it left** (0.38.0).
`cards.removeCard()` hands the record it took out of the list — a deep copy,
already brought up to date by the switch away from it — to a module-level bin
with its index and the project's `state.project.opened` token; `deletedCards()`
lists only the entries whose token is the one open now, so New, Open and a
template load let them go without being told. `restoreCard(id)` waits like
`addCard()`, refuses during a run, puts the record back at `min(index,
length)` under its own id (a fresh one if a card has taken it), moves the
active pointer along when the card goes in before it — the switch saves the
card on screen into the record the pointer names — then switches to it.
`removeCard(index)` reads the card's id at once and, after the same wait,
finds it again by that id (0.41.0): a restore or an add that ran first may
have moved it along the list, and the strip's Delete looks its card up by id
after the confirm for the same reason. The
bin is not saved and not part of the canvas history; at most `MAX_DELETED`
(30) are kept. A card's own gradient fill is kept in `overrides` as
`effects.fillOf()` JSON and painted again with `paintFill()` after the size,
since Fabric's live gradient object does not belong in a record.

**A choice field is a list on the layer, and plain text on the card**
(0.39.0). `tcgChoices` sits on the slot's text layer, so it is layout: saved
with the canvas, carried by templates, the same on every card, and moved with
the layer through a slot rename. `templates.parseChoices()` turns the
Properties box into the list (trimmed, no blanks or repeats, at most
`MAX_CHOICES` of `MAX_CHOICE_LENGTH` characters — limits applied where words
are added, never on load); `choicesOf(slot)` reads the first text layer of the
slot that has one, and `matchChoice(slot, words)` compares both sides as the
layer draws them (`expandIcons`, capitals when `tcgUppercase`). The card
record is untouched: Card Fields (`fieldsPanel.js`, shape `choice`) and the
card table draw a `<select>` through `dom.fillChoices()`, which adds the card's
words as an extra *(not in the list)* option when they match no choice, so
showing a card never rewrites it. A pick goes through `setFieldText()` like
typing. The Properties box keeps its text while typed in for the same layer
(`choicesShownFor`), and the Value box of a value rule suggests the field's
choices through `#pShowIfChoices`.

**A layer that is not printed is hidden for one render** (0.40.0). Every
picture of a card — export, batch row, print and tabletop sheets, card pages,
finish masks, previews, strip tiles — is drawn by `editor.toDataURL()` or
`editor.thumbnail()`, and both call `editor.hideUnprinted()` first: it sets
`visible = false` on each layer with `tcgNoPrint` (group members too, marking
the group dirty) and returns what puts them back, which the render's `finally`
calls. It is synchronous, so no history step, recovery copy or panel sees the
change. On an art slot the mark moves between box and picture as `tcgShowIf`
and `tcgFinish` do. `overflowing()` skips such layers, and so do
`finishesShown()` and `hasFinishLayers()` (0.41.0): a finish on a layer that is
never printed would only make a blank mask.

**A picture's resolution is read, not stored** (0.41.0).
`editor.printResolution(obj)` answers for an image layer: `ppi` = the card's
dpi ÷ the larger of the layer's `getObjectScaling()` axes (its group's and a
selection's scale included, the zoom not), `floor` = 200 ppi, or two-thirds
of the dpi on a card under 300 dpi, `soft` = below it; an SVG source answers `vector: true` and is never soft.
`editor.softPictures()` walks the shown, printed layers and group members
like `overflowing()` and returns `{obj, ppi}` for the soft ones. Consumers:
Card Fields' `#cardSoft` notice (redrawn with the form, which a dpi change
reaches through `setCard()`'s `touch()`) and its *Select*; Properties →
Image's `#pImagePpi` line; `runBatch()`'s `soft` list beside `overflow`,
which the export toast and the batch log report.

**One dialog, and only its own close** (0.35.0). The `close` a dialog hands out
does nothing once another dialog is up, and `confirmDialog()`/`promptDialog()`
wait until the screen is free. After such a wait the project may have changed,
so a save checks `state.project.opened` again before it writes. A dialog that
replaces the project keeps itself open (`canClose`) until it has.

**A box under the caret is redrawn only when the canvas changed beneath it**
(0.35.0). Card Fields skips the focused box, except on `EVT.CARD` (an undo
step) and when another card is on screen; keys are refused while a switch or an
undo step is loading. A field is a text area when its words hold a line break,
whatever the template says, but the box being typed in keeps its shape until it
is left. Two helpers in `util/dom.js` serve every panel: `setDisabled()` keeps
the keyboard on a button that has just run out of work, and
`drawBetweenPresses()` holds a list's redraw while the mouse is down in it —
the row pressed would be gone before the release, and no click reported.

**Part of a set is the whole set with rows skipped** (0.44.0).
`runBatch({only})` takes a `Set` of row indices; a row outside it still goes
through `uniqueName(fillPattern(...))` and pushes its `{file, qty}` onto the
deck, then is skipped before anything touches the canvas. So a drawn row has
the number (`{n}`, `setNumberContext`), file name and deck line it would have
in a full run, and `deck.json` names the whole set. Progress reports
`total: wanted` (the rows drawn); the result keeps `total` (every row) and
adds `wanted`. `exportCards({onlyIds})` takes card **ids**, read when Export
is pressed, and maps them to indices only after its own wait, so a card added
or removed meanwhile cannot shift the choice; it throws when none is left, and
writes no set list page. The export dialog's `#exportOnlyShown` is shown only
while `matchingCards()` of the strip filter picks some but not all cards.
The print dialog's `#printOnlyShown` (0.45.0, project source only) goes
through `renderCardsByIds({onlyIds})`, which maps ids the same way and returns
`{urls, picked, quantities, total}`: `picked` (each drawn card's index in the
set) and `listed: total` feed the same back pairing a deck list uses
(`designBacks`), so a folder of one back per card stays paired by set
position. `renderCards()` is that call for every card. Tabletop does not offer
it.

**Serialising works on a detached copy** (0.45.0). Fabric's `toObject` picks
custom properties by reference, so the object-valued ones in `editor.toJSON()`
(`tcgPlaceholder`, `tcgBase`, `tcgArtLook`, …) are the live layers' own.
`serializeProject()` and `buildTemplate()` call `objects.detached()` on it
before `toLayoutJSON()` and anything that rewrites sources or textures —
without it an embedded save wrote data URLs into the placeholder on screen.
Callers that only `JSON.stringify` the result (history, batch snapshots) need
nothing.

**The set list page is built from the rows the images were drawn from**
(0.32.0). `exportCards({setList: true})` hands the result of `runBatch()` and
the same `cardRows()` to `writeSetList()`, which lists only the cards that
were written (a failed row has no image to show), in strip order, and writes
`core/setList.js`'s `setListHTML()` as `index.html` in the folder the first
image landed in. Nothing is read back from the canvas, so the page cannot
disagree with the images. `markupHTML()` reads `<b>`/`<i>` the way
`core/markup.js` draws them (case-insensitive, open until closed, a stray
closer ignored) but wraps every run on its own, so the HTML is balanced
whatever the tags were; everything else is escaped. Image `src` values are
the file names, percent-encoded, relative to the page. The page has no script;
`/files/` serves it sandboxed like every workspace file.

**A card's own changes, seen and reset** (0.18.0). `cards.ownChanges(index)`
counts a card's layers with `tcgBase` and its framed art slots — read from
the canvas for the card on screen (unless a switch or a run has it), from the
record otherwise; `describeOwnChanges()` words it. `ui/cardStrip.js` marks
tiles (`.tile-own`, aria-label and title) and redoes only the active tile on
`OBJECTS`/`MODIFIED`; `parseFilter()` turns `has:changes` into `{has:
'changes'}` unless a slot is called `has`. `resetOwnChanges()` reverts every
`tcgBase` layer (`revertToLayout`, auto-fit again), puts art to the cover fit
and `touch()`es once, so it is one undo step; Card Fields' `#cardOwn` box
offers it.

**Opening a project whose card art is missing** (0.18.0). Fabric's
`loadFromJSON()` rejects when any image fails, so `project.loadProject()`
first probes each top-level placed-art image (`tcgArtBox` + `tcgPlaceholder`)
and swaps a missing one for its placeholder; `loadCards(data, {missing})`
puts the path in `unresolved` (and into the card of a version-1 file).
`openProjectPath()`/`openProjectData()` return `{missingArt}` so the Open
dialog can say which pictures are gone. Since 0.19.0 the probe is
`objects.standInForMissingArt()`, and `templates.loadTemplate()` runs it too
(`applyTemplate()` returns `{missingArt}`).

**Relinking missing pictures** (0.19.0). `cards.missingArt()` gathers every
workspace path the cards' art slots name (the card on screen from its slots),
lists each folder once with `api.listFolder()` (`/api/list`) and returns the
paths not found, with the cards naming them. `cards.relinkArt(from, to)` waits
like any card operation (`history.settled()`, `settled()`, refuses while a run
has the canvas), rewrites every matching value, keeps `framing`, and redraws
the card on screen through `showCard()` inside a `switching` window, as
`addRows()` does. Placing or clearing art from Card Fields or the asset panel
calls `cards.forgetMissingArt(slot)`, so a remembered missing picture cannot
come back once the user has chosen other art. `ui/missingPanel.js` keeps the
Card Fields notice (`#cardMissing`, checked on `CARDS`/`PROJECT`/`ASSETS`)
and draws the dialog, where a single same-name file in the library is chosen
in advance.

**Filtering the strip** (0.15.0). `cards.parseFilter()` turns the box's text
into terms (`{slot, text}` or `{number}`); a `slot:` prefix counts only when it
names a slot the layout has. `cardMatches()` tests one card's values — text
through `collapseIcons()` so `{gem}` matches, art by path, `data:`/`blob:`
values never — and `matchingCards()` returns the strip positions that pass,
reading the card on screen from its slots. All of it is read-only; the filter
itself lives in `ui/cardStrip.js` (not in `state`, not in the file), which
skips non-matching tiles except the active one and makes `stepCard()` step to
the next match. Anything that loads a new canvas — `applyTemplate()` and
`applyProject()` — first awaits `history.settled()` and `cards.settled()`, so a
switch still loading its art cannot finish into it.

**A sheet of the cards, and back** (0.13.0). `cardsTable()` turns the list
into `{columns, rows, csv}` — `_id`, one column per slot, `qty` — with icons
collapsed to `{name}` (`icons.collapseIcons()`) and art as workspace paths;
`batch.toCSV()` is `parseTable()`'s inverse. `addRows()` is the way back: a row
whose `_id` names a card updates that card's mapped slots (and its count) in
place, keeping its overrides; any other row is appended. It waits for
`history.settled()` and `settled()`, refuses while `isRendering()`, and when the
card on screen is updated redraws it through `showCard()` inside the same
`switching` window a card switch uses.

Exporting or printing every card turns the list back into batch rows with an
identity mapping and hands them to `runBatch()`, whose `sink` option collects
the images for the print sheet instead of writing them. Nothing about cards
reaches `printSheet.js`. A card's copies (`qty`, 0.8.0) travel the same way the
batch quantity column does: as a `_qty` column in those rows, so an export
writes the same `deck.json` a spreadsheet run would, and the print dialog hands
the counts to `expandByQuantity()` like a deck list's.

**One run has the canvas at a time.** A run snapshots the canvas, writes rows
into it and restores the snapshot when it ends, so anything else that touches
the canvas meanwhile is overwritten. `runBatch()` and `renderRow()` refuse to
start while another is going (`isRendering()`), and the dialogs that start a run
pass `canClose` to `openModal()`, which is asked before anything dismisses the
dialog — Escape, ✕ and the `close` its own buttons are handed alike (a string
answer is shown as a toast, so a refused **Cancel** says why). A dialog left
open is what keeps the editor out of reach until the canvas is back. The batch
dialog's guard covers **Preview first row** as well as a run.

A project that cannot be loaded — an image it names has gone — must not leave
anything behind. `editor.replaceCard()` wraps opening a project and applying a
template: it keeps the card setup, the project state and the layers, and puts
them all back if the load throws.

### Print sheets

`core/printSheet.js` is the other end of the same pipeline and shares none of
its machinery. It takes images that are already rendered, works out how many
cards fit on a page at their true physical size (pixel size ÷ dpi = inches), and
paints them onto a plain 2D canvas — it never opens the Fabric canvas, the slot
system or a project file, which is why it is short and why it cannot corrupt
anything.

Card backs are the same geometry turned over. When a back mode is on,
`planSheet()` returns `backSlots` running parallel to `slots`: each one is its
front mirrored about the page centre line, which is what the sheet of paper does
when the printer flips it, and which is also where a gutterfold sheet folds — so
one piece of arithmetic covers a short-edge duplex flip and a fold alike, and a
long-edge flip is the same thing about the other axis. A back page is therefore
the front page's own grid painted in `backSlots`, and a gutterfold page is both
blocks on one canvas with the backs drawn through half a turn. `composeBlocks()`
paints any number of blocks onto a page; `composePage()` is the one-block case
every single-sided sheet uses.

Card pages (0.26.0) are the degenerate plan: `PAGE_SIZES.card` carries
`perCard` instead of inches, and `planSheet()` hands it to `planCardPages()`,
which returns one slot inset by the bleed on a page the size of the card plus
bleed, with a back slot in the same place (a shop registers its own backs, so
there is no mirror and no shift) and the shop's page order as `backOrder`.
`buildSheets()` draws a card plan with no guides and no label — on a page that
is all card they would be printed on it — draws a back the whole deck shares
once when the order is *faces, then backs*, and reorders the pages it built in
front/back pairs. The dialog hides the paper-only controls and writes
`<stem>-cards.pdf`, so a shop file never replaces the home sheets.

Quantities live here too, as arithmetic on lists. `parseDeck()` turns a
`deck.json` into `{ file, qty }` entries — keeping only each entry's own file
name, so a list can never reach outside the folder it was found in — and
`expandByQuantity()` repeats a list by its counts, refusing a run of more than
2000 cards so a mistyped cell cannot lock the tab up. The dialog expands the
fronts and, where a folder holds one back per design, the backs by the same
counts, so "one back per card" keeps meaning one per design and not one per
copy. A folder's images come back in file name order and its `deck.json` in
the order a run wrote them, so the dialog's `sourceDesigns()` also returns
`picked` — each design's place in the folder — and a back folder with one
image per front image is reordered by it before the backs are repeated
(0.31.0; before, the backs were paired by position and a list out of name
order gave every card another card's back). The list used is the one looked
up for the folder now picked (`deckFolder`); a run started while that lookup
is still out reads it again rather than using the previous folder's.

Bleed (0.14.0) is image composition too. `core/bleed.js` has no imports:
`mirrorBleed()` takes a rendered card and returns a canvas a few pixels larger
on every side, with each side strip flipped across its edge and each corner
across both, and `bleedPixels()` turns millimetres into pixels at a dpi. Two
callers use it. `project.renderCard()` is the one export path — the export
dialog, `runBatch()` (so *Every card* and batch runs) and the batch preview all
render through it — and with a bleed it draws the card with
`editor.toDataURL({ squareCorners: true })` (the rounded-corner clip is left
off, or its transparent corners would be mirrored into the margin as notches),
mirrors it, and only then encodes JPEG on a white backdrop (a JPEG without
bleed is drawn as PNG and laid on white the same way, or its rounded corners
would encode black). And
`buildSheets({ mirror: true })` replaces each decoded image with its mirrored
version, the bleed scaled from sheet pixels to the image's own, after which
`drawCard()` lays it over slot + bleed exactly as it does an image that carried
bleed from the start; the print dialog renders its own cards with square
corners for it. Neither path knows anything about slots or layers.

Tabletop deck sheets (0.16.0) are the same kind of module. `core/tabletop.js`
imports only `loadImage()` from the print sheet: `gridFor()` picks the
smallest grid of at most 10 × 7 that holds a sheet's cards plus the hidden
slot (the grid's *last* slot, which the table shows for a card in hand) —
fewest spare slots first, then the squarest sheet, never under 2 × 2; `planTabletop()` cuts a deck
into sheets of 69 and gives every sheet of one deck the same card size, scaled
down only as far as the largest grid needs to stay inside 4096 px;
`composeTabletopSheet()` paints faces in reading order and the back into the
hidden slot. `ui/tabletopPanel.js` gets the cards the way the print dialog
does — `renderCards()` for a project (square corners, since a table rounds its
own), or a folder's images and its `deck.json` — and repeats copies with
`expandByQuantity()` before anything is laid out.

Showcase pictures (0.46.0) are the third such module. `core/showcase.js`
imports only `loadImage()`: `planShowcase()` gives each card's centre and turn
in picture pixels — a fan's cards on a circle round a pivot 2.2 card heights
below them, 9° apart and never more than 66° first to last; a row's side by
side with a floor strip under them when it reflects — and sizes the picture
to the box round every turned corner plus a margin. `composeShowcase()` paints
the reflections first (each card mirrored about its bottom edge on its own
canvas, faded with `destination-in`), then the cards with a canvas shadow.
`ui/showcasePanel.js` draws at most twelve cards, each once, through
`renderCardsByIds()` (rounded corners kept) and writes the PNG with
`api.exportImage()` without overwriting. No property, event or endpoint.

Exports are the card's exact size times the resolution: `editor.toDataURL()`
passes Fabric an explicit `width`/`height`, because the canvas element is a
whole number of screen pixels at the current zoom and Fabric otherwise sizes the
picture from it (0.14.0; a 750 px card came out 749 or 751 px wide).

`core/pdf.js` turns the finished sheets into a PDF: a catalogue, a page tree and
one DCTDecode image per page, about 150 lines. It exists because an image file
cannot state its physical size, so "print at 100%" only means something in a
format carrying a MediaBox. No server endpoint was needed — `/api/list` finds
the images and `/api/export` writes the files. See [`PRINT.md`](PRINT.md).

## Extending it

- **A new shape or tool:** add a factory in `core/objects.js`, a case in
  `editor.insert()`, and a button with `data-insert="…"` in `index.html`.
- **A new effect:** add the read/write pair in `core/effects.js`, then the
  controls in the properties panel markup and `ui/properties.js`.
- **Anything that takes a file from the user:** call `assets.sourceForFile()`
  and place what it returns. It copies the file into the workspace (or inlines
  it when there is no server) and hands back a URL and a path. A `blob:` URL put
  on the canvas dies with the tab, and the saved project then points at nothing
  — silently, with the artwork simply gone on reopen.
- **A new panel:** add a `<section class="panel" data-panel="…">` and an
  `init…()` module; `ui/panels.js` picks up collapsing and persistence for free.
- **Scripting from the console:** `window.TCGForge` exposes
  `{ editor, state, api, assets, history, bus, EVT }` for batch jobs and
  experiments.
