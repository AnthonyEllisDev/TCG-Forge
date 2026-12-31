# Arranging layers

Everything on a card is a layer. This page covers lining layers up with each
other and with the card, making several layers the same size, filling them
with colour and texture, colouring pictures, and the rulers and guides that keep a layout's lines
in place.

## Align

The six align buttons in the view toolbar (left, centre, right, top, middle,
bottom) move the selected layers:

- **One layer** aligns to the card.
- **Several layers** align to whatever **Properties → Transform → Align to**
  says:
  - **The selection** — the box around all of them (the default). *Align
    left* moves every layer to the leftmost edge among them.
  - **The key layer** — the key stays where it is and the others line up
    with it.
  - **The card** — each layer aligns to the card on its own, as if it were
    selected alone. Handy for centring a title and a stats plate in one go.

The choice is remembered between sessions.

## The key layer

When more than one layer is selected, one of them is the **key layer**: the
one *Align to: the key layer* and *Match* measure from. It is outlined in
gold on the card (only on screen — never in an export) and named in
**Properties → Key layer**.

The key is the **first layer you picked**. Click the plain rectangle, then
Shift-click the others, and the rectangle is the key. In the Layers panel,
Ctrl- or Shift-click adds layers in the same way. A drag-box picks its layers
all at once, from the bottom of the stack up, so its key is the lowest one —
choose another in **Properties → Key layer** at any time.

## Match size

**Properties → Transform → Match the key layer's** gives the other selected
layers the key's **Width**, **Height** or **Both** — the sizes the Width and
Height boxes show for the key. Each layer keeps its top-left corner.

- Boxes and triangles take the size as their own width and height.
- Pictures, ellipses, lines and groups are scaled to it.
- **Text boxes** take the width, and rewrap; their height is whatever their
  words need, so they sit out a height match (the toast says so). A text box
  is never narrower than its longest word. An auto-fit text box refits its
  words to the new width.
- **Locked layers** are left alone, as every arranging command does.
- A layer marked *Only on this card* is matched on this card only, like any
  other change to it.

Each press is one undo step. The size counts a layer's stroke, as the Width
and Height boxes do.

## Distribute

**⋯** and **⋮** (or **Alt + Shift + H / V**) space three or more layers so
the gaps between them are equal. The layer that starts first stays put and
the last one ends where the furthest edge was.

## Space by a gap

When the gaps should be a particular size rather than an equal share — cost
pips 6 px apart, stat icons butted together — type the gap into
**Properties → Transform → Space from the key by** and press
**Across** or **Down**.

- The **key layer** stays where it is.
- The other layers are taken in the order they start (left to right for
  *Across*, top to bottom for *Down*). The ones before the key close up to
  it; the ones after it follow it. Each is set exactly the gap away from its
  neighbour, edge to edge.
- **0** butts the layers together; a **negative** gap overlaps them by that
  much.
- Two layers are enough. A **locked** key still anchors the row; other
  locked layers are left out.
- Only the one axis moves — spacing *Across* leaves every layer's height on
  the card as it was. Align them first if they should share a line.

The gap is remembered between sessions. Each press is one undo step.

## See-through colours

*Properties → Opacity* fades a whole layer: its fill, its border and, for a
text layer, its words. The percent box beside each colour fades that colour
alone — 100 % hides what is behind it, 0 % is clear:

| Colour | Good for |
| --- | --- |
| **Fill** | a rules plate the artwork shows through, with a solid border |
| **Gradient**, one box per end | a fade from the plate into the artwork: 0 % at one end |
| **Stroke** | a soft edge round a badge or a title |
| **Shadow** | a lighter shadow without making it wider |

A colour and its opacity are kept apart: choosing another colour keeps the
opacity, and with several layers selected, a new opacity leaves each its own
colour. A gradient with more than two stops keeps the ones in between as they
are. Turning a gradient that starts clear into a plain fill makes it solid, or
there would be nothing to see.

In the file a see-through colour is written `rgba(255,255,255,0.45)`, a solid
one as hex.

## Texture fills

*Properties → Fill → Texture* tiles a picture through a text or shape layer
wherever its fill would paint: a title in gold leaf, a stats plate in stone, a
banner in cloth. The list offers every picture in `workspace/assets/textures`
(drop a file there, or import it into the *Textures* tab of the Asset Library);
*None* takes the texture off again. *Size %* is how big the picture is tiled,
as a percentage of its own size — 100 draws it pixel for pixel on the card, 50
packs twice as many repeats into the same space.

The words stay words. Every card's own title is drawn in the texture, auto-fit
and arcs work as before, and the texture follows the layer when it is moved,
resized or turned. It appears everywhere the card does: exports, *Every card*,
batch runs, print sheets, card pages, tabletop sheets and the strip's tiles.

The texture is part of the layout, the same on every card, saved with the
project and with a template, and undone like any other change. *Copy style*
takes it along with the fill. The fill itself is kept underneath: it is what
Properties shows and edits, what a card's own colour change sets, and what is
drawn whenever the picture cannot be found — so a texture that was moved or
renamed leaves the layer readable, and Properties names it *(missing)* and
says the fill is drawn instead. With *Embed images* ticked a project carries
the texture's picture inside the file, as it does every other picture.

