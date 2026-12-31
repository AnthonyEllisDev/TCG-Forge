# Changelog

## 0.49.0 — coloured pictures

- **A picture can be given a colour.** *Properties → Image → Colour* dyes a
  picture — white parts take the colour, black stays, the shading between is
  kept — or paints the colour over its whole shape, by any amount. One grey
  frame becomes a red, a blue and a green one; one black icon becomes a gold
  one; grayscale then a dye makes a duotone. The colour is saved with the
  project and with templates, carried by *Copy style*, worn by every card's
  art in an art slot, and drawn in every export and sheet. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md#colouring-a-picture).

### Fixed

- **Turning on a QR code for a layer changed *Only on this card* fixed that
  card alone.** Every other card drew the code at the layer's full width,
  off the edge of the card, and in its pale colour on the new white. The
  narrower box and the dark colour now apply to every card.
- **The arc slider moved a QR code without bending it.** A code is always
  square, so the bend only shifted the box up or down by up to a quarter of its
  height. The arc is hidden for a code now.
- **A QR code on a layer set to UPPERCASE held its link in capitals.** The
  card showed the link as typed while the code sent a phone to a different
  address. A code now holds its words exactly as typed, and the UPPERCASE
  button is off while a layer is a code.
- **A workbook whose part names differ in case from its own index read as
  empty rows.** Some writers store `xl/SharedStrings.xml` where the workbook
  names `sharedStrings.xml`; Excel opens such files, and now the batch
  generator reads them too.

## 0.48.0 — QR codes

- **A text layer can be drawn as a QR code of its words.** Choose a QR code
  in *Properties → Typography → Draw the words as* and the layer becomes a
  square code a phone can follow — to a rules video, a playtest form, a
  card's own page. With a field slot each card carries its own link, typed
  in Card Fields or the card table or filled from a spreadsheet column, and
  every export, print sheet and tabletop sheet draws it. All four error
  correction levels are offered; words too long for a code are outlined and
  reported like text that does not fit. The code is worked out in the
  browser, nothing is fetched. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#qr-codes).

### Fixed

- **Changing a column's slot during a batch run changed the cards still to
  come.** A set came out half mapped one way and half the other. A run now
  keeps the mapping it started with.
- **Another spreadsheet or sheet could be loaded while a batch run was
  rendering.** The run went on drawing the first table, while its progress
  and summary described the new one ("6 of 2 cards from other.csv"). Loading
  is now refused until the run finishes or is cancelled.
- **A workbook with a damaged row number froze the tab for half a minute**
  before failing. It is now refused at once as a damaged sheet.

## 0.47.0 — Excel workbooks in the batch generator

