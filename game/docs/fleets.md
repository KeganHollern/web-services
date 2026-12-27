# Fleets

A fleet is one or more ships of one side. It is either docked at a world or on a lane between two worlds. New ships wait in the garrison of the world that built them and become a fleet when the player deploys them.

The commands, the mouse and the keys are in [galaxy-commands.md](./galaxy-commands.md), the order of a tick in [galaxy.md](./galaxy.md), and what happens when fleets meet in [battle.md](./battle.md).

## Files

| File | What it does |
| --- | --- |
| `src/core/types.ts` | `Fleet`, `FleetLocation`, `ShipInstance`, `ShipClassId` |
| `src/core/balance.ts` | Every number of the three ship classes |
| `src/galaxy/pathfinding.ts` | `findPath`, the way over several lanes |
| `src/galaxy/tick.ts` | Moving fleets, and how long a lane takes |
| `src/galaxy/reducers/` | One file for each command |
| `src/galaxy/visibility.ts` | What a side can see |
| `src/galaxy/fleetName.ts` | The name of a fleet |
| `src/galaxy/scene.ts` | Fleets on the map |

## Data

A `Fleet` has:

| Field | Meaning |
| --- | --- |
| `id` | Stays the same for as long as the fleet exists |
| `ownerFactionId` | The side. Only that side can give it orders |
| `location` | `docked` at a world, or `transit` from one to another |
| `ships` | At least one. A fleet that loses its last ship is removed in the same step |
| `route` | The worlds still ahead after the current lane. Missing if there are none |

A ship has an id, a class, its current and full hit points, and `xp`, the number of battles it has survived. The panels show `xp`, and nothing else uses it.

`transitProgress` counts whole ticks on the lane. The fleet arrives when it reaches the length of the lane in ticks.

## Ship classes

There are three. Each side has its own ships and names for them, with the same numbers.

| | Frigate | Cruiser | Destroyer |
| --- | --- | --- | --- |
| Price | 150 | 600 | 1,800 |
| Build time | 22 s | 50 s | 90 s |
| Upkeep per second | 2 | 8 | 18 |
| Hit points | 80 | 240 | 800 |
| Capture power | 1 | 4 | 12 |

The numbers for battles are in [battle.md](./battle.md#ships-and-weapons).

## Moving

### The way

`route-fleet` sends fleets to any world that can be reached, not only to a neighbor. `findPath` looks for the way with the fewest lanes, and among those for the fastest. If two are equal, the id of the world decides.

The number of lanes comes first because a fleet docks at every world on the way, and at an enemy world that can mean a battle. So a neighbor is always reached directly, even if a detour would be faster.

The map uses the same function to check whether an order is possible, so it never offers something the rules refuse.

### Time

```
ticks = max(1, ceil(squared distance / 62))
```

The number 62 is `TRANSIT_TICKS_PER_SQDIST` in `src/galaxy/tick.ts`. Because the distance is squared, a lane of twice the length takes four times as long. At 1×, half of the lanes take about 3 seconds or less, and the longest takes 23. All classes are equally fast.

### Longer ways

A fleet docks at each world on its way for one tick. Captures and battles can happen there. In the next tick `advanceRoutedDockedFleets` sends it on. It stays where it is, and forgets the rest of the way, if a battle holds it.

### New orders on the way

- **Docked, or sent off during a pause and not moved yet:** the way is planned again from where it is.
- **On a lane:** the fleet finishes the lane and goes on from there. If the new goal is the world it is flying to, it stops there.

`cancel-route` turns the fleet around on its lane. It takes as long back as it has been flying, and then stays there.

### When a fleet can't leave

A fleet at a world where its side is in a battle can't leave until the battle is over (`battle-in-progress`).

## Splitting, merging, moving ships

`split-fleet`, `merge-fleets` and `transfer-ships` only work with docked fleets, and with fleets at the same world.

- **Split:** some of the ships become a new fleet. At least one has to stay.
- **Merge:** all fleets become one. It keeps the id that comes first in the alphabet, and so the name of that fleet.
- **Transfer:** ships move from one fleet to another. A fleet that gives away all its ships is gone.

`deploy-garrison` turns the whole garrison of a world into one fleet. To send only a part, deploy and then split.

## Scrapping ships

`scuttle-fleet`, `scuttle-ships` and `scuttle-garrison` remove ships without a refund. That saves their upkeep, which can get a side out of bankruptcy. Fleets can be scrapped on a lane too.

## What a side can see

A side sees every world it owns or has a docked fleet at, and all worlds one lane away from those. A sensor array adds one lane. A fleet on a lane only shows the surroundings of the world it left, so nobody can scout by sending a fleet and calling it back.

An enemy fleet is visible at a visible world, or on a lane with a visible end.

This is only about what the screen shows (`src/galaxy/visibility.ts`). Both players' computers know the whole state, and so does the computer player. The rules must not use it, since the two players see different things.

## Names

`fleetDisplayName` picks an officer and a number for each fleet from its id, with the words in `src/content/text/fleet-names.ts`: "Akande's First Fleet" on one side, "First Convoy, Reeve" on the other. A split gives the new fleet a name of its own. The name is only shown and never stored. [world.md](./world.md#7-fleets) has the thinking behind it.

## On the map

A fleet on a lane is drawn between the two worlds according to its progress. A selected fleet gets a ring and a line along the way still ahead. The map doesn't show how many ships a fleet has; the panel does.
