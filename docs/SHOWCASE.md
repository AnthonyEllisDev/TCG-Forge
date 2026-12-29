# Showcase pictures

A rulebook shows the hand a player starts with; a set announcement shows five
new cards side by side. **Showcase** in the top bar makes that picture from the
project's own cards, so it never has to be put together by hand in an image
editor — and when a card changes, the picture is one click away again.

## What it does

1. **Style.** *A hand of cards, fanned out* turns the cards about a point
   below them, as a hand holds them, the last card on top. *A row of cards on
   a reflecting floor* stands them side by side, with a faded reflection in
   front of each (untick **Reflection on the floor in front** for a plain
   row). Every card gets a soft shadow.
2. **Cards.** Each card once, in set order. While the card strip is filtered
   to some of the set, **Only the cards the strip filter shows** is offered
   and ticked — filtering the strip (`#3`, `type:creature`, `has:notes`, …) is
   how a handful of cards is chosen. At most twelve cards go into one
   picture; with more, the first twelve are used and the dialog says so.
3. **Size and background.** The cards are drawn at half their own size or at
   their full size. The background is transparent unless **Transparent
   background** is unticked, when the colour beside it fills the picture.
4. **Output.** **Preview** draws the picture in the dialog. **Save picture**
   writes it as `workspace/exports/<project>-showcase.png`; an earlier
   picture of the same name is kept, and the new one gets `-2`, `-3`, ….
   Without the local server it downloads instead.

The cards are drawn exactly as *Export* draws them — every card's own words,
pictures, framing and own changes; layers marked *Not printed* left out — and
with the card's own rounded corners, so a transparent picture has no corners
showing. Copies are not repeated: a showcase shows each card once.

## How it is built

`core/showcase.js` is composition of finished images, like the print and
tabletop sheets. `planShowcase()` is pure arithmetic: each card's centre and
turn in picture pixels, and the picture's size — the box round every turned
corner plus a margin. `composeShowcase()` paints a plan on a canvas;
`buildShowcase()` decodes the card images and does both. The dialog
(`ui/showcasePanel.js`) draws the chosen cards with
`cards.renderCardsByIds()`, the path the print dialog uses for part of a set.
