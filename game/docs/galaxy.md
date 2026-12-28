# The map: one tick, captures and victory

`galaxyTick` in `src/galaxy/tick.ts` is the whole forward motion of the map. It takes the state and the commands for this tick and returns the next state and a list of events. It changes nothing in place and follows [determinism.md](./determinism.md).

Money and building are in [economy.md](./economy.md), moving fleets in [fleets.md](./fleets.md).

## Files

| File | What it does |
| --- | --- |
| `src/galaxy/tick.ts` | The order of a tick, moving fleets, build progress, finding battles and reinforcements |
| `src/galaxy/reducerOrder.ts` | Applies the commands of a tick in order |
| `src/galaxy/reducers/` | One file for each command about fleets, garrisons, upgrades and speed |
| `src/galaxy/buildQueue.ts` | Ordering and cancelling ships |
| `src/galaxy/capture.ts` | Captures |
| `src/galaxy/occupation.ts` | Resistance of a newly captured world |
| `src/galaxy/regen.ts` | Repairs |
| `src/galaxy/economy.ts`, `bankruptcy.ts` | Income, upkeep, bankruptcy |
| `src/galaxy/victory.ts` | Who is out and who has won |
| `src/content/map/` | The worlds: names, places, income, defense, traits |

## The order of a tick

```ts
galaxyTick(galaxy, commands, hostPeerId, currentTimeMultiplier)
```

| # | Step | Function |
| --- | --- | --- |
| 1 | Commands | `applyCommandsInOrder` |
| 2 | Stop here if the game is paused | |
| 3 | Fleets waiting on a longer route start their next lane | `advanceRoutedDockedFleets` |
| 4 | Fleets on a lane move one tick | `advanceFleetTransit` |
| 5 | Fleets that arrive at a running battle become reinforcements | `detectReinforcements` |
| 6 | Build queues move one tick; finished ships join the garrison | `advancePlanetBuildQueue` |
| 7 | Captures | `applyCaptureStep` |
| 8 | Resistance of captured worlds | `applyOccupationStep` |
| 9 | Repairs | `applyRegenStep` |
| 10 | Income and upkeep, once a second | `applyEconomyStep` |
| 11 | Bankruptcy | `applyBankruptcyStep` |
| 12 | New battles | `detectEncounters` |
| 13 | Who is out, who has won | `detectVictory` |

The order matters:

- Commands come first, so a fleet sent this tick also moves this tick.
- Captures come after movement and before money. A fleet counts from the tick it arrives, and a world that changes hands pays its new owner from the same tick.
- Repairs and longer routes look at the battles that were running before this tick.

Steps 8, 9 and 10 only do something once a second, when the tick is a multiple of 30.

## Commands

All commands of a tick are applied one after another, sorted by the id of the player who gave them and then by their place in that player's list. A command that can't be carried out is skipped, and the reason goes into `commandTrace`. The list of commands is in [galaxy-commands.md](./galaxy-commands.md).

Changes of speed are applied last. If there are several, the last one counts. Only the host's are accepted.

## Pause

While the game is paused (`currentTimeMultiplier` is 0), `galaxyTick` applies the commands and returns. `galaxy.tick` doesn't grow and nothing else moves. Orders given during a pause start when it ends.

## Captures

The owner of a world only changes here. Who won a battle doesn't matter, only who is there afterward.

Taking an enemy world has two halves:

```
owned by X ── Y drives X out ──▶ neutral ── Y claims it ──▶ owned by Y
```

`captureProgress` holds who is capturing and how far they are, from 0 to 1. The second half starts from 0 one tick after the first ends.

Each tick, every world is in one of these cases:

| At the world | What happens |
| --- | --- |
| Ships of both sides | Nothing moves |
| Only ships of one side that isn't the owner, strong enough | Progress grows |
| The same, but too weak | Progress falls |
| Only the owner's ships, or none | Progress falls |

Only one side's progress is kept. If the other side arrives alone while progress is left, it has to fall to 0 first.

Docked fleets count, and so does the owner's garrison. Fleets on a lane don't.

### Speed

```
effective = max(0, safeSqrt(power) - defense)
progress += effective / 900
```

- **Power** is the sum of the ships: a frigate counts 1, a cruiser 4, a destroyer 12. That is also the ratio of their prices. Above 25, more ships don't help.
- **Defense** is the world's `defenseRating`, from 0 to 4, plus 1 for the fortress trait, but never above 4. With `effective` at 0 there is no progress at all. Defense 3 needs power 10, defense 4 needs power 17.