A texture repeats edge to edge, so a picture made to tile — the same at its
left and right edges, its top and bottom — repeats without a seam. The two
shipped with the sample pack, `gold-leaf` and `stone`, are made that way; the
`hatch-light` and `hatch-dark` overlays are mostly clear and are meant to be
laid over a card as a layer of their own. A see-through texture shows what is
behind the layer through it, as a see-through fill would. A finish mask is cut
from the card as it is drawn, so on a foil layer only the solid parts of its
texture are foiled.

## Colouring a picture

*Properties → Image → Colour* gives a picture a colour of its own, so one
frame, gem or icon serves every faction:

- **Dye — shading kept** multiplies the picture by the colour. White parts
  take the colour, black stays black, and every shade between keeps its
  depth: a grey frame dyed red is a red frame with all its bevels. Pictures
  that already have colour mix with it (gold dyed blue comes out green), so
  tick *Grayscale* first for a clean result — grayscale then a dye is a
  duotone.
- **Paint — shape kept** puts the colour over every pixel the picture has.
  Only its outline and see-through parts are left: a black icon becomes a
  white one, a picture becomes a silhouette.
- **Amount** fades either back towards the picture as it was: a dye at 30 %
  is a tint, paint at 50 % a wash.

The colour is the picture's, like brightness or blur: saved with the project
and with a template, undone like any other change, carried by *Copy style* to
another picture, and drawn in every export, print sheet and tabletop sheet.
On a picture in an art slot it is the slot's, so every card's art wears it.
For a frame in a different colour on each card, add the frame once per
colour and show each one by a field's value (*Properties → Layer → Show this
layer*, see [`TEMPLATES.md`](TEMPLATES.md)). Text and shapes are coloured by
their fill instead.

## Copy style, paste style

Select one layer and press *Properties → Layer → Copy style* (**Ctrl/⌘ + Alt +
C**); then select one or more layers and press *Paste style* (**Ctrl/⌘ + Alt +
V**). Each layer takes as much of the style as it has room for:

| Copied | Text | Shape | Picture | Group |
| --- | --- | --- | --- | --- |
| Opacity, blend, shadow | yes | yes | yes | yes |
| Outline (colour, width, dashes) | yes | yes | yes | — |
| Fill, plain or gradient, and its texture | yes | yes | — | — |
| Typeface, weight, italic, underline, alignment, line height, spacing, icon colours | yes | — | — | — |
| Adjustments (brightness, contrast…) and colour | — | — | from a picture | — |

What makes a layer *that* layer never travels: where it sits, its size and
turn, its words, its slot, condition, numbering, print finish, *Not printed*
mark, auto-fit box and arc — and a text's size, because each text box on a card is sized for its own
words (set it in *Typography*). A gradient is laid across the box it lands on,
so a fade that ran edge to edge on a wide title still does on a narrow badge.

The copied style is kept until another is copied — the layer it came from can
change or be deleted. One paste is one undo step. Pasted onto a picture in an
art slot, the style stays with the slot on every card, as any change made in
Properties does. In a text box **Ctrl + Alt** is left alone, because on many
keyboards it types letters.

## Layers that are not printed

Tick *Properties → Layer → Not printed* and the layer stays on the card while
you work but is left out of every picture made of it: an export, *Every card*,
a batch run, print sheets, card pages, tabletop sheets, finish masks, the card
strip's tiles and every preview. It is marked *not printed* in the Layers
panel.

Print shops hand out a template for each card size — a picture with the cut
line, the bleed and the safe area drawn on it — and say to hide it before
exporting. Put that picture on the card, mark it *Not printed* and leave it
there: it lines every card up and never reaches the printer. The same goes for
a sketch to trace over, or a note to yourself on the card.

The mark is part of the layout, the same on every card, saved with the project
and with a template, and undone like any other change. It works inside a group,
and on an art box: the picture placed in it is not printed either. Words in a
layer that is not printed are never reported as too long to fit. Untick it to
print the layer again.

## Rulers and guides

Rulers run along the top and left of the work area, measuring the card in
pixels at whatever zoom you are at. The pale band on each ruler is the card;
a thin gold line follows the mouse.

- **Add a guide** — drag down from the top ruler for a horizontal guide, or
  across from the left ruler for a vertical one, and let go over the card.
  Letting go while still on the ruler adds nothing.
- **Move it** — every guide has a mark on the ruler that measures it (a
  vertical guide's mark is on the top ruler). Drag the mark along the ruler.
- **Remove it** — drag its mark past the end of the card, or double-click the
  mark.
- **Type it** — **Card Setup → Guides** lists every guide with its position
  in pixels from the card's left or top edge. **+ Vertical** and
  **+ Horizontal** add one down or across the middle of the card, ready to
  type over; **×** removes one and **Clear** removes them all.

While **Snap** is on, a guide being dragged snaps to the card's edges, centre
and safe zone and to the edges and centres of layers, and a layer being
dragged snaps to guides as it does to the card and other layers.

Guides belong to the **layout**, like the card's size: every card in a
project shares them, they are saved in the project file and in a template
saved from it, and adding, moving or removing one is an undo step. Opening a
project or template without guides clears them; **New** starts with none. A
guide that a smaller card size leaves outside the card is dropped. Guides are
drawn only in the editor — never in an export, a batch run, a print sheet or
a tabletop sheet.

**Rulers and guides** in Card Setup, or **Ctrl + ;**, hides the rulers and
the guides together; hidden guides are not snapped to. The choice is
remembered between sessions.

