# The menu before a game

The first thing the player sees is the main menu. It asks which game to play and hands one value, a `LobbyResult`, to `src/main.ts`. Then it is removed and the game is loaded and built. Menu and 3D scene are never there at the same time.

The code calls this part the lobby.

## Files

| File | What it does |
| --- | --- |
| `src/ui/lobby/LobbyRoot.ts` | The main menu, and which screen is shown |
| `src/ui/lobby/routes.ts` | The list of screens and the way back |
| `src/ui/lobby/NewGameFlow.ts` | Steps for a new game |
| `src/ui/lobby/LoadSaveFlow.ts` | Steps for a saved game |
| `src/ui/lobby/EraPicker.ts`, `FactionPicker.ts`, `ModePicker.ts`, `DifficultyPicker.ts`, `SlotPicker.ts` | One step each |
| `src/ui/lobby/MultiplayerFlow.ts` | Screens for online play: `CreateRoomScreen.ts`, `JoinRoomScreen.ts`, `JoinConfirmScreen.ts` |
| `src/ui/lobby/signalingController.ts` | What happens while two players connect |
| `src/ui/lobby/SettingsScreen.ts` | Volume and size of the interface |
| `src/ui/lobby/CreditsScreen.ts` | Who made what is in the game |
| `src/ui/lobby/MenuTitle.ts`, `menu-title.svg` | The logo. `node tools/logo/build.mjs` makes it from the name in `src/content/text/game.ts`, together with the icons and the picture for shared links |
| `src/ui/lobby/LobbyBackdrop.ts` | The pictures behind the menu |
| `src/lobby/types.ts` | `LobbyResult`, `FactionBinding`, `MpHandoff` |
| `src/lobby/bootstrap.ts` | From the result to a running session |
| `src/core/eras.ts` | The maps that can be played |
| `src/content/text/menus.ts`, `connection.ts` | The words |

## Screens

The main menu has five entries: New Game, Load Save, Join Multiplayer, Settings and Credits.

If the game lives under a path of a website, as on lystic.dev, there is also a link back to its home page.

```
New Game ─► which game ─► side ─► single player or multiplayer ─┬─► difficulty ─► starts
                 │                                              └─► host, wait for the other player
                 └─► tutorial: starts at once

Load Save ─► save ─► side ─► single player or multiplayer ─┬─► starts
                                                           └─► host, wait

Join Multiplayer ─► room code ─► what the host has chosen ─► starts
      ▲
      └── an invite link starts here and fills in the code
```

The screens are kept in a stack, and each one carries what has been chosen so far. Going back removes the top one, so earlier choices stay. Esc does the same as the back button, except on the two screens where a player waits for the other one.

Reloading the page always starts at the main menu, also after an invite link.

### Which game

`ERA_REGISTRY` in `src/core/eras.ts` lists what can be played. In the code each entry is an *era*. There are two: `armistice`, the full game, and `tutorial`. The tutorial skips the other steps: the player is the Charter, and the other side does nothing. See [tutorial.md](./tutorial.md).

### Side

The player picks the Charter or the Marshalate, and the other player or the computer gets the other. In a saved game, the side from the save is already chosen, but it can be changed.

### Difficulty

Easy, Medium or Hard, only for a new game against the computer. Medium is chosen at first. A saved game remembers its difficulty. The numbers are in [ai.md](./ai.md#difficulty).

### Saves

The list is described in [persistence.md](./persistence.md#loading-from-the-menu). Saves that this version can't load are shown with the reason and can only be deleted.

## Online play

The host chooses the game and gets a room code of six letters and digits, and a link with that code. The other player opens the link or types the code in, sees what the host has chosen, and the game starts by itself once the two are connected. How the connection is made is in [signaling.md](./signaling.md).

**The host's screen** goes through these states:

| State | Meaning |
| --- | --- |
| `opening` | Asking the relay for a room |
| `waiting` | The code is shown, with buttons to copy the link or the code |
| `connecting` | The other player has joined. If they leave again, it goes back to `waiting` |
| `connected` | The game starts |
| `error` | It failed. The only way on is back to the menu |

**The guest** needs a code before *Connect* works. With an invite link the game connects by itself. If joining fails, the reason is shown and the player can try again. If the host leaves before the start, the screen says so.

The controller belongs to the main screen, because the connection has to survive the change from one screen to the next.

When both are connected, each side hands an `MpHandoff` to `src/main.ts`: the connection, its own player id, and whether it is host or guest.

### The start of an online game

1. Both measure how long a message takes and choose their input delay. See [sessions.md](./sessions.md#input-delay).
2. The host makes the starting state, from a new game or from its save, and sends it to the guest (`src/net/galaxyInit.ts`). The guest never makes its own. So both start from the same state, and a saved game can be played online even though only the host has the save.
3. Both start their session.

## From the result to a game

`src/lobby/bootstrap.ts` has two steps:

1. `resolveLobbyGalaxy` makes or loads the state and decides who plays which side (`FactionBinding`). It is asynchronous because of the database.
2. `bootstrapSession` creates and starts the session. The whole game uses this one place.

In an online game the host's id and the guest's id must be the same on both computers, and so must their sides. Commands are sorted by these ids. Only "which one am I" differs.

Every new game uses the same seed, `DEFAULT_SCENARIO_SEED`, so it always starts from the same state.

If a game can't be started, for example because of a broken save, `src/ui/LaunchErrorScreen.ts` says why and leads back to the menu.

## Settings

Volume and size of the interface. The pause menu has the same controls, and both are stored in the browser. Graphics and keys can't be changed.

## Credits

Who made the music, sounds, pictures and software in the game, and under which license. Some of it may only be used if its makers are named. The list comes from `src/content/credits.ts` and is loaded when the screen opens.

## Behind the menu

`LobbyBackdrop` shows the pictures in `src/assets/art/` one after another, in random order, with a short black pause between them. Every `.jpg` in that folder is used. `node tools/menu-art/render.mjs` makes them from the game's own ships, with one file per picture in `tools/menu-art/scenes/`. An upright window shows only a part of each picture; `FOCUS_X` says which. If pictures fail to load, it waits longer after each try and stops after three rounds. If the player's system asks for less motion, one picture stands still.

Music starts with the first click or key, because browsers don't allow it earlier.
