# Saved games

Games are saved in the browser, in IndexedDB. Nothing is sent to a server. A save holds the state of the map, all running battles and a little about the game. After loading, the game goes on exactly as if it had never been interrupted.

## Files

| File | What it does |
| --- | --- |
| `src/persistence/types.ts` | What a save looks like, `CURRENT_SAVE_VERSION`, the messages for saves that don't load |
| `src/persistence/codec.ts` | Turns a game into a stored record and back |
| `src/persistence/validate.ts` | Checks a save before it is used |
| `src/persistence/support.ts` | Whether this version of the game can load it |
| `src/persistence/db.ts` | Reads and writes IndexedDB |
| `src/persistence/battleCodec.ts` | Running battles |
| `src/persistence/resume.ts` | Collects the running battles for a save |
| `src/persistence/autosave.ts` | Saves by itself |
| `src/ui/SaveMenu.ts` | Window for saving during a game |
| `src/ui/lobby/SlotPicker.ts` | List for loading and deleting |

## What is in a save

`SavedGame`:

| Field | Meaning |
| --- | --- |
| `version` | `CURRENT_SAVE_VERSION`, now 2 |
| `savedAtTick` | The tick. It has to match the one in the state |
| `savedAtMs` | The date and time, for the list. The rules never read it |
| `payload` | The whole `GalaxyState` |
| `activeBattles` | One entry for each running battle |
| `hostFactionId` | The side of the player who hosts |
| `spDifficulty` | The difficulty, in games against the computer |

Not saved: the selection, the camera, the speed, sounds, the connection, and commands that haven't been carried out yet. A computer player starts planning anew after loading.

In the database, each save has a small `meta` part next to the JSON text, so that the list can be shown without reading whole games.

## Versions

A save from another version of the format can't be loaded. **There are no upgrades of old saves.** The list shows such a save with the reason, and it can be deleted.

Raise `CURRENT_SAVE_VERSION` whenever an old save would load wrongly: when a field, an id or the meaning of a value changes. Fields that may be missing don't need it.

## Loading

`loadGame` returns the save or the reason why it doesn't work. It doesn't throw for a bad save.

| Reason | When |
| --- | --- |
| `version-too-old`, `version-too-new` | Another version of the format |
| `unsupported-era` | A map this version doesn't have |
| `corrupt` | The slot is empty, the text isn't JSON, a field is missing or has the wrong type, the ticks don't match, or a battle doesn't fit its encounter |

The version is checked first, then the shape, then the map. The messages for the player are in `LOAD_ERROR_STRINGS`.

## Slots

A slot is a name with a save under it. Two names are reserved: `autosave` and `quicksave`. The player can choose others with up to 64 letters, digits, spaces, `-` and `_`.

The database is called `space-strategy-saves`, with one store, `saves`. **Don't rename it:** all saves of all players would be lost. The name doesn't depend on the name of the game.

Each write is one transaction. The text is made before it starts, so a failure leaves the old save as it was.

## Running battles

A `SavedBattle` has the id and seed of the encounter, the tick, and every ship and shot. Values that depend only on the ship class, such as armor and weapon, are not stored but taken from `src/core/balance.ts` again.

The battle code sorts by the ids miniplex gives to its entities. So a loaded battle needs exactly the same ids, and the next new one has to be the same too. Miniplex has no function for this, so `forceEntityIds` writes into its private fields and then checks the result. It throws if a new version of miniplex works differently.

If the target of a ship no longer exists, the ship looks for a new one.

On loading, `src/app/galaxyHost.ts` turns each saved battle into a world with `rehydrateBattleWorld` and starts it through the scene manager, the same way as a new battle. `rehydrateActiveBattles` in `resume.ts` does the same for tests only.

The tests in `src/persistence/__tests__/` (`battleResume.test.ts`, `cycleStress.test.ts`) save and load a game with running battles and compare it with one that was never saved.

## Saving by itself

`createAutosaveSubscriber` writes the slot `autosave` one second after the last of these:

- a game has started or was loaded,
- a battle has ended,
- a side has lost its last world.

If the connection to the other player breaks, it saves at once. After somebody has won, it stops, because a finished game couldn't be finished again after loading.

A failed write goes to the console and doesn't disturb the game.

## Saving by hand

*Save game* in the pause menu opens the window: a quick save, a new name, or one of the existing saves. Writing over a save needs a second click.

Against the computer, the game stops while it is being saved.

## Loading from the menu

The list has the automatic and the quick save at the top and all others below, newest first. Each row shows the name, the tick, both sides and how many worlds they have. Deleting needs a second click.

What happens after a save has been chosen is in [lobby.md](./lobby.md).
