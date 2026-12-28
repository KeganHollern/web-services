# Commands, selecting and the controls

What the player can do on the map, how clicks and keys become commands, and in what order the commands are applied.

What moving, splitting and merging do is in [fleets.md](./fleets.md), building and buying in [economy.md](./economy.md), and how commands reach the other player in [sessions.md](./sessions.md).

## Files

| File | What it does |
| --- | --- |
| `src/galaxy/commands.ts` | The 13 commands and what they carry |
| `src/galaxy/reducerOrder.ts` | `applyCommandsInOrder`, which applies them |
| `src/galaxy/reducers/`, `src/galaxy/buildQueue.ts` | What each command does |
| `src/galaxy/selectionStore.ts` | What is selected |
| `src/galaxy/reconcileSelection.ts` | Keeps the selection right when fleets merge or disappear |
| `src/input/marquee.ts` | Left mouse button: click and box |
| `src/input/galaxyHandlers.ts` | Right mouse button, and a function for each command that the panels and keys call |
| `src/input/galaxyKeymap.ts` | Keys on the map |
| `src/input/fleetActionHotkeys.ts`, `timeControlHotkeys.ts`, `cameraKeymap.ts` | The keys for fleets, speed and camera |
| `src/ui/PlanetPanel.ts`, `PlanetUpgrades.ts` | Panel of a world |
| `src/ui/FleetPanel.ts` | Panel of one or more fleets |
| `src/ui/GalaxyHud.ts` | List on the left |
| `src/ui/timeControlBar.ts` | Speed buttons |

## Commands

| Command | Carries | Does |
| --- | --- | --- |
| `queue-build` | `planetId`, `shipTemplateId`, `quantity`, `newOrderIds` | Orders ships |
| `cancel-build` | `planetId`, `orderId` | Cancels an order that hasn't started |
| `upgrade-planet` | `planetId`, `modifierId` | Buys a trait for a world |
| `route-fleet` | `fleetIds`, `destinationPlanetId` | Sends fleets to a world |
| `cancel-route` | `fleetIds` | Turns fleets around |
| `deploy-garrison` | `planetId`, `newFleetId` | Makes a fleet of a garrison |
| `split-fleet` | `fleetId`, `takeShipIds`, `newFleetId` | Splits a fleet |
| `merge-fleets` | `fleetIds` | Joins fleets |
| `transfer-ships` | `fromFleetId`, `toFleetId`, `shipIds` | Moves ships between fleets |
| `scuttle-fleet` | `fleetId` | Scraps a fleet |
| `scuttle-ships` | `fleetId`, `shipIds` | Scraps some of its ships |
| `scuttle-garrison` | `planetId` | Scraps a garrison |
| `time-control` | `mode`: `pause`, `1x`, `2x` or `4x` | Changes the speed |

`route-fleet` and `cancel-route` handle each fleet on its own. If one can't go, the others still do. All other commands are carried out completely or not at all.

Ids of new orders and fleets are made by the player's computer when the button is pressed, for example `<player>-fleet-3`, and travel with the command. That way both computers use the same id.

`queue-build` can order several ships at once, but the panel always orders one.

To add a command, add a type to `GalaxyCommand` in `commands.ts` and a branch in `applyCommandsInOrder`.

### Refused commands

A command that can't be carried out does nothing, and the reason goes into `commandTrace`:

| Reason | Meaning |
| --- | --- |
| `not-owner` | The world or fleet belongs to somebody else |
| `planet-not-found`, `fleet-not-found`, `order-not-found` | It isn't there, or not anymore |
| `ship-not-in-fleet` | One of the ships isn't in the fleet |
| `insufficient-credits` | Not enough money |
| `head-not-cancellable` | The order is already being built |
| `already-installed`, `maximum-defense`, `system-contested` | The trait can't be bought; see [economy.md](./economy.md#traits-of-worlds) |
| `no-hyperlane` | There is no way there, or the fleet is already there |
| `battle-in-progress` | The fleet is in a battle and can't leave |
| `fleet-not-docked` | Splitting, merging and moving ships need docked fleets |
| `fleet-not-in-transit` | Only a fleet on a lane can turn around |
| `fleets-not-co-located` | The fleets are at different worlds |
| `split-takes-all` | A split has to leave a ship behind |
| `transfer-same-fleet` | Both fleets are the same |
| `garrison-empty` | No ships there |
| `not-host` | Only the host can change the speed |
| `fleet-id-collision`, `fleets-not-same-owner`, `invalid-quantity`, `invalid-payload` | The command itself is wrong. The panels don't send these |

