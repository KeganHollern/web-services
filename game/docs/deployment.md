# Building and hosting

There are two parts. The game is a folder of files that any web server can send. Online play also needs [the relay](#the-relay), which is part of the website's server.

## Building the game

```sh
pnpm install
pnpm build
```

puts the game into `dist/`. `pnpm preview` shows that folder locally. The build is about 60 MB, 43 MB of it music. The code is 1.2 MB, or 0.34 MB compressed. The menu needs 0.05 MB of that.

Pictures, models, music and sounds are stored with Git LFS. Without it, the repository holds small text files in their place and the build has no pictures and no sound.

### Under a path

```sh
pnpm build --base=/armistice/
```

The path begins and ends with a slash. `--base=./` doesn't work: if the player leaves out the last slash in the address, the page stays black.

Vite corrects the addresses in `index.html` and of every imported file. It can't correct an address that is written as text in the code. So:

- Put new files in `src/content/` or `src/assets/` and import them.
- For a file in `public/`, use `publicUrl()` from `src/assets/url.ts`.

### Settings

They are read while building and end up in the public files, so none of them may be a secret. `.env.example` has a template for the first one; copy it to `.env.local`.

| Variable | What it does | Without it |
| --- | --- | --- |
| `VITE_SIGNALING_URL` | Address of the relay. Must begin with `wss://` if the game is on an `https://` page | `/api/game/ws` on the server that sent the page |
| `BUILD_ID` | Name of this version | The commit from Git, or `unknown` |

On lystic.dev the `Dockerfile` of this repository builds the game. It makes `BUILD_ID` from the files in this folder, so the version only changes when the game does.

`?stats=1` in the address shows the frame counter in any build, `?stats=0` hides it.

### What loads when

| When | What |
| --- | --- |
| At once | The menu, its font and one picture |
| When the menu is idle, or the player starts a game | Three.js, the map, the battle code, the fleet markers |
| When the map stands, or a battle begins | The ship models |
| When a battle begins | Its background picture |
| When it is first heard | Each sound. Music plays while it loads |
| When a player opens or joins a room | The code for online play |
| With `?scene=` | The test pages |

`src/app/downloads.ts` does this with `import()`. If the browser saves data (`navigator.connection.saveData`), nothing is loaded early. Brave doesn't tell.

While the player waits, the page says "Loading…". If a download fails, it says so and offers to try again or to go back.

The build stops if Three.js or the battle code gets into the first script (`smallFirstScriptPlugin` in `vite.config.ts`). In the build, a file in `src/` that is imported without taking anything from it is left out. A file that has to run just by being imported belongs into `src/main.ts`.

### New versions

The build writes its version into the code and into `version.json`. A running game asks for that file every 5 minutes and whenever the player comes back to the tab. If the version is different, a bar at the top says that there is a new one, with a button to reload. It never reloads by itself. If either version is `unknown`, nothing is shown (`src/ui/updateBanner.ts`).

## What the web server has to do

On lystic.dev `server/game/` does the first three.

- **Answer 404 for files that don't exist.** Many servers send the start page of the website instead. The game then waits forever for the unpacker of its ship models, or shows a drawn background where a picture is missing, and no error appears.
- **Send `/armistice` to `/armistice/`.**
- **Let browsers keep the files in `assets/`.** Their names change with their content, so a year is fine. Everything else keeps its name: `index.html` and `version.json` have to be checked every time, and the battle pictures, `draco/`, the font and the icons at least now and then.
- **Keep the old `assets/` for a while after an update.** Code, music and pictures load late, so a game that is still open can ask for old files. If its code is gone, the menu offers to reload the page. During a game it says to save first.

The game needs no special headers. If the website sets a content security policy, the game needs `'unsafe-eval'` (its panels are built from text), inline styles, workers from `blob:`, and the address of the relay.

`public/` is copied as it is.

The website has to link to the game with an ordinary link that loads a new page.

### What the game stores in the browser

| Where | Name | What |
| --- | --- | --- |
| IndexedDB | `space-strategy-saves` | Saved games |
| localStorage | `audio:state:v1` | Volume |
| localStorage | `ui:scale:v1` | Size of the interface |

No cookies. The website and the game share this storage if they have the same domain, so the names must not clash. Saves don't move along when the address changes to another domain.

## The relay

What it does is in [signaling.md](./signaling.md), and its limits are in [its README](../../server/api/game/README.md). It needs:

| What | Why |
| --- | --- |
| TLS, and proxies that let WebSockets through | A page with `https://` can only open `wss://` |
| One copy of the server | The rooms are in memory, and both players must end up in the same one |
| Proxies that add to `X-Forwarded-For` | The limits are for each address. Without it everybody shares one |
| A TURN server, which is still missing | Some players can't connect directly. Without it, only they are left out |

### On your own computer

Start the server, then the game:

```sh
cd server && PORT=8080 go run .
cd game && pnpm dev
```

`pnpm dev` passes `/api` on to `http://localhost:8080`; `API_TARGET` changes that. Two windows of the same browser are enough for a game against yourself. Keep both visible: browsers slow down hidden ones.

## Checks

Before every change, with Node 22 and pnpm 10:

| Command | Checks |
| --- | --- |
| `pnpm lint` | Style, and rules for the code |
| `pnpm typecheck` | Types |
| `pnpm test` | Everything that runs in Node |
| `pnpm test:coverage` | The same, and how much of the code the tests cover |
| `pnpm test:determinism` | The same result in Chromium and Firefox; see [determinism.md](./determinism.md) |

`vite.config.ts` says how much of the code the tests must cover: 80% of `src/core/` and `src/session/`, and 70% of `src/galaxy/`, `src/battle/`, `src/net/`, `src/audio/`, `src/input/`, `src/ai/` and `src/persistence/`. Not counted are `src/ui/`, `src/render/`, `src/main.ts`, most of `src/app/`, `src/core/tickWorker.ts` and `src/core/workerTicker.ts`.

`pnpm test:perf` measures the speed of a battle of 200 against 200 ships and of the map. It needs a real graphics card.