- **The batch generator reads `.xlsx` files.** A set kept in Excel, Google
  Sheets, Numbers or LibreOffice no longer needs a CSV copy saved after every
  change: load the workbook from disk or from `workspace/batch` and its first
  sheet with rows is read. A workbook with several sheets gets a **Sheet**
  list, so one file can hold the core set, the promos and the tokens. Cells
  come in as the spreadsheet last showed them — formulas as their results,
  line breaks as line breaks — and a formula saved without a result is
  counted in the summary rather than left blank without a word. Nothing is
  installed: the browser unpacks the file itself. See
  [`docs/BATCH.md`](docs/BATCH.md#excel-workbooks).

### Fixed

- **A field named `#` could not be edited in the card table.** The table's
  own set-number column answered to the same name, so the field's cells were
  number buttons and its header sorted by place in the set. The two no longer
  share a name.
- **The card table rounded a fraction of a copy.** `2.5` in a Copies box was
  taken without a warning and became 3, where a sheet or file reads it as 2.
  The box now marks it as not a number and leaves the card as it was.
- ***Save picture* pressed while a showcase preview was drawing did nothing.**
  It is now done as soon as the preview is ready, and the status line says
  so.
- **Closing the showcase dialog while its picture was being written lost the
  result, and the next showcase dialog did nothing.** The dialog now stays
  open until the picture is written, and each dialog keeps its own state.

## 0.46.0 — showcase pictures

- **A picture of some of the cards, ready for a rulebook or an announcement.**
  *Showcase* in the top bar sets the project's cards out as one PNG: fanned
  as a hand, the way a rulebook shows a starting hand, or standing in a row
  on a reflecting floor, the way a set preview shows its new cards. Each card
  is drawn exactly as it exports, with a soft shadow, on a transparent or
  coloured background, at half or full size. Filter the strip to choose
  which cards (up to twelve); the picture is written into
  `workspace/exports` as `<project>-showcase.png`, keeping any earlier one.
  See [`docs/SHOWCASE.md`](docs/SHOWCASE.md).

## 0.45.0 — printing part of a set

- **The print dialog can print only the cards the strip filter shows.**
  Reprinting the three cards fixed after a playtest no longer means a sheet
  of the whole set: filter the strip to them, open *Print*, choose *Every
  card in this project* and tick *Only the cards the strip filter shows*.
  Each card keeps its copies and its number in the set, and a folder of one
  back per card still gives each printed card its own back — the back that
  card has in the whole set, not the next one in the folder. As with
  exporting, it is never the default. See
  [`docs/PRINT.md`](docs/PRINT.md#1--what-to-print).

### Fixed

- **Saving with *Embed images* changed the picture under placed art.** When a
  picture layer is itself a field and art is placed over it, an embedded
  save wrote the picture into the layout on screen as well as into the file,
  so every later save — embedded or not — carried it inline. Saving and
  saving as a template now work on a copy of the layers.
- **A file written where the bin goes broke Trash.** A write naming
  `.trash` (or a folder inside it, or one of the workspace's own folders)
  was accepted, and every later trash then failed with a server error, so
  nothing could be deleted from the app. Such writes are refused, and a
  bin that is not a folder is reported plainly.

## 0.44.0 — exporting part of a set

- **Only the cards the strip filter shows can be exported.** Three cards fixed
  after a playtest no longer mean drawing the whole set again: filter the
  strip to them (`#12`, `has:notes`, `type:sorcery`, …), open *Export*, tick
  *Every card in this project* and then *Only the cards the strip filter
  shows*. Each is drawn under the number and file name it has in the whole
  set, so it replaces its own image in the folder and leaves the others as
  they are; `deck.json` still names every card, so the print dialog goes on
  printing the whole deck from that folder. It is never the default — a
  filter left on does not quietly export half a set — and the set list page,
  being a page of the whole set, is not written with it. See
  [`docs/CARDS.md`](docs/CARDS.md#only-some-of-the-cards).

### Fixed

- **A textured art box came back plain** when the picture placed on it was
  taken out after the project had been opened again: the box kept its
  texture but drew its fill colour, on screen and in every export, until
  something else redrew the canvas. *Embed images* also left that texture
  out of the file. Both now treat the box waiting under a picture like any
  other layer.

## 0.43.0 — texture fills

- **A picture can be tiled through a layer's fill.** A title in gold leaf, a
  stats plate in stone: *Properties → Fill → Texture* lists the pictures in
  `workspace/assets/textures` and tiles the chosen one through a text or
  shape layer wherever its fill would paint, at a size typed as a percentage
  of the picture's own. The words stay live — every card's own title,
  auto-fitted, arced — and the texture is drawn in every export, batch run,
  sheet and strip tile. The fill colour underneath is kept and drawn while the
  picture cannot be found, so a moved texture never stops a project opening.
  Projects saved with *Embed images* carry the texture inside the file, and
  *Copy style* takes it along with the fill. Two tileable samples ship with
  the pack: `gold-leaf` and `stone`. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md#texture-fills).

### Fixed

- **Arcing words placed at the bottom of their box** moved them up by half
  the spare room; the ends of the words now stay where they were.
- **Arcing placed words on a layer marked *Only on this card*** moved that
  card's copy and the layout's by different amounts, so the card drew its
  words up to 90 px away from every other card's though it had changed
  nothing.
- **A height typed in Properties for a text box marked *Only on this card***
  changed the box on every card. A text box's auto-fit box is now one of the
  things a card can change for itself, like its width, and *Reset to layout*
  fits the words to the layout's box again.

## 0.42.0 — words placed in their box

- **Short words can sit in the middle or at the bottom of their box.** A
  text layer auto-fitted to a box has always put its words at the top of it,
  so a one-line rule left the bottom of the rules box empty. *Properties →
  Typography → Words in the box* now places them at the top, in the middle
  or at the bottom, on every card of the set, in every export, batch run and
  sheet. The box keeps its designed height on screen, so snapping and
  alignment see the box the template was laid out with. Words too long for
  the box still start at the top and are reported as before. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#words-in-the-box).

### Fixed

- **Applying the card table** with only the notes or copies of the card on
  screen changed cleared that card's undo history; those columns are not
  drawn, so the card is no longer redrawn for them.

## 0.41.0 — pictures that will print soft

- **A picture stretched past its own pixels is pointed out before it is
  printed.** On screen the canvas is drawn at the zoom, so a small picture
  over a big art window looks fine until the cards come back from the
  printer. Card Fields now names any picture on the card that will print
  below 200 ppi, and *Select* picks it; Properties → Image says how finely the selected picture
  prints, every time it is resized; and *Export → Every card* and batch runs
  list the cards and rows that have one. SVG pictures are drawn afresh at
  every size and are never reported. See
  [`docs/PRINT.md`](docs/PRINT.md#pictures-that-will-print-soft).

### Fixed

- **Deleting the card on screen while a deleted card was being brought back**
  removed the card before it instead.
- **A foil or gloss layer marked *Not printed*** still produced a mask — a
  blank one — beside every exported card, and kept the masks option showing.
- ***Fit to box* on a picture with an outline** ran half the outline off the
  card; the outline now fits inside the box too.

## 0.40.0 — layers that are not printed

- **A layer can stay on screen and out of print.** Tick *Properties → Layer →
  Not printed* and the layer is drawn while you work but left out of every
  export, batch run, print sheet, card page, tabletop sheet, finish mask and
  strip tile. Put a print shop's card template on top, cut line and safe area
  and all, and line up every card against it without hiding it before each
  export. The Layers panel marks such a layer *not printed*. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md#layers-that-are-not-printed).

### Fixed

- **A card restored, added or deleted just before *New* or *Open*** could go
  missing from the bin and leave the new project marked unsaved, while the
  toast said the card was back.
- **Save as template forgot the fields' labels, kinds and order.** The rules
  and flavour boxes came back as one-line fields named after their slots, in
  stacking order, with the card's words as hints. The template now keeps the
  fields as the project declares them.
- **A slot renamed in Properties lost its field's label and place** in Card
  Fields; it now keeps both, and an undo of the rename gets them back.
- **On Windows and macOS a workspace folder spelt with other capitals**
  (`Exports`) could be sent to the bin whole.

## 0.39.0 — choice fields

- **A field can be a list.** Type a field's words into *Properties →
  Typography → Choices*, one per line, and Card Fields shows that field as a
  drop-down instead of a box; so does the card table. Rarity, card type and
  colour are picked, not typed, so a layer shown only while the rarity is
  `rare` is never missed by a typo — and the *Value* box of such a rule
  suggests the same words. The list is saved with the layout. A card whose
  words are not on the list keeps them, shown as *(not in the list)*. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#choice-fields).

### Fixed

- **A replaced picture landed half a card away** when another layer was added
  to the selection while the new picture was still being read in.
- **`Ctrl/⌘ + Alt + C` and `V` did nothing** while a tick box or a list in
  Properties had the focus. Only a text box keeps them now.

## 0.38.0 — deleted cards come back

- **A deleted card can be brought back.** *Deleted (n)…* appears in the card
  strip once a card has been deleted, and lists every card deleted since the
  project was opened. *Restore* puts a card back in its old place with its
  words, pictures and their framing, copies, notes, its own layer changes and
  its id. The list is not saved; opening another project lets it go. See
  [`docs/CARDS.md`](docs/CARDS.md#bringing-a-deleted-card-back).

### Fixed

- **A typo in the card table's Copies box set the card to one copy.** While
  the box held something that was not a number (a stray `e` or `-`, or nothing
  while retyping) it counted as a change, and *Apply* wrote 1. Such a box is
  now marked and left out.
- **Placed art jumped out of its window** when *Paste style*, the outline width
  or the *Zoom* slider in Card Fields was used while the art was one of several
  selected layers, and untouched art in such a selection was counted as framed
  its own way.
- **A gradient on a layer marked *Only on this card*** was lost on the next card
  switch, and was never saved. It is now kept with the card.
- The local server answers `400`, not `500`, to an export that would overwrite
  a folder of the same name.

## 0.37.0 — copy style, paste style

- **One layer's look on another.** *Properties → Layer → Copy style*
  (`Ctrl/⌘ + Alt + C`) keeps a layer's fill, outline, shadow, opacity and
  blend — and for text its typeface and spacing — and *Paste style*
  (`Ctrl/⌘ + Alt + V`) gives it to every selected layer, each taking what its
  kind has. Position, size, words, text size and slot stay where they are, and
  one paste is one undo step. See [`docs/LAYOUT.md`](docs/LAYOUT.md#copy-style-paste-style).

### Fixed

- **A field named `_id` or `_notes` broke the card table.** Its words were read
  as the card's id, so *Apply* reported the card deleted and dropped the edit.
  Such a field now has no column of its own; the id and notes keep theirs.
- **A project file that repeats a card id** sent every table edit for those
  cards to the last of them. Each card gets an id of its own when the file is
  opened.
- **A tab whose `.recovery` folder was deleted** went on saying its unsaved work
  was kept, and wrote no copy until the next change. It writes the copy again
  within a few seconds.
- The local server answers `400`, not `500`, to a path, file name or data that
  is not text, and to a write path ending in `/`. Workspace folders themselves
  (`exports`, `projects`…) and the bin can no longer be moved to the bin.

## 0.36.0 — every card in a table

- **Every card at once.** *Table…* in the card strip shows the whole set as a
  table — a row per card, a column per field, copies and notes — and every box
  can be changed in place. Changes are marked until *Apply* writes them, and
  only the boxes you changed are written. Press a heading to sort by that field
  (the cards keep their order); a filtered strip shows only its matches. See
  [`docs/CARDS.md`](docs/CARDS.md#every-card-in-a-table).

### Fixed

- **Discarding another tab's kept copy left that tab without one.** The tab
  still holding the work went on saying its copy was kept, and wrote none until
  its next change. It now notices within a few seconds and writes it again.
- **The offer of kept work went stale.** A copy another tab had since saved was
  still offered, and Restore failed with "not found". The list is read again
  when the dialog opens, and a copy that went meanwhile says so.

## 0.35.0 — pictures matched to cards by name

- **Artwork finds its card.** *Pictures…* in the card strip can now put each
  picture on the card it is named after: `001-ember-wyrm.png` goes on Ember
  Wyrm, whatever the capitals, accents or punctuation. The dialog says beside
  each file which card it would go on before anything is placed, and cards that
  already have art keep it unless you say otherwise. See
  [`docs/CARDS.md`](docs/CARDS.md#pictures-for-the-cards-you-have).

### Changed

- `Ctrl/⌘ + P` opens the print sheet from a text box too, instead of the
  browser's own print dialog.
- The edges of the side panels can be moved with the arrow keys.
- Deleting a card while the strip is filtered shows the next match.

### Fixed

- **Card Fields lost letters.** Typing past sixty letters in a field the
  template does not list rebuilt the form and dropped the caret; typing in a
  one-line field removed its line breaks; and words typed while an undo was
  loading a picture stayed in the box but not on the card.
- **A click on a card or a template was ignored** when it came straight after
  renaming the project, and sometimes just after typing.
- **Dismissing the Open dialog while a project was being read** let the card be
  edited, and the project then replaced those edits without asking. The dialog
  stays up until the project is open. A name still being typed at `Ctrl+O`
  counts as an unsaved change.
- **A question that came up late took the place of the dialog on screen** —
  over a running batch, with no way left to stop it. It waits its turn.
- **Two spreadsheet columns could be matched to one slot**: `subtitle` took
  over from `title`, and `art credit` from `art`. A slot goes to the column
  named after it, and giving one two columns by hand says which wins.
- A project could pass 1000 cards through a sheet with repeated ids, and lost
  the rest when it was opened again.
- An import names the files it could not take, keeps the others, and refuses
  types the library cannot show rather than reporting them imported.
- The Zoom slider follows an undo while it has the focus; Card Fields shows the
  labels of the project that was opened; a double click on **Export** writes
  one file; ⟳ in the Asset Library says when it fails.
- Stepping to the last card, undoing to the first step or clearing art from the
  keyboard no longer throws the focus back to the top of the page.

## 0.34.0 — see-through colours

- **Every colour in Properties has its own opacity.** A percent box beside the
  fill, both ends of a gradient, the stroke and the shadow: a rules plate the
  art shows through under solid words and a solid border, a fade into the
  artwork, a softer shadow. The *Opacity* slider still fades the whole layer.
  See [`docs/LAYOUT.md`](docs/LAYOUT.md#see-through-colours).

### Changed

- Choosing a new colour for a see-through fill, stroke or shadow keeps it as
  see-through as it was.
- Files added to the library keep letters of every alphabet, and `'` and `&`,
  in their names. `Éowyn.png` was stored as `_owyn.png`, and *Pictures…* named
  its card *owyn*.
- A group takes the place of its topmost layer in the stack, and ungrouping
  puts the layers back where the group was; both used to lift them over
  everything else.

### Fixed

- **Saving during a card switch could write one card over another.** With a
  picture still loading, a save started just after a switch stored the card
  being left as the one being shown.
- **New, Open or a template during a save took over the old project's file**,
  so the next save replaced it. A save that was still embedding pictures was
  also written under the new project's name, size and fields.
- **Changes made while a card's picture was loading were marked as saved**, so
  nothing asked before they were lost. Words or a field slot typed in
  Properties at that moment are refused, as Card Fields does, rather than
  dropped.
- **Duplicate** pressed while a card's picture was loading copied the card
  without it.
- **A long drag of several layers stopped following the mouse** when the copy
  of unsaved work was written, and restoring a kept copy could leave it with
  no copy on disk.
- **A copy of a card's artwork vanished when moved away from its window.** It
  is now a picture of its own, cropped to the part that showed.
- *Align* after moving several layers with the arrow keys put them back where
  they had been.
- An outline on a card's artwork pushed it off-centre and counted as framing.
- *Clip to card* follows a new card size, and ungrouping a group that one card
  had moved no longer moves its layers on every card.

## 0.33.0 — cards from a folder of pictures

- **Cards from pictures.** **Pictures…** in the card strip makes a card for
  each picture you tick, with the picture in the layout's art slot and a name
  made from its file: `001-ember-wyrm.png` becomes *Ember Wyrm*. Pictures come
  from `workspace/assets/art`, a folder of it, or straight from disk with
  **Add files…**, and the ones a card already shows say so. See
  [`docs/CARDS.md`](docs/CARDS.md#cards-from-a-folder-of-pictures).

### Changed

- **Art effects are now shared by every card**, as the documentation always
  said. A project whose art was styled on one card will show every card's art
  that way the next time its cards are shown or exported.
- A layer with a card number, a condition or a print finish can no longer be
  put in a group; give the finish to the group instead.

### Fixed

- **Effects on a card's artwork were lost on the first card switch** and left
  out of *Export → Every card*, batch runs and printing. Opacity, blend,
  shadow, outline, adjustments, *Show this layer* and the print finish were
  set on the picture, and every one of those replaces the picture. They now
  stay with the slot, also across cards with no art.
- **Grouping froze card numbers, conditions and finishes.** A numbered layer
  in a group read `001/001` on every card, a conditional one was always shown,
  and a foil one dropped out of the mask.
- **Touching a gradient's angle or colours flattened it** to two opaque
  colours, so Minimal Modern's fade over the artwork became a solid block.
  Extra stops and see-through ends are kept. Pressing the fill mode a layer
  already has no longer makes a see-through fill solid either, and changing a
  shadow's blur or offset keeps its transparency.
- **Auto-fit text was not fitted again** after a change of width, line height,
  letter spacing or font, so it ran out of its box and was reported as too
  long until the next edit.
- **Unticking *Clip to card* on placed art removed its window**, and the
  picture spilled over the card.
- **Layers in a copied group shared ids with the originals**, so after
  ungrouping, *Only on this card* could move the other copy.
- A new width, dash or blur set on several layers no longer gives them all the
  first one's colour as well.
- Properties follows a layer hidden, locked or renamed in the Layers panel
  instead of writing the old name back.
- **Lock ratio** keeps the shape a stretched layer has, and shows the side
  that followed; a gradient reaches the new edge of a resized box.

## 0.32.0 — a page of the whole set

- **A set list page.** **Export → Every card in this project** can also
  write `index.html` beside the images: every card in strip order, its
  picture and, under it, its words as text — the first words as a heading,
  then each text field by its label, copies as `×3`, bold and italic kept.
  The page needs nothing but the folder it sits in, so it opens from disk,
  zips up and goes on any static host as it is; it has no script and is a
  set to read and share, not to edit. Notes stay out of it. See
  [`docs/CARDS.md`](docs/CARDS.md#a-page-of-the-whole-set).

### Fixed

- **Words typed while a template was loading were wiped without asking.**
  The question about unsaved changes was asked before the template's file
  was fetched, so a card that was clean at the click and edited while the
  file arrived was replaced. It is now asked once the file is in.
- **Two template clicks in a row could load the first one.** Whichever
  file arrived last was applied, so a slow first click replaced the
  template clicked after it. Only the last click counts now.
- **A batch run without a quantity column left an older `deck.json`
  behind.** A run into a folder that an earlier run had filled with counts
  kept that list, and the print dialog went on printing the old cards in
  the old counts and left the new ones out. The old list now goes to the
  trash.
- **"Also save an editable project file per card" could destroy a project
  saved by hand.** A run replaced a project of the same name and kept it
  once as a `.bak`; the next run wrote its own file over that backup. A
  run's project files are now marked as the run's, and one is only ever
  written over another run's: a project saved by hand stays where it is
  and the run's file goes beside it as `name-2.json`.

## 0.31.0 — card notes

- **Notes on each card.** Card Fields ends with a **Notes** box for words
  about the card on screen that are never drawn on it: a playtest result, a
  rules question, a reminder to redo the art. They are saved with the
  project, copied by **Duplicate**, marked `✎` on the card's tile (with the
  start of them in its tooltip) and searched by the strip's filter — plain
  words look in notes as well as fields, `has:notes` shows the cards that
  have some and `notes:words` looks in the notes only. **Save as CSV** writes
  them in a `_notes` column and brings them back like any other cell; a
  sheet without the column leaves them alone. Export, print, tabletop sheets
  and masks never read them. See [`docs/CARDS.md`](docs/CARDS.md#notes).

### Fixed

- **Per-card backs went to the wrong cards when printing a folder by its
  deck list.** The fronts came in the list's order and the backs in file
  name order, paired by position — so a list that was not alphabetical (or
  ran past `card-9`) printed each card with another card's back, and an
  image the list left out shifted every back after it. Each back now
  follows its own card, with its copies.
- **Print and Tabletop could use the previous folder's deck list** when
  Preview or Make was pressed before the new folder's list had been read,
  printing its images with the other folder's counts. The list for the
  folder now picked is read first.

## 0.30.0 — foil and spot gloss

- **Masks for foil and spot gloss.** Properties → Layer → **Print finish**
  marks a layer *Foil* or *Spot gloss*, and exporting writes the
  black-and-white mask a print shop asks for beside each card:
  `bolt-foil.png` next to `bolt.png`, or a `core-set-masks` folder beside
  the `core-set` folder when every card is exported or a batch runs. The
  mask is the finish as it is seen on that card — cut wherever another
  layer lies over it, left out where the layer is hidden by its field — at
  the card's size and with the same mirrored bleed. **Masks…** beside the
  box previews them, and the Layers panel marks finished layers. See
  [`docs/FINISHES.md`](docs/FINISHES.md).

### Fixed

- **Restoring kept work deleted the copy before a new one existed.** For a
  few seconds after **Restore** the work was nowhere but in the page, so a
  second crash in that moment lost it for good. The tab now writes its own
  copy first and only then removes the old one, which stays if that fails.
- **Typing a width or height for a text box stretched by its corner gave
  twice the size.** Properties showed the stretched size but set the
  unstretched one; it now sets what it shows.
- **Restoring or discarding the last kept copy dropped the keyboard focus**
  to the top of the page. It now lands on **Save**.
- Pressing **Restore** twice opened the copy twice.

## 0.29.0 — unsaved work kept

- **Unsaved work survives a crash.** While a project has unsaved changes, a
  copy of it — the same file a save would write — is kept in
  `workspace/.recovery`, a couple of seconds after the editing stops (and
  at least every fifteen seconds while it goes on). Saving, or throwing the
  work away with New or Open, removes the copy. A browser crash, a closed
  launcher window or a power cut leaves it behind, and the next start says
  so in the status bar: **Unsaved work was kept — restore…** lists each
  copy with its card count, the file it came from and when it was kept.
  **Restore** opens the work unsaved under its own file, so Save puts it
  back there; **Discard** asks twice and then deletes the copy. Each open
  tab keeps its own copy, and the copy is never written over the project
  file itself. See [`docs/RECOVERY.md`](docs/RECOVERY.md).
- `POST /api/forget` deletes a kept copy, and only a `.json` file directly
  inside `workspace/.recovery`; every other delete still goes to the trash.

## 0.28.0 — text that does not fit

- **A smallest size for auto-fit, and a warning when the words still do not
  fit.** Properties → Typography has a **Smallest size** box beside
  *Auto-fit text to box*: long rules text shrinks down to it and no
  further. Words that still do not fit run past their box instead of
  printing at 6 px, and are outlined in red on the canvas (never in an
  export), named in Card Fields with a **Select** button, listed by card
  number when exporting every card (`text too long to fit on cards #4,
  #12`), and marked in a batch run's log. Left empty, auto-fit shrinks to
  6 px as before. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#text-that-does-not-fit).

### Fixed

- **Renaming a field's slot emptied that field on every other card.** The
  other cards kept their words under the old name, so visiting one showed
  the renamed field empty and saved it so — the words were gone for good.
  A rename now carries every card's words and art framing to the new name,
  a layer whose condition names the slot follows it, and typing a name
  through another field's on the way (`rules` before `rules2`) no longer
  touches that field.
- **A slot named with a leading `!` was offered as four conditions that
  named a different slot.** `!foil` reads back as "foil is empty", so such a
  slot is no longer offered in *Show this layer*.

## 0.27.0 — layers shown by a field's value

- **A layer can follow what a field says.** Properties → Layer → **Show
  this layer** now offers *Only when “rarity” is…* and *is not…* for every
  text field, with a **Value** box: a gold set symbol shown only while the
  rarity is `rare`, a red frame only while the colour is `red`, a stats plate
  on every card that is not a `spell`. Case, spacing and `<b>`/`<i>` tags
  are ignored and an icon matches its `{name}`, so a spreadsheet's `Rare `
  and the UPPERCASE toggle's `RARE` both count. Every card, batch row,
  export and print decides for itself, as with filled and empty. The Layers
  panel marks such a layer `if rarity = rare`. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#conditional-layers).

### Fixed

- **Card pages printed a shared back once per copy when the folder held a
  single design.** A folder whose deck asks for three copies of one card,
  printed one card per page with one back and *faces first, then the
  backs*, made six pages — a back after every copy — instead of three faces
  and the one shared back.

## 0.26.0 — one card per page for print shops

- **One card per page.** The print dialog's **Paper** list has a new
  choice, *One card per page (print shops)*: a PDF in which every page is
  one card and its bleed — nothing else, no marks — which is the file most
  print-on-demand services ask for. A 2.5 × 3.5 in card with 3 mm of bleed
  makes 2.736 × 3.736 in pages. Backs go on their own pages, in the order
  the shop wants: every face first with a back the whole deck shares as one
  last page, or each face followed by its back. Copies, every source and
  mirrored bleed work as they do on paper; the file is
  `<name>-cards.pdf`, beside the sheets. See
  [`docs/PRINT.md`](docs/PRINT.md#one-card-per-page).

### Fixed

- **Ctrl+Z in a text box could not undo Ctrl+B, Ctrl+I, an icon from the
  palette or a typed `{name}`** — and after one of them, not even the typing
  before it. Each of these now changes the box the way typing does, so the
  box's own undo takes it back one step at a time; undoing a `{name}` that
  became an icon gives back the name as typed.
- **Batch file names spelled out bold and italic tags.** A row titled
  `<b>Lightning Bolt</b>` was saved as `b-lightning-bolt-b.png`; it is now
  `lightning-bolt.png`, as *Export* already named it.
- **The Layers panel showed `<b>` and `<i>` in an unnamed text layer's
  name.** It shows the words.

## 0.25.0 — bold and italic words

- **Bold and italic words in text.** Wrap words in `<b>…</b>` or `<i>…</i>`
  — `<b>Flying</b>, haste. <i>(It can block creatures with flying.)</i>` —
  and they are set bold or italic in the layer's own font, inside the same
  line as the rest. The tags take no room and are never drawn; wrapping and
  auto-fit measure the words at their real width, and arced text bends them
  like any other. In a Card Fields box or Properties → Text, select words
  and press **Ctrl+B** or **Ctrl+I** to wrap them (again to unwrap). The
  tags are plain text, so they work in spreadsheet cells, batch rows, every
  card of a set, saved projects and every output, and the card strip shows
  and searches the words without them. See
  [`docs/TEMPLATES.md`](docs/TEMPLATES.md#bold-and-italic-words).

### Fixed

- **Arcing a text box that had been stretched with its handles moved its
  words** — by half the difference the stretch made to the bend (about 80 px
  for a box at double size), and the wrong way for a flipped box. The ends
  of the line now stay put at any scale.
- **Changing the arc on a layer a card changes for itself moved that title
  on every other card**, by the whole height of the bend. The layout's own
  place now moves with the arc, as the card's does.
- **Justified arced text was drawn left-aligned.** Justified lines now fill
  the curve from end to end, and the last line of the justify-centre and
  justify-right modes sits where its name says.
- **Ctrl+Z did nothing while a slider, tick box or colour well had focus** —
  the Arc slider just after dragging it, for instance. Only text boxes keep
  Ctrl+Z for themselves now; everywhere else it undoes the card.
- **Removing a horizontal guide from Card Setup's list moved focus to a
  vertical guide's row.** It now lands on the next horizontal guide.

## 0.24.0 — arced text

- **Arced text.** A text box can bend its words along a circle: a title
  arched like a banner, a type line curved under the art. Drag
  **Properties → Typography → Arc** (or use the arrow keys on it) — above
  zero arches the words, below zero curves them the other way — and
  **Straighten** puts them back. The ends of the line stay where the words
  were and the box grows by the bend, so selecting, snapping and aligning see
  the words where they are drawn. Wrapped lines run as parallel arcs, and
  auto-fit still fits the words rather than the bend. The curve is worked out
  from the box every time, so it follows resizing, Card Fields, spreadsheet
  rows, card switches and per-card widths, and it is drawn in every export,
  print sheet and tabletop sheet. Saved as one number, `tcgArc`, on the
  layer. See [`docs/TEMPLATES.md`](docs/TEMPLATES.md#arced-text).

### Fixed

- **A damaged image upload or export was written as an empty file** and
  reported as saved. Data that is not valid base64 is now refused and
  nothing is written — which matters most for a batch run, whose exports
  replace the previous run's images.
- **`HEAD` requests to the API and to workspace files answered 404** while
  the same `GET` answered 200. They are now answered as `GET` is, without a
  body.
- **Writing to a path whose folder is an existing file** — or uploading into
  a group named like one — answered a server error naming a Python
  exception. It is now a plain bad request that says a file is in the way.

## 0.23.0 — rulers and guides

- **Rulers and guides.** Rulers run along the top and left of the work area,
  in card pixels at any zoom. Drag down from the top ruler for a horizontal
  guide, or across from the left ruler for a vertical one; drag a guide's mark
  on its ruler to move it, and past the end of the card (or double-click the
  mark) to remove it. Guides snap to the card's edges, centre and safe zone
  and to other layers while you drag them, and layers snap to guides. They
  belong to the layout: saved with the project and with templates made from
  it, shared by every card, kept in undo, and never drawn in an export, a
  print sheet or a tabletop sheet. **Card Setup → Guides** lists them for the
  keyboard — add one at the middle of the card, type an exact position,
  remove one, or clear them all — and **Rulers and guides** (or **Ctrl + ;**)
  hides rulers and guides together. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md#rulers-and-guides).

### Fixed

- **Snapping landed a layer off its target.** While a layer was dragged, the
  snap measured it where the previous mouse movement had left it, so it came
  to rest a pixel or several away from the card's centre, an edge or another
  layer. It now lands exactly on it.
- **Icon colours on IText and plain text layers** (from older projects or
  hand-written templates) were offered in Properties but never drawn.
- **Copying text with a coloured icon** wrote the icon's colour into the
  pasted characters as a colour of their own, which the layer's Icon colours
  could no longer show or reset. A pasted icon now follows the colours of the
  layer it is pasted into.
- **Colour another icon** on a text layer with a gradient fill started the
  icon at black; it now starts from the gradient's first colour.
- **Colour another icon** coloured an icon on every arrow key pressed in the
  list. Choose an icon and press **Add**. **Reset** no longer drops keyboard
  focus to the page.
- **A folder name starting with a dot** — an export folder or an upload
  group — became `untitled.<name>` in 0.22.0. It is `<name>` again; the
  `untitled.png` rule is for file names only.

## 0.22.0 — coloured icons in text

- **Icon colours.** A text layer can give each icon its own colour — a red
  `{element-fire}`, a blue `{element-water}` — or one colour to every icon,
  in **Properties → Typography → Icon colours**. The list shows the icons in
  the layer's text and any it already colours; **Colour another icon** adds
  one that is not in the words on screen, and **Reset** hands an icon back to
  the text colour. The colours belong to the layer, so a rules box colours
  its icons the same way on every card, in every batch row, export, print
  sheet and tabletop sheet, and in templates saved from it. The text itself
  is unchanged — `{gem}` is still one character, measured and auto-fitted as
  before. See [`docs/ICONS.md`](docs/ICONS.md#colouring-icons).

### Fixed

- **Align with a locked layer in the selection** sent the other layer to the
  card's edge. With *Align to: selection*, a locked layer is still never
  moved, but its edges now count towards the selection it is part of.
- **JPEG exports without bleed** had black rounded corners, and a black
  background when *Transparent* was ticked. JPEG has no transparency; the
  card is now laid on white first, as it already was with bleed.
- **A picture uploaded as `..png` or `.png`** was saved as `png`, with no
  extension, and never appeared in the Asset Library. It is now saved as
  `untitled.png`.

## 0.21.0 — spacing layers by a gap you type

- **Space from the key by …** With several layers selected,
  **Properties → Transform** takes a gap in pixels and sets the layers exactly
  that far apart, **Across** or **Down** the card. The key layer stays where
  it is; the layers before it close up to it and the ones after it follow, in
  the order they start. A gap of 0 butts them together, a negative gap
  overlaps them. Two layers are enough, and a locked key still anchors the
  row. The gap is remembered; each press is one undo step. The ⋯ ⋮ buttons
  still share the space out equally. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md#space-by-a-gap).

### Fixed

- **Align, Match size and the arrow keys** went wrong on a selection that had
  been stretched or turned as a whole with its handles: in a selection
  stretched to twice its size, *Align left* sent layers off the card, *Match
  width* gave half the key's width, and an arrow key moved the layers two
  pixels at a time; in a turned one, *Align left* moved layers up and down.
- **Match size, and the Width and Height boxes,** left a layer's stroke out:
  a box with a 12 px stroke matched to a 300 px key came out 312 px wide, and
  typing 240 into Width gave 252.

## 0.20.0 — a key layer, Align to and Match size

- **A key layer for several layers.** With more than one layer selected, the
  first one picked is the key layer, outlined on the card. Properties names it
  and lets any other selected layer take its place.
- **Align to.** Properties chooses what the align buttons line several layers
  up with: the selection (as before), the key layer — which stays where it is
  — or the card, each layer on its own. The choice is remembered.
- **Match size.** *Match the key layer's* **Width**, **Height** or **Both**
  gives the other selected layers the key's size, each keeping its top-left
  corner. Text boxes take the width and keep the height their words need;
  locked layers are left alone. One undo step each. See
  [`docs/LAYOUT.md`](docs/LAYOUT.md).

### Fixed

- **Undoing art placed over a missing picture** brought the art box back but
  not the card's missing picture, so the card then saved as having no art.
- **A project saved with embedded pictures** lost the opening card's picture
  when opened on a computer without the picture files: stepping to another
  card and back showed the art box, and the notice called the picture missing
  while it was on screen.
- **The missing-pictures notice** stayed up after the missing picture was
  replaced on the card on screen, and did not come back on undo.
- **Look again in the Missing pictures dialog,** pressed while it was still
  looking, listed every picture twice.

## 0.19.0 — finding missing pictures

- **Missing pictures, relinked.** When cards in a project name a picture that
  is no longer in the workspace — moved into a subfolder, renamed, or left on
  another computer — **Card Fields** says how many and on how many cards, and
  **Relink…** lists each one with the cards that use it. Choose where the
  picture is now and every card naming it is pointed at that file at once,
  keeping how each card framed it. A picture with exactly one file of the same
  name in the library has that file chosen already; **Look again** finds files
  put back by hand. See
  [`docs/CARDS.md`](docs/CARDS.md#when-a-picture-goes-missing).

### Fixed

- **Replace… on a turned or flipped picture** put the new picture almost
  entirely outside its art window, and the card saved it that way. **Fit**
  and **Fill** placed a turned picture off-centre the same way.
- **Reset to layout with several layers selected** sent the card's layer
  hundreds of pixels away, where it then became the layout's. The Zoom slider
  and Refit had the same fault for a picture inside a multi-layer selection.
- **A picture that had gone missing came back** after other art was placed in
  its slot and then cleared, and was saved over the card's "no art".
- **Card Fields → Choose image…, then a card switch while the file uploaded**
  put the picture on the card switched to. The switch now waits for it.
- **After a batch preview or run** the card's own-changes note and its **own**
  badge in the strip disappeared, though the card still had them.
- **Replace… with an undo while the file uploaded** lost the new picture
  without a word. It now lands on the layer the undo brought back.
- **A template whose card art had gone missing** could not be applied at all.
  It now applies with the art box in its place and says which file is
  missing.

## 0.18.0 — seeing and undoing a card's own changes

- **Cards that change the layout for themselves are marked.** A card with its
  own layer changes (*Only on this card*) or its own art framing shows **own**
  on its tile in the strip, and its tooltip says what. `has:changes` in the
  strip's filter shows just those cards.
- **Reset to layout.** While such a card is on screen, Card Fields says what
  it changes and offers **Reset to layout**, which puts its own layers back as
  the layout has them and its art back to the plain fit — one step, undone by
  Ctrl+Z. See
  [`docs/CARDS.md`](docs/CARDS.md#seeing-and-undoing-a-cards-own-changes).

### Fixed

- **A project whose card art had gone missing from the workspace would not
  open at all** — renaming or moving one picture locked the whole set away. It
  now opens with the slot's placeholder, keeps the picture's path, and says
  which files are missing; put them back and the art returns.
- **A card's art framing was dropped while its picture was missing**, so the
  picture came back at the plain fit once the file was restored.
- **Flipping, cropping or stretching a card's picture was undone** by the next
  card switch, by Duplicate, and in *Every card* exports, prints and tabletop
  sheets. These are now kept with the card's framing.
- **Exporting, printing or making tabletop sheets of every card straight
  after placing art** could draw that card without its new picture.
- **Properties → Replace… followed by a card switch** put the new picture on
  the card switched to, or lost it. The switch now waits for the picture.
- **Typing into Copies during a card switch** set the count of the card being
  switched to, while the box still showed the other card's.
- **The Zoom slider could not show a picture shrunk below its window** (it sat
  at 100 % beside a 50 % readout) and jumped to 105 % on the first step.

## 0.17.0 — framing each card's artwork

- **Art framing that stays with the card.** Move, zoom or turn a card's
  picture inside its art window and that card keeps it: switching cards,
  saving and reopening, *Export → Every card*, printing every card and
  tabletop sheets all show each card's art as it was framed. Drag the picture
  on the card to move it; **Card Fields** has a **Zoom** slider under each art
  field and a **Refit** button that fills the window with the whole picture
  again. A new picture in the slot starts at the plain fit, and a card that
  shows the same picture as the one before it no longer inherits its framing.
  Before, a moved or zoomed picture snapped back to the plain fit the moment
  another card was shown. See
  [`docs/CARDS.md`](docs/CARDS.md#framing-a-cards-artwork).

### Fixed

- **Placing artwork, then moving to another card before it had loaded** put
  the picture on the next card and left the card it was placed on without it.
  A card switch now waits for art that is still being placed.
- **A `deck.json` naming a file with a space in it** (`fire card.png`) lost
  that card's copies in the print and tabletop dialogs — the file was there,
  but it was looked for under its web address (`fire%20card.png`).
- **A script inside a workspace picture could call the local API.** An SVG
  from an asset pack, opened on its own from `/files/…`, ran as the app's own
  origin and could write to the workspace. Workspace files are now served
  sandboxed, so their scripts never run.
- **`HEAD` requests skipped the Host and Origin checks** that `GET` has.

## 0.16.0 — deck sheets for virtual tabletops

- **Tabletop deck sheets.** A new **Tabletop** button lays a project's cards —
  or a folder a batch run left in `workspace/exports` — out as the grid
  Tabletop Simulator and similar tables import as a custom deck: up to ten
  across and seven down, the bottom-right slot kept for the face other players
  see while a card is in hand, at most 4096 px on a side (cards are scaled down
  to fit, never cropped). A deck of more than 69 cards becomes several sheets
  with the same card size. Copies are repeated as cards, from the strip's
  Copies box or a folder's `deck.json`; a card back from a folder fills the
  hidden slot and is written beside the sheets as `back.png`. The dialog lists
  each sheet's Width, Height and Number — what the table's import asks for —
  and a `tabletop.json` beside the sheets keeps them. See
  [`docs/TABLETOP.md`](docs/TABLETOP.md).

### Fixed

- **Exporting, printing or rendering while a card was still being shown** — a
  card switch waiting on its artwork — drew the card being left. *Export →
  Every card* and the batch preview then put that card back on screen under
  the other card's place in the list, and the next card switch saved it over
  the other card's words and picture. Every render now waits for the switch.
- **New during a card switch** finished the switch into the blank card: the
  last project's artwork on it, marked as saved.
- **Typing into Card Fields during a card switch** went onto the card being
  left and vanished when the switch finished. Keys are held for that moment.
- **A batch subfolder with a slash in it** (`Core Set/2`) wrote the images to
  `exports/2` — where `Promo/2` would overwrite them — and the per-card
  projects to `projects/core-set-2`, while the status line named a third
  place. The subfolder is now made into one name (`core-set-2`) used for all
  of them, and the status line shows it.
- **A batch run's per-card project files** picked up the artwork path of the
  card on screen when that card's picture could not be loaded, even for rows
  whose art cell was blank.

## 0.15.0 — finding a card in a big set

- **Filter the card strip.** A box beside the card count narrows the strip to
  the cards whose fields contain every word typed — `flying`, `"draw a card"`
  for words that belong together, `type:sorcery` to look in one field,
  `rules:{gem}` to find an icon, `art:wyrm` for a picture, `#12` for the
  twelfth card. ‹ / › and Page Up / Page Down then step through the matches
  only, Enter and Shift+Enter cycle through them from the box, Escape clears
  it and **/** jumps to it. The card on screen stays in the strip, faded, when
  it does not match, so you never lose your place. Filtering is a way of
  looking at the set, not a change to it: order, numbering, exports and prints
  are still the whole set, and nothing is saved. See
  [`docs/CARDS.md`](docs/CARDS.md#finding-a-card).

### Fixed

- **Loading a template or opening a project while a card was still being
  shown** — a card switch waiting on its artwork — finished the switch into
  the new layout: it showed the card being left, words and picture, marked as
  saved, and the next save wrote them into the project just opened. Both now
  wait for the switch to finish.
- **Copy and paste of a field layer kept the field**, so two layers shared one
  slot and the copy carried one card's words or art onto every card.
  Pasting now makes a plain layer, as Duplicate always has.
- **Grouping field layers took them out of Card Fields**, and the next card
  switch saved the card without its words and left them showing over the next
  card. Field layers can no longer be grouped; grouping the layers around them
  works as before.
- **Long batch file names lost their `.png`** — the server cut names at 120
  characters, extension included — and two cards whose names only differed
  past that point overwrote each other. Names are now cut before they are made
  unique, and the server keeps the extension when it shortens one.
- **The local server answered the body of a refused `POST` as a second
  request** (a `POST` outside `/api/`, or one whose `Content-Length` was not a
  number). It now closes the connection, as it already did for other refusals.

## 0.14.0 — bleed made from the card's edges

- **Bleed without redesigning the card.** Print shops trim inside what they
  print and ask for artwork that runs about 3 mm (⅛ in) past the edge. Export,
  Export → Every card and batch runs now take a **Bleed (mm)** amount: the card
  is rendered at its finished size with square corners, and its outermost
  strip is mirrored outwards to make the margin — the border, the frame or a
  full-bleed painting simply carries on. The dialog shows the size you will
  get (3 mm on a 750 × 1050 px card at 300 dpi is 820 × 1120 px).
- **Print sheets make the same bleed.** *Bleed comes from* in the print dialog
  chooses between *Mirrored from the card edges* (new, and the default) and
  *Already in the images*. The first suits every card designed at its finished
  size, which includes everything the print dialog draws itself; until now a
  bleed setting stretched those cards over the bleed, pushing the edge of the
  design past the cut line. See [`docs/PRINT.md`](docs/PRINT.md#bleed).

### Fixed

- **Exported images were a pixel or two off the card's size** — 749 or 751 px
  for a 750 px card, depending on the zoom at the time — so prints came out a
  hair too narrow or too wide. Exports are now exactly the card's size times
  the resolution.
- **Saving with *Embed images* on while switching cards could split the file
  between two cards**: its layout showed one card while it named the other as
  the one on screen, and reopening it put the first card's words over the
  second.
- **Art placed while a card switch was still loading its picture ended up
  beside it**, leaving two images in the slot and a stray one on every card.
  The new art now replaces whatever holds the slot.
- **A layout with a slot called `qty` lost its copy counts on the way back from
  a sheet.** The sheet writes the counts as `copies` in that case, but the batch
  dialog chose the `qty` column as the count. A column that feeds a slot is now
  the last choice for the count.
- **Save as template silently replaced a template of the same name** — and the
  name it suggests is the project's, so this was easy to do, shipped templates
  included. It now asks first, and *Cancel* goes back to the dialog as typed.
- **A card whose art cell held a `/files/…` URL was left out of an embedded
  project** without a word. Such a cell is now read as the workspace path it
  points at.
- **A font file with a `"` in its name never drew**, though it was listed (and,
  for an icon font, its icons appeared in the palette).
- **`tools/build_icon_font.py` refused to build when another font in the folder
  used U+F8FF**, saying only "No icons to build". New icons now take the lowest
  free code point, and the warnings that explain an empty build are printed.

## 0.13.0 — cards to a spreadsheet and back

- **Save as CSV.** A new button in the card strip writes every card in the
  project to `workspace/batch/<project>.csv`: one row per card, one column per
  slot, its copies, and its id. Icons are written by name (`{gem}`), artwork by
  its workspace path, and the file opens cleanly in Excel, Numbers,
  LibreOffice and Google Sheets.
- **…and back again.** Load that sheet in the batch dialog and **Add rows as
  cards** updates the same cards in place — only the mapped columns change, and
  each card keeps its per-card layer changes and its place in the strip. Rows
  without a matching id are added as new cards, as before. Proof-read a whole
  set's rules text in one column, change every cost at once, rebalance the
  counts. See [`docs/CARDS.md`](docs/CARDS.md#the-cards-as-a-spreadsheet-and-back).
- Spreadsheet columns whose names start with `_` are never matched to a slot.

### Fixed

- **Files with `%` in their names could not be opened, and saving could write
  to a different file.** The server decoded workspace paths a second time, so
  a project it listed as `set 100%41.json` was looked for as `set 100A.json`;
  such files could not be read or moved to the bin either.
- **Rebuilding the icon font could give a new icon a removed icon's code
  point**, so cards that used the removed icon silently showed the new one. A
  removed icon's code point now stays reserved (and comes back with the file),
  and the builder says so.
- **A second icon font drew its icons as the first font's.** Both started at
  U+E000, and the canvas draws a shared code point from whichever font comes
  first. The builder now starts a new font after the others in its folder, and
  the editor leaves out an icon whose code point another font already has,
  with a warning in the console.
- **The Icons palette could insert into a text box that was no longer on
  screen** — Properties → Text after the selection changed — so the click did
  nothing visible. It now falls back to the first Card Fields box.
- Workspace files are written exactly as sent, with no line-ending translation
  on Windows.

## 0.12.0 — icons in rules text

- **Icons sit in the text.** Type `{gem}`, `{element-fire}` or any icon's name
  in braces into Card Fields, a spreadsheet cell, Properties → Text or straight
  onto the card, and the symbol appears in the line of text — wrapping,
  shrinking with auto-fit and printing with the words around it. An **Icons**
  palette under Card Fields inserts one at the caret. A name that is not an
  icon is left as typed, so card-number and filename patterns are untouched.
  The sample spreadsheet now uses a few.
- **Your own icons are one command away.** `tools/build_icon_font.py` turns a
  folder of SVGs into a TrueType font (standard library only): filled shapes,
  round-capped strokes and transforms come through, and a rebuild keeps every
  icon's code point so saved cards never change symbol. The shipped
  `Forge-Icons.ttf` is built from the sample icons. Any icon font with named
  glyphs in the Private Use Area works the same way. See
  [`docs/ICONS.md`](docs/ICONS.md).
- **`--allow-host NAME`** lets a server started with `--host` answer to another
  name.
- Toasts are now read out by screen readers, and errors interrupt.

### Fixed

- **A project saved with *Embed images* while one of its pictures was missing
  could never be opened again.** The server's "not found" reply was embedded
  as the picture. A picture that cannot be read is now kept by its path, so the
  project opens again as soon as the file is back.
- **Library files with `#` or `?` in their names could not be placed**, shown or
  reopened — the name cut the address short. Files dropped into the asset
  folders by hand keep their own names, so this was easy to hit.
- **Artwork that would not load was forgotten after a save and reopen.** Its
  path was kept while the card was on screen, but after reopening the project,
  stepping to another card wrote "no art" over it.
- **"Also save an editable project file per card" overwrote projects of the
  same name without a backup.** It now keeps a `.bak`, as an ordinary save does.
- **Opening a dialog from the keyboard left the focus behind it** — on the
  button that opened it — for the Open and Batch dialogs, so Enter opened the
  dialog again.
- **Started with `--host 0.0.0.0`, the server answered to any name at all**,
  which let a web page reach it through its own DNS record. It now answers to
  addresses, this computer's name and `--allow-host` names only.
- **Two saves to the same file at the same moment could fail** with a spurious
  "not found", because both used the same temporary file.
- A request whose body was not a JSON object was answered with a server error
  instead of a plain refusal.

## 0.11.0 — changes for one card

- **A card can change a layer for itself.** Tick **Properties → Layer → Only on
  this card** and moving, resizing, turning, fading or recolouring that layer
  changes it on the card on screen only — a long title set a little lower, a
  badge turned to sit beside unusual art — while every other card keeps the
  layout. The Layers panel marks the layer **this card**; unticking the box puts
  it back as the rest of the set has it. Exporting and printing every card draw
  each card with its own changes, **Duplicate** copies them, and project files
  keep them beside the layout rather than in it, so older versions still open
  the layout. See [`docs/CARDS.md`](docs/CARDS.md#a-change-for-one-card).

### Fixed

- **Saving while a card was still switching saved the wrong card.** Stepping to
  a card whose artwork took a moment to load and pressing **Ctrl + S** at once
  wrote the card being left over the card being shown, and marked the project
  saved. Saving now waits for the switch to finish.
- **Undo pressed during a card switch left two pictures in one art slot**, and
  two undos pressed quickly could land on the wrong step and lose the steps
  after it. Undo and redo now take their turn one at a time and wait for a
  switch to finish.
- **Saving a new project under a name another project already had replaced
  that project without asking.** Two cards both left as *Untitled Card* was
  enough. The first save, and **Save As**, now ask before replacing a file.
- **A layer name typed in Properties was lost** if the next click was on another
  layer on the card. The name is now kept as you type.
- **Raising or lowering several layers at once** did nothing or swapped them,
  depending on the order they were picked in. They now move together as a
  block and keep their order.
- **A font from the library whose file name has a hyphen or underscore**
  (`Caladea-Bold.ttf`) was applied under a name the browser did not know, so
  the text stayed in the default face.

## 0.10.0 — card numbering

- **Cards can number themselves.** Give a text layer a pattern in
  **Properties → Text → Card numbering** — `{n:3}/{total}`, `No. {n} of {total}`
  — and it shows the card's place in the set: `007/060`. In the editor the set
  is the project's card list, so adding, deleting, reordering or switching cards
  renumbers at once; in a batch run, and when exporting or printing every card,
  each row is numbered in order, the same `{n}` its filename uses. `{n:3}` and
  `{total:3}` pad with zeros. While a pattern is set it owns the text: the layer
  cannot be typed into, and the Layers panel marks it `#`.
- **Classic Spell numbers its cards** in the bottom-right corner, and the sample
  spreadsheet no longer types `001`–`006` into its footer by hand.
- The mapping dropdowns in the batch dialog now say which column they are for,
  for screen readers.

### Fixed

- **Typing straight onto the card did not count as a change until you clicked
  away.** Until then the project read as saved, so **Open**, **New**, loading a
  template or closing the tab threw the typing away without asking.
- **The Properties Text box kept the old words after an edit made elsewhere.**
  Change a title in Card Fields (or on the card) with that layer selected, then
  type in the Text box, and the old title came back with your keystroke on the
  end. The box now follows every change.
- **Placing a background or texture left the Layers list out of order.** The
  new layer is sent to the back, but the list still showed it on top, so
  dragging a row there moved a different layer from the one dragged. Properties
  also showed the picture's size from before it was fitted to the card.
- **Locked layers could be moved and deleted from the keyboard.** Picking one in
  the Layers panel and pressing an arrow key or **Delete** moved or removed it;
  the align and distribute buttons moved it too. Locked layers are now left
  where they are, and **Delete** says why nothing happened.
- **A spreadsheet column set to *ignore* was matched again** the next time the
  batch dialog was opened, so its values went back onto every card.

## 0.9.0 — distribute

- **Distribute layers evenly.** Two new buttons at the end of the alignment
  group in the view toolbar, ⋯ and ⋮, space three or more selected layers so the
  gaps between them are equal — across the card or down it. The first layer
  stays where it is and the last ends where the furthest edge was, so a row of
  pips or icons of different widths lines up without measuring. The buttons are
  enabled once three layers are selected; **Alt + Shift + H** and
  **Alt + Shift + V** do the same from the keyboard. One undo step puts them
  back.
- The zoom readout in the view toolbar, which resets the zoom to 100% when
  clicked, can now be reached with **Tab** and used with **Enter** or **Space**.

### Fixed

- **An edit made while a project was saving was marked as saved.** Saving takes
  a moment, and the editor stays live during it; anything typed in that moment
  was not in the file, but the project was marked saved anyway, so New and Open
  would discard it without asking. The project now stays marked unsaved.
- **The export dialog's Cancel and the print dialog's Close could still be used
  while every card was being drawn.** 0.8.0 kept Escape and ✕ waiting for the
  drawing to finish, but the buttons closed the dialog at once, the run then put
  its snapshot over whatever was typed next, and a save pressed mid-run could
  write one card's words over another's. The buttons wait too now, and say why.
- **Escape during Preview first row closed the batch dialog** while the preview
  still held the canvas, so an edit made straight afterwards was wiped when the
  preview finished. The dialog waits for the preview.
- **A layer could not be renamed with a real double-click.** Picking the layer
  redrew the whole list between the two clicks, so the browser never saw a
  double-click; and clicking into the rename box to move the caret ended the
  rename. Selecting a layer now restyles the rows in place.
- **A picture imported from the Fonts tab disappeared.** It was written into
  `assets/fonts`, which only lists font files. It goes to `assets/art` now, and
  the message says where each file went.

## 0.8.0 — copies per card

- **Each card in a project says how many copies the deck wants.** The card
  strip has a **Copies** box for the card on screen; tiles with more than one
  show a `×3` badge, and the strip gives the deck's total when it is not simply
  one of each. A card is still one design, drawn once — the count is used where
  cards are laid out or listed:
  - **Print → Every card in this project** repeats each card by its count, with
    a checkbox to print one of each instead.
  - **Export → Every card in this project** writes a `deck.json` beside the
    images, so the exported folder prints as the same deck. It is rewritten on
    every export, so a list from an earlier export never outlives its counts.
  - **Add rows as cards** takes each card's count from the batch dialog's
    quantity column.
  - **Duplicate** copies the count along with the words.
- A card's count is saved as `qty` on its entry in `cards`, and only when it is
  more than one, so a set of singles saves exactly as before. Older files open
  with every card at one. See [`docs/CARDS.md`](docs/CARDS.md).
- Template rows, saved projects in the **Open** dialog, asset tiles and layer
  rows can now be reached with **Tab** and chosen with **Enter** or **Space**.
  The Open dialog's project list was not reachable from the keyboard at all.

### Fixed

- **Closing the export or print dialog while every card was being drawn threw
  away what was typed next.** The run borrows the canvas and puts it back when
  it finishes, so an edit made in between was overwritten, with nothing on the
  undo stack. Escape and ✕ now wait for the drawing to finish (the batch
  dialog's ask the run to stop and close once it has).
- **A blank art cell in a batch run used the picture on the card on screen.**
  Each row starts from the canvas as it is, and since 0.7.0 that canvas is one
  card of a project, with that card's art in it — so every row that left its art
  blank got that card's picture. A blank art cell now means the layout's own
  art window, as it always said it did, and as **Add rows as cards** already
  treated it.
- **Preview first row** pressed during a batch run unlocked the undo history
  under the run and put a spreadsheet row back on the canvas when it finished.
  Only one run can have the canvas at a time now, and the preview waits.
- Loading a template kept a note of artwork the previous project's card could
  not load, and saved that missing file's name into the new card.
- **Ctrl/⌘ + S** typed while the caret was still in the project-name box saved
  under the old name.
- The dialog's ✕ button now has an accessible name.

## 0.7.0 — multi-card projects

- **A whole set in one project.** A strip under the canvas lists every card in
  the project; click a card, or press **Page Up** / **Page Down**, to put it on
  the canvas. A card is the values in its Card Fields — its words and its
  artwork — and everything else is the layout, which every card shares, so
  moving the frame or changing a font is one edit for the whole set. **+ Card**
  adds an empty card, **Duplicate** a copy of the one on screen; cards can be
  moved along the list and deleted. Documented in
  [`docs/CARDS.md`](docs/CARDS.md).
- **Spreadsheet rows as cards.** The batch dialog's **Add rows as cards** adds
  every row to the project as a card you can go on editing, using the same
  column mapping and asset lookup as a batch run, without rendering anything.
- **Export every card** into `workspace/exports/<project>/`, and **print every
  card** straight onto sheets from the print dialog.
- **Clear** in Card Fields takes artwork out of a slot and puts the placeholder
  it replaced back.
- The project file is now version 2, with a `cards` list and `activeCard`.
  Version-1 projects open as a project of one card and are not rewritten until
  saved; `canvas` means the same in both, so an older version still opens a new
  file as its active card.

### Fixed

- **A project that failed to open could be saved over the one that was open.**
  Opening a file whose artwork had gone from the workspace showed an error, but
  the open card had already been resized and renamed after the file that never
  opened, and was still marked saved — so the next **Save** wrote that into the
  project that was open. A project or template that fails to load now leaves
  everything as it was.
- An undo pressed within a quarter of a second of an edit skipped that edit and
  went back to the one before, and the skipped edit could never be redone.
- A batch preview or run marked a project that had just been saved as unsaved,
  though the card is put back exactly as it was afterwards.
- A font size set in Properties on an auto-fit text layer was taken back the
  next time the text was edited. The size set there is now the size the layer
  fits to.
- **Replace…** on a picture that had not come in through an art slot kept the
  old picture's scale, so a small replacement for a large picture landed at a
  fraction of the size. It now takes the room the old picture had.
- In the print dialog, switching between double-sided and gutterfold ticked
  **Number the sheets** again after it had been unticked.

## 0.6.0 — conditional layers

- **Layers that follow a field**: any layer can now be tied to a field with
  **Properties → Layer → Show this layer**, and is then shown only while that
  field holds something — or, the other way round, only while it is empty. An
  empty spreadsheet cell now takes the ornament behind a field off the card as
  well as the words: the cost gem on a land, the power/toughness plate on a
  spell. It is worked out on every change, so the editor, the batch renderer,
  exports and print sheets all agree without being told. A conditional layer is
  marked `if cost` (or `unless cost`) in the Layers panel, and its visibility
  toggle is handed to the condition. Stored as `tcgShowIf` on the layer;
  documented in [`docs/TEMPLATES.md`](docs/TEMPLATES.md).
- The Classic Spell template has a cost gem and a stats plate that follow their
  fields, and the sample set's sorcery now leaves its stats blank to show it.
- Shipped templates refer to their images by workspace path rather than by a
  URL with the builder's port in it.

### Fixed

- Keyboard shortcuts reached through open dialogs. With focus on a dialog's
  button, **Delete** removed the layer selected behind it, the arrow keys nudged
  it, and **Ctrl/⌘ + O** or **B** swapped the dialog for another — leaving a
  confirmation unanswered or a print run writing into a dialog that had gone.
  The editor's keys now stand aside while a dialog is open.
- **Duplicate** and **copy/paste** of several layers at once put the copies
  hundreds of pixels off the card, because a multi-layer selection holds its
  members' positions relative to itself.
- Images inside a group were saved with the full address the browser had
  resolved, port included, so grouped artwork broke whenever the launcher came
  up on a different port — and **Embed images in project file** skipped them.
  Grouped images are now handled like every other image.
- Two batch rows that filled the filename pattern the same way — `{title}` over
  two printings of one card — wrote the same file twice. The first card was
  lost and the deck list counted the survivor for both. Repeated names now get
  `-2`, `-3` and so on within a run.
- The batch preview reported the default pattern's filename whatever pattern
  was typed.
- `POST /api/write` with the path `.` wrote a temporary file beside the
  workspace folder rather than inside it, and `/api/trash` would try to bin the
  whole workspace. The workspace root is no longer a path either will accept,
  and a failed write no longer leaves its temporary file behind.
- Panel headers could only be opened and closed with the mouse, so a panel left
  collapsed was out of reach from the keyboard. They are now focusable buttons
  that answer Enter and Space and report `aria-expanded`.

## 0.5.0 — deck quantities

- **Per-card quantities**: a batch file can now say how many of each card the
  deck wants. Point **Quantity column** at a column of counts — one called
  `qty`, `quantity`, `count`, `copies`, `number` or `amount` is picked up on its
  own — and the run writes a small `deck.json` beside the rendered images
  recording what it found. The print sheet builder finds that file by itself and
  lays out the right number of copies, so a deck is `4 ×` a card rather than four
  duplicated spreadsheet rows. Each card is still rendered once: the copies are
  made at lay-out time from one decoded image, which costs almost nothing. Untick
  **Repeat each card by its deck quantity** in the print dialog to go back to one
  of each; a folder with no list behaves exactly as it always did. Documented in
  [`docs/BATCH.md`](docs/BATCH.md) and [`docs/PRINT.md`](docs/PRINT.md). No new
  server endpoint.
- Where a folder of card backs holds one per design, the backs are repeated
  alongside the fronts, so "one back per card" still means one per design.
- The sample spreadsheet has a `qty` column, which makes its six cards eighteen.

### Fixed

- Loading a template after opening a project left **Save** aimed at that
  project's file. The top bar had already swapped to the template's name, so
  the next save quietly wrote the template over a project the user had not
  touched, with nothing on screen to suggest it was about to happen. Loading a
  template now starts an unsaved card, as **New** does.
- Reopening the batch dialog showed "No data loaded yet" and an empty column
  map while it still held the whole spreadsheet behind them — so **Render set**
  would render the previous file again, mapped onto slots the current card may
  no longer have. A reopened dialog now shows the data it is holding, and
  re-matches any column whose slot has gone.

## 0.4.0 — card backs

- **Card backs, duplex and gutterfold sheets**: the print sheet builder can now
  put a second side on the paper. **Double-sided** writes a back page after
  every front page, laid out mirrored about the page centre line so each back
  lands behind its own card once the printer turns the sheet over; **gutterfold**
  puts fronts and backs on one page either side of a dashed fold line, with the
  backs upside down, for anyone without a duplex printer. Backs come from a
  folder under `workspace/exports` — one image for the whole set, or one per
  card paired in file order. A **flip edge** setting covers both ways a printer
  can turn the paper, and a **back shift** in millimetres cancels the register
  drift every duplex printer has. Documented in
  [`docs/PRINT.md`](docs/PRINT.md). No new server endpoint.
- Sheets can be numbered in the bottom margin — project name, sheet number and
  which side — so a stack of loose double-sided pages can be paired again.
  Turning on a back mode turns this on with it.
- Repeated cards are decoded once instead of once per copy, which makes a full
  page of a single card noticeably faster to build.

### Fixed

- A batch run that could not put the canvas back afterwards — a piece of
  artwork moved or deleted while the dialog was open would do it — left the
  history lock held. Undo and redo then did nothing for the rest of the session
  and no further edits were recorded, with nothing on screen to say why. The
  same fault was in the batch preview.
- Opening a project replaced the current card without asking, so unsaved work
  disappeared. **New** and **load template** have always asked; **Open** now
  does too.
- `Ctrl/⌘ + Z` while typing in a Card Fields box rolled back the whole canvas
  instead of undoing the typing, and left the box showing text the card no
  longer had. Undo and redo are now left to the field when the caret is in one.
- Importing a picture without the local server running stored it as a `blob:`
  URL, which stops existing when the tab closes — the last place in the app
  where that could happen. It is inlined instead, so the artwork survives a
  reload and a saved project still finds it.
- Dismissing the batch dialog with Escape or the ✕ during a run left the run
  going against a dialog that was no longer on screen and could no longer be
  stopped. Both now cancel it, as the Close button already did.

## 0.3.0 — print sheets

- **Print sheets**: lay finished cards out on A4, US Letter, US Legal, A3 or
  Tabloid at their true physical size, with crop marks or full-page cut lines,
  bleed handling and adjustable margins and gaps. Print the current card
  repeated, or a whole folder rendered by the batch generator. Output is a
  single PDF — which carries a real page size, so "print at 100%" means
  something — or one PNG per page. Reachable from the top bar or `Ctrl/⌘ + P`;
  documented in [`docs/PRINT.md`](docs/PRINT.md). No new server endpoint.

### Security

- The workspace API now checks `Origin` and `Host`. Without them, any web page
  you had open could `POST` to `127.0.0.1` and rewrite your workspace, and a
  DNS record pointed at loopback could read it back. Requests without an
  `Origin` — curl, CI, scripts — are unaffected. `/files/` no longer sends
  `Access-Control-Allow-Origin: *`.
- A request body larger than the limit, or sent chunked, now closes its
  connection instead of leaving the unread bytes to be parsed as the next
  request.

### Fixed

- Artwork picked from disk is copied into the workspace instead of being
  referenced by a `blob:` URL, which stopped existing when the tab closed — so
  a saved project pointed at nothing and the art was gone on reopen, with no
  error anywhere. Affected the image import button, the Card Fields art picker,
  Properties → Replace, and files dropped onto the canvas.
- "Clip to card" could not be switched off again after a reload: the marker
  identifying our clip path was not persisted.
- Snapping did nothing while dragging more than one layer — the members of the
  selection were treated as snap targets and matched themselves at zero
  distance.
- An export that failed left the guide suppressor latched on, so smart guides,
  the safe zone and the bleed guide stayed invisible for the rest of the
  session, and a transparent-background export left the background cleared.
- Escape while renaming a layer committed the rename it was meant to cancel.
- The template browser never highlighted the loaded template: it compared a
  display name to a slug. `/api/templates` now returns an `id`, and the list
  redraws when a template or project is loaded.
- A batch data file with headers and no rows discarded the spreadsheet that was
  already loaded before reporting the error.
- A file disappearing mid-scan no longer fails a whole directory listing.
- Dialogs now trap Tab and are labelled by their title; focus returns to
  whatever opened them. `aria-modal` does none of this on its own.
- `Ctrl/⌘ + O` now opens a project, as the shortcut list always claimed.
  `Ctrl/⌘ + C` and `V` no longer also run the browser's own copy and paste.
  The un-interceptable `Ctrl+N` row was removed from the list.
- Dropped the write-only `tcgLocked` property; lock state already round-trips
  through the Fabric properties the UI actually reads.

## 0.2.0 — batch generation

- **Batch generator**: render a whole set from a CSV/TSV/JSON file. Column-to-slot
  mapping with auto-matching, first-row preview, filename patterns, export
  subfolders, optional per-card project files, live progress and cancel.
  Reachable from the top bar or `Ctrl/⌘ + B`; documented in `docs/BATCH.md`.
- `POST /api/export` now accepts `folder` and `overwrite`.
- New `workspace/batch/` folder with a worked six-card example.
- Added `tools/smoke_test.mjs` and a GitHub Actions workflow: static checks on
  Python 3.8/3.12, module parsing, template validation, a no-remote-assets guard
  and a headless browser smoke test.
- Fixed `.gitattributes` so `run.sh` keeps LF endings on Windows checkouts.

## 0.1.0 — first public build

Initial release: local launcher, workspace file API, Fabric.js 6 editor with
layers, smart guides and undo/redo, template system with named slots, asset
library with font loading, layer effects (gradients, strokes, shadows, blend
modes, image adjustments), project save/open and PNG/JPEG export.