| Ships at a world without defense | Power | Time |
| --- | --- | --- |
| 1 frigate | 1 | 30 s |
| 1 destroyer | 12 | 8.7 s |
| 25 or more | 25 | 6 s |

These are the times for one half; an enemy world needs both. Full progress falls to 0 in 10 seconds.

The numbers are `captureBaseRate`, `capturePowerClamp` and `captureDecayTicks` in `src/core/balance.ts`.

### Damage while capturing

While progress grows, one ship of the capturing side loses 1 hit point every 15 ticks. The ships take turns in order of their ids. A lone frigate needs 30 seconds and loses 60 of its 80 hit points. A ship at 0 is gone, and so is a fleet without ships.

### When a world changes hands

At each half, the build queue is emptied without a refund and a `planet-captured` event is sent.

A world that gets a new owner starts with full resistance and earns less until that has worn off; see [economy.md](./economy.md#occupation).

`classifyCaptureState` tells the panels which case a world is in. The rules don't use it, so it has to be changed together with `advanceCaptureForPlanet`.

## Repairs

Once a second, damaged ships repair 1 percent of their full hit points, at least 1. They must be docked at a world of their own side, or in its garrison, with no battle and no capture going on there. That takes about 100 seconds from nothing to full. A repair yard makes it three times as fast.

## Battles

A new encounter starts at a world where both sides have ships and none is running. Docked fleets and the owner's garrison count, fleets on a lane don't. Its id comes from the world and the tick, and its seed from that id and the seed of the game.

A fleet that arrives while a battle is running joins it. See [battle.md](./battle.md).

## Winning

`detectVictory` counts the worlds of each side before and after the tick.

- A side that goes from some worlds to none is out: `faction-eliminated`.
- When one side is left, it has won: `game-victory`.
- If both lose their last world in the same tick, it is a draw: `game-victory` without a winner.

Money doesn't decide a game. `victoryRule` also knows `'core-control'`, but that isn't written, and the game treats it like `'eliminate'`.

## Events

`galaxyTick` returns lists, and `src/app/galaxyHost.ts` sends them on after it has stored the new state.

| List | Sent as | When |
| --- | --- | --- |
| `capturedEvents` | `planet-captured`, and the sound `planet.captured` | A world changes hands, each half |
| `captureProgressEvents` | Sound `capture.progress` | Progress grows |
| `buildQueuedEvents` | Sound `build.queued` | A ship is ordered |
| `buildCompleteEvents` | Sound `build.complete` | A ship is finished |
| `encounterEvents` | `encounter-spawned` | A battle starts |
| `reinforcementEvents` | `reinforcement-arrived` | A fleet joins a battle |
| `eliminationEvents` | `faction-eliminated` | A side has lost its last world |
| `victoryEvents` | `game-victory` | The game is over |
| `shipAttritionEvents` | Not used | A ship is damaged while capturing |
| `commandTrace` | Not used, except in tests | One entry for each command |

`appliedTimeMultiplier` is the new speed, or `null`. Sounds are only sent for what the player can see.

## The map data

`src/content/map/` holds the 40 worlds. `src/content/map/index.ts` says which file holds what. [world.md](./world.md#5-the-map) lists all worlds with their numbers.

`src/core/scenarios/armistice.ts` turns it into the starting state. The lanes come from three steps:

1. The 25 fixed lanes in `routes.ts`.
2. Lanes from each world to its three nearest neighbors. If a world then has more than four lanes, the longest ones that aren't fixed are dropped, but no world goes below two.
3. Two long lanes between random worlds, drawn from the seed of the game. Then the limit of four applies again, and because these two are long, it often removes them.

Every new game uses the same seed (`DEFAULT_SCENARIO_SEED` in `src/lobby/bootstrap.ts`), and with that one neither of the two long lanes is left. So for now every game has the same 68 lanes. With other seeds there are up to 70.

Each side starts with 500 credits and one fleet of two frigates and a cruiser at its capital.

The order of the ids in `ids.ts` is part of the rules: it breaks ties between equally near worlds, and the random lanes are drawn as numbers in that list. Moving a world changes who reaches what first. How to check that is in [baseline.md](./baseline.md).
