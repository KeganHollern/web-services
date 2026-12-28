# Architecture

How the parts of the game fit together. Each part has its own document; the list is in [README.md](./README.md).

The game runs in two layers:

- **The map.** `galaxyTick` in `src/galaxy/tick.ts` moves fleets, builds ships, captures worlds, pays income and decides who has won.
- **Battles.** When both sides meet at a world, a separate simulation in `src/battle/` fights it out ship by ship. Survivors go back to the map.

Both run at 30 ticks a second and follow the rules in [determinism.md](./determinism.md): the same commands give the same result on every computer. Drawing, sound and the panels only read the state. They never change it.

Every game is a `Session` with two players. A game against the computer is a game between a person and an `AiPeer`. A game online is a game between a person and a `WebRtcPeer`. The rules don't know which it is.

## The game in five steps

1. The player selects worlds and fleets and gives commands: move, build, deploy, set the speed. See [galaxy-commands.md](./galaxy-commands.md).
2. Every tick, fleets move along the lanes, build queues advance, and once a second each side gets income and pays upkeep. See [fleets.md](./fleets.md) and [economy.md](./economy.md).
3. If both sides are at one world, a battle starts there. See [battle.md](./battle.md).
4. A side that is alone at a world captures it over time. Winning a battle doesn't change the owner by itself. See [galaxy.md](./galaxy.md).
5. A side without worlds is out. The last side with a world wins.

The main map has 40 worlds. Each side starts with two, and 36 are neutral.

## Folders

```
src/
├── main.ts        the start: opens the menu and loads the rest when it is needed
├── app/           the running game: builds the scenes, the session and the panels, and connects them. Also loading and the test pages
├── content/       names, texts, map, ships, music, sounds, backdrops
├── core/          types, numbers, clock, random numbers, scenarios, replay. No DOM
├── galaxy/        the rules of the map, and the map scene
├── battle/        the rules of battles, and the battle scene
├── session/       lockstep: Session, Scheduler, Peer
├── net/           online play: WebRTC and the relay client
├── ai/            the computer player
├── lobby/         turns the choices in the menu into a session
├── render/        scenes, cameras, instanced ships, effects
├── assets/        loads models, builds the simple shapes
├── ui/            panels, menus, tutorial
├── audio/         music, sounds, mixer
├── input/         mouse and keyboard
└── persistence/   saved games
```

Each folder except `app/` has an import alias: `@core`, `@galaxy`, `@content` and so on. The aliases are listed in `tsconfig.json` and again in `vite.config.ts`. The test configs that don't use `vite.config.ts` repeat them too.

## Files to start with

| File | What it holds |
| --- | --- |
| `src/core/types.ts` | The shapes of the state: `GalaxyState`, `Planet`, `Fleet`, `ShipInstance`, `Encounter`, `BattleConfig`, `BattleResult` |
| `src/core/balance.ts` | Every number of the rules |
| `src/core/clock.ts` | The 30 Hz clock, the only place in the rules that reads real time |
| `src/core/eras.ts` | The two entries of the new game menu: `armistice` and `tutorial` |
| `src/core/scenarios/armistice.ts` | Builds the starting state from the map in `src/content/map/` |
| `src/core/scenarios/tutorial.ts` | The same for the tutorial's four worlds |
| `src/galaxy/tick.ts` | One tick of the map |
| `src/core/seedBattle.ts`, `src/core/applyBattleResult.ts` | From the map into a battle, and back |
| `src/battle/scene.ts` | One battle |
| `src/render/sceneManager.ts` | Holds all running battles and switches the view between them and the map |

## Libraries

| For | Library |
| --- | --- |
| 3D | Three.js |
| Battle entities | miniplex. The map is plain data and doesn't use it |
| Panels and menus | Solid, with `solid-js/html` templates |
| Store for the map state | Zustand |
| Sound | Howler |
| Saved games | idb, over IndexedDB |
| Random numbers | seedrandom, wrapped in `src/core/rng.ts` |
| Events | mitt |
| Development panels | stats.js, lil-gui |
| Build and tests | Vite, Vitest, Playwright |

There is no physics engine. Battle movement is simple steering, which is cheaper and gives the same result everywhere.

## The state

The types in `src/core/types.ts` are read-only data. Reducers return new objects and don't change old ones.

`GalaxyState` holds `tick`, `rngSeed`, `era`, `factions`, `planets`, `fleets`, `hyperlanes`, `encounters`, `techState` and `victoryRule`.

- **`Planet`** is a world. `ownerId` is `null` while it is neutral. The build queue is `production.queue`. Income, defense and traits come from the map.
- **`Fleet`** is either docked at a world or in transit on a lane. `transitProgress` counts whole ticks. `route` holds the worlds still ahead. A fleet always has at least one ship.
- **`ShipInstance`** has a class (`frigate`, `cruiser`, `destroyer`), hit points and `xp`.
- **`Encounter`** is a running battle: where, who, since when, and its random seed.

Some parts exist only in the types: `Hazard`, `TechNode`, `TechProgress`, `UnitTemplate`, the outcome `'retreat'` and the victory rule `'core-control'`. Nothing uses them.

## Between the map and a battle

```
GalaxyState + Encounter ── seedBattle ──▶ BattleConfig ──▶ battle
GalaxyState (new) ◀── applyBattleResult ── BattleResult ◀──┘
```

- `seedBattle` collects the ships of both sides at the world, docked fleets and garrison, sorted by id. It gives the battle its own seed, made from the game's seed and the battle's id.
- `applyBattleResult` puts the survivors back into their fleets and garrison, removes empty fleets and ends the encounter. It doesn't touch the owner or the capture.
- Survivors get 1 `xp` inside the battle (`src/battle/scene.ts`). The panels show it; the rules don't use it.

## One tick

`src/app/galaxyHost.ts` connects the session to the rules through a `SimAdapter`. When the commands of both players for a tick have arrived, it:

1. runs `galaxyTick` and stores the result,
2. advances every running battle by one tick,
3. starts new battles and adds reinforcements,
4. sends events to the sounds, the autosave and the panels,
5. sets the clock to the speed the host has chosen.

A new battle takes its first step one tick after it starts. While the game is paused, commands are still accepted but neither the map nor the battles move.

See [sessions.md](./sessions.md) for the lockstep part and [galaxy.md](./galaxy.md) for the order inside `galaxyTick`.

## Pages for development

`?scene=` in the address opens a scene without the menu:

| Address | Shows |
| --- | --- |
| `/?scene=galaxy` | A new game against the computer |
| `/?scene=battle` | A battle, with a debug panel to pause, step, reset and add ships |
| `/?scene=gallery` | The simple shapes that stand in for missing models |
| `/?scene=shipgallery` | The ship models side by side |
| `/?scene=audio` | Buttons that switch the music |
| `/?scene=cube` | A cube, to check that drawing works |

## Known gaps

- Bankruptcy has a penalty in battle, but nothing switches it on. See [economy.md](./economy.md).
- The `B` key is registered for a build menu that doesn't exist, so it does nothing.
- `rehydrateActiveBattles` in `src/persistence/resume.ts` is only used by tests. The game restores battles in `src/app/galaxyHost.ts`.
- `techState` is part of every saved game but always empty.
