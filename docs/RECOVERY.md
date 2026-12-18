# Unsaved work kept

A browser tab can die with an afternoon's work in it: the browser crashes, the
launcher window is closed, the computer loses power. TCG Forge keeps a copy of
unsaved work on disk so that none of these costs more than a few seconds.

## What is kept, and when

While a project has unsaved changes — the dot beside its name is lit — the
editor writes a copy of it to `workspace/.recovery/`. The copy is exactly the
file **Save** would write (every card, the layout, the card setup), written a
couple of seconds after you stop editing, and at least every fifteen seconds
while you keep going. Hover over the dot to see when the last copy was kept.

No copy is taken while a batch run, an export or a print sheet is being drawn,
while a card switch is drawing, or while an undo step is loading: the canvas is
then showing something other than your card.

The copy goes away by itself as soon as there is nothing unsaved:

- you **Save** (or **Save As**),
- you start a **New** card or **Open** another project and choose to discard
  the changes.

Each open tab keeps its own copy, so two tabs never write over each other. A
copy is never written over your project file — that file only ever changes
when you save.

## Getting it back

If a session closed without saving, the next start says so twice: a short
notice, and a button in the status bar, **Unsaved work was kept — restore…**.
The button lists every copy that was left behind, newest first, with its card
count, the project file it came from (or *never saved*) and when it was kept.

- **Restore** opens the work as it was, **unsaved**, under the file it came
  from. Look it over, then **Save** to put it back in that file (the file it
  replaces is kept once as a `.bak` beside it, as with any save), or
  **Save As** to keep both. If the card on screen has unsaved changes of its
  own, the list says so: restoring replaces them, as opening a project would.
  The restored work is copied again under this session's name before the
  old copy is removed, so it is never only on screen.
- **Discard** deletes the copy for good. It asks for a second press first.
- **Not now** leaves the copies where they are; the button stays in the
  status bar for this session, and they are offered again next time.

Pictures are referenced from the workspace as in a saved project, unless
**Embed images in project file** is ticked, in which case the copy embeds them
too. A picture deleted since the copy was kept shows the usual placeholder and
is listed under *Missing pictures*.

## Several tabs

A tab opened beside one that is still working sees that tab's copy as well,
which is why the offer is a button rather than a dialog in the way. Restoring
it is harmless — it opens a copy of the other tab's work — and so is
discarding it: the tab still holding that work looks every few seconds, finds
its copy gone and writes it again. The list is read afresh each time the
dialog opens, so a copy another tab has since saved or restored is no longer
offered, and one that goes while the dialog is up says so when pressed.

## On disk

```
workspace/.recovery/
└── mxjd7u4i-r5p6cy.json     one per tab that has unsaved work
```

```json
{
  "format": "tcgforge.recovery",
  "version": 1,
  "savedAt": "2026-12-11T19:14:50.000Z",
  "path": "projects/my-set.json",
  "project": { "format": "tcgforge.project", "...": "the project, as saved" }
}
```

`path` is the project file the work belongs to, or `null` for one never saved.
`project` is an ordinary project file: copied out on its own, it opens with
**Open → Load from file…**. The folder is created with the rest of the
workspace, hidden from every file list in the app, and ignored by git.

Copies are removed through `POST /api/forget` (see [`API.md`](API.md)), the
only delete in the app that does not go to `workspace/.trash/`, and the only
one that can reach nothing but this folder.
