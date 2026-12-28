# Style guide

How everything in Armistice looks. The ship style is called "Spearheads". Names and story are in [world.md](./world.md). How to build a ship is in [ship-recipe.md](./ship-recipe.md).

Pictures of the ships in the game are in `tools/ships/renders/`: `charter-ships.jpg` and `marshalate-family.jpg` show all six, and each ship has its own sheet, such as `charter-frigate.jpg`.

## The rule

A ship must read as a warship in half a second: this is the front, those are the engines, it is huge. Shape first, then light and dark, then detail. If a shape needs an explanation, change the shape.

## The two sides

| | The Charter | The Marshalate |
|---|---|---|
| Feeling | Fast, elegant, exact | Heavy, hard, patient |
| Lines | Long curves, no hard corner on the outline | Straight facets, chiselled, no curves |
| Prow | One needle, a shorter second one below | Two prongs around a heavy gun |
| From above | A swallow: arms sweep back from a slim neck, with gaps you can see through | An axe: broad shoulders with a barb behind, then a second, smaller pair |
| Top | Layered decks that rise to a low, raked bridge aft | Stepped armor that rises to a wedge-shaped bridge aft |
| Engines | Round, in smooth collars, blue | Angular housings, orange |
| Accent | A blue line that follows the outer curve, a chevron at the neck | An amber edge on the shoulders, bands on the prongs |

Seen as black shapes, the Charter is open and curved, the Marshalate closed and angular. That has to hold for every class.

## Colors

| Use | Charter | Marshalate |
|---|---|---|
| Side color, for the screen | `#4FA3FF` | `#E0A030` |
| Hull | `#E6EAEF`, `#D3DAE2`, `#B4BFCC` | `#97A4B8`, `#76839A`, `#6C788E` |
| Hull, shaded areas | `#76828F`, `#566270` | `#525B6B`, `#4A5261` |
| Machinery and gaps | `#38414D`, `#1D232C` | `#2C323B`, `#13161B` |
| Edges | `#A3AFBD` | `#B3C0D4` |
| Accent on the hull | `#2F86F2` | `#E0A030` |
| Windows | `#D9ECFF` | `#FFC061` |
| Engine: core, glow, edge | `#F4FBFF`, `#79C6FF`, `#1C6AE6` | `#FFF6E0`, `#FFAE45`, `#F0560F` |

- The accent goes in at most three places on a ship.
- The game tints one side cool and the other warm. The hull colors above already allow for that.
- Shots and engine glow use the engine colors of their side: blue-white and orange. No green and no red bolts.

## The three classes

| | Length | What it keeps from the destroyer |
|---|---|---|
| Frigate | 70 to 80 | The prow and one pair of swept arms or shoulders. One or two engines. No separate bridge tower |
| Cruiser | 125 to 135 | Prow, arms or shoulders, one raised tier. The Marshalate cruiser has the gun, smaller |
| Destroyer | 205 to 210 | Everything, and the only one with a second prow (Charter) or a second pair of shoulders (Marshalate) |

A class must be recognizable by its black shape alone, not only by its size.

## Scale

- Main turrets are small, in rows along the shoulders. A big turret makes a big ship look like a fighter.
- Windows are tiny, in long lines along the decks, never spread evenly over the hull.
- Detail sits in clusters: trenches between decks, the inside of the arms, around the engines. The large outer surfaces stay calm.
- Nozzles sit deep in shaped housings, one large with one or two small ones.

## At battle distance

A destroyer is about 65 pixels long at normal zoom. Checked in the running game with all six ships:

- Shape, hull tone, accent line and engine glow still read. Windows and turrets don't.
- **Fine dark lines turn into grain**, on white hulls most of all. Keep gaps and seams on top surfaces few, light and not too thin.
- **Dark hulls sink into dark space.** The top planes of the Marshalate need clear steps in tone, and the lighter edges are what draw its outline.
- Plates lying less than 0.4 units above each other can flicker. Leave more room.

## Limits for each ship

| | Triangles | File |
|---|---|---|
| Destroyer | 45,000 | 130 KB |
| Cruiser | 25,000 | 80 KB |
| Frigate | 15,000 | 50 KB |

Two materials. With about 90 ships in one battle, the game ran at 60 frames a second on an Apple M1 Pro. Slower computers weren't tested.

## Stay away from

- Boxes, slabs, containers, buildings, sailing masts, anything that needs a caption
- Fins that make it a jet, a glass canopy, a shiny rounded bridge that makes it a yacht
- Shapes people know from a film, series or game

## Everything else

- **Menu pictures and backdrops:** deep black space, one light source, cool blue on one side against rust and amber on the other, a planet's edge or thin clouds of gas. Quiet, large and serious. The ships are the only thing with hard detail.
- **Panels in the game** keep their layout. Colors come from the table above.
- **Writing** follows [section 9 of world.md](./world.md#9-style).
