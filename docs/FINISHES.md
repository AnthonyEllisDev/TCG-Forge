# Foil and spot gloss

A print shop that foils or varnishes part of a card — a foil border, a
glossy title, a shining set symbol — needs to be told exactly where. Every
shop asks for it the same way: a second file the size of the card artwork,
**white everywhere except solid black where the finish goes**, lined up with
the card pixel for pixel. TCG Forge writes that file for you from the card
itself.

## Marking a layer

Select the layer and choose **Properties → Layer → Print finish**:

- **Foil** — a metallic foil stamp or foil layer.
- **Spot gloss** — spot UV, raised gloss, or any clear coating.

The Layers panel marks such a layer `foil` or `spot gloss`. The finish is
part of the layout, like the font or the fill: every card in the project
shares it, it is saved with projects and templates, and undo takes it back.

**Masks…**, beside the box, shows the masks of the card on screen before
anything is exported.

## What goes into the mask

The mask is the finish **as it is seen on the card**:

- Everything a finish layer draws is in it — a picture's own transparency is
  respected, so a frame PNG with a clear art window is foiled around the
  window, not over it. A text layer is foiled in the shape of its letters.
- **A layer drawn over a finish layer is cut out of it.** Words on a foil
  banner are printed in ink, not foiled. To foil the words instead, give the
  words the finish.
- The finish layer's own **opacity and shadow are ignored**, and so is a
  see-through fill or stroke colour: they are how it looks in ink, not where
  the press lays the finish. A foil frame faded to 20 % on screen is still
  foiled in full. (A gradient that fades out is a shape, and is foiled where
  it is more than half there.)
- **A layer hidden on a card by its field is left out** of that card's mask
  (see [conditional layers](TEMPLATES.md#conditional-layers)). A foil set
  symbol shown only when `rarity` is `mythic` gives only the mythic cards a
  foil mask — a card none of whose finish layers is shown gets no mask at
  all.
- Edges are decided at half coverage: a pixel is either finished or not.

Foil and spot gloss each get a mask of their own, and a layer of one finish
cuts the other out where it lies above it — most shops cannot lay the two on
the same spot.

## Exporting

When any layer carries a finish, **Export** and the **Batch** dialog offer
*Also write a finish mask per card* (ticked):

| Exporting | The card | Its masks |
| --- | --- | --- |
| The current card | `exports/bolt.png` | `exports/bolt-foil.png`, `exports/bolt-gloss.png` |
| Every card in the project | `exports/core-set/001-bolt.png` | `exports/core-set-masks/001-bolt-foil.png` |
| A batch run into a subfolder | `exports/promo/007-dragon.png` | `exports/promo-masks/007-dragon-foil.png` |

Masks of a folder of cards go into a folder of their own beside it, so the
folder of cards stays a folder of cards — the print and tabletop dialogs take
every picture in a folder, and a mask is not a card.

A mask is always a PNG, at the same resolution as the card, and with the
same **bleed**: the bleed is mirrored from the mask's edges exactly as it is
from the card's, so a foil border runs into the bleed like the border it
covers. Without the server, masks download beside the card.

## Sending them to a shop

Check the shop's own guide — the details vary:

- Most want the mask **pure black (100 % K) on white**, which is what is
  written. Some ask for the black as a named spot colour, or for the mask as
  a vector PDF; open the PNG in your layout or vector tool and convert it
  there.
- Hot foil usually may not cover most of a card or run off more than a
  couple of its edges; very thin lines may not take the finish.
- Print sheets, card pages and tabletop sheets are not given masks: a shop
  that finishes cards takes one image per card, which is what *Every card*
  writes.