### Who may do what

A side can only give orders to its own worlds and fleets. Each command checks that first. `time-control` is only for the host: the other player's buttons and keys are off, and the rules drop the command if it arrives anyway.

### Order

The scheduler puts all commands of a tick in one list, sorted by player id and then by the order in which each player gave them. `applyCommandsInOrder` goes through it once. If two commands get in each other's way, the first one counts, and the second is refused because its conditions no longer hold.

`time-control` is always applied last. If there are several, the last one counts.

## Selecting

A player can have one world selected, or one or more fleets, or nothing. The selection stays on the player's computer. It isn't part of the game state, isn't saved and isn't sent.

After every tick `reconcileSelection` checks it:

| What happened | The selection |
| --- | --- |
| The selected fleet was split | Stays on the old fleet |
| It was merged into another | Moves to that one |
| It was destroyed | Is cleared |
| Some of several selected fleets are gone | Keeps the rest |
| The selected world changed hands | Stays. The panel then only shows it |

## Mouse

| Action | Effect |
| --- | --- |
| Click a world or a fleet | Selects it |
| Click empty space | Clears the selection |
| Drag a box | Selects your own fleets whose middle is inside the box. An empty box clears the selection |
| Shift and click a fleet, on the map or in the list | Adds or removes it |
| Shift and drag a box | Adds the fleets inside |
| Right-click a world with fleets selected | Sends them there |
| Wheel | Zooms to the pointer |
| Drag with the middle button | Moves the map |

A drag starts after 4 pixels. Whether Shift counts is decided when the button is released.

Right-click only sends the fleets that can get there.

## Keys

| Key | Effect |
| --- | --- |
| Arrow keys | Move the map, faster with Shift |
| Space | Pause, and back to the speed before. Host only |
| `,` and `.` | Slower and faster. Host only |
| F | Deploys the garrison of the selected world and selects the new fleet |
| G | Merges the selected fleets, separately at each world |
| S | Splits the selected fleet in half |
| D | Splits off the ships ticked in the panel. If none or all are ticked, splits in half |
| Delete, Backspace | Turns the selected fleets around |
| Esc | Closes the top window. If there is none, clears the selection. If nothing is selected, opens the menu |

Keys do nothing while the player is typing in a text field. The keys for fleets are also off while a window is open.

While the player watches a battle, the camera and speed keys work, and Esc goes back to the map. The others don't work.

B is taken but does nothing. It was meant to open a window for building, and that window doesn't exist.

## Panels

Panels show the state and send commands. They never change the state themselves. Buttons that wouldn't work are disabled and say why in their tooltip. If a command turns out to be impossible at the moment of the click, the button flashes red.

**World:** owner, defense, income and occupation, the capture in progress, buttons to build ships, the build queue, traits, the garrison with *Deploy* and *Scuttle*. One click on a ship orders one. The time next to an order is the time until it is finished, with the orders before it. A world out of sight shows only what the player can know; see [fleets.md](./fleets.md#what-a-side-can-see).

**One fleet:** name, place or time of arrival, and the ships, which can be ticked. Buttons: *Cancel route*, *Split*, *Split half*, *Merge*, *Transfer*, *Scuttle fleet*, *Scuttle selected*.

**Several fleets:** a line for each, a cross to deselect it, and *Merge*.

**Left:** money, captures, worlds, fleets, garrisons and builds. Clicking an entry selects it.

**Top:** Pause, 1×, 2×, 4×.
