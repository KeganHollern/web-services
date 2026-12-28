# Armistice

A strategy game in space that runs in the browser. You build fleets and capture worlds on a map with 40 of them, against the computer or another player online, and when fleets meet you can watch the battle in 3D.

## Run it

You need Node 22, pnpm 10 and Git LFS. Without Git LFS there are no pictures, models or sounds.

```sh
pnpm install
pnpm dev          # http://localhost:5173
```

`http://localhost:5173/?scene=galaxy` skips the menu and starts a game. More such pages are listed in [docs/rendering.md](./docs/rendering.md#test-pages).

Playing online also needs the website's server, which introduces the two players to each other. How to start both is in [docs/deployment.md](./docs/deployment.md#on-your-own-computer).

## Test it

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:determinism   # in Chromium and Firefox, needs the browsers of Playwright
```

Both players of an online game calculate everything themselves, so the rules must give exactly the same result on every computer. Before you change something in `src/core/`, `src/galaxy/` or `src/battle/`, read [docs/determinism.md](./docs/determinism.md).

## Build it

```sh
pnpm build                            # into dist/
pnpm build --base=/armistice/     # for a website where the game lives under this path
```

More about that is in [docs/deployment.md](./docs/deployment.md).

## Where things are

| Folder | What is in it |
| --- | --- |
| `src/content/` | Everything players see, read and hear: map, ships, texts, colors, music, sounds |
| `src/core/`, `src/galaxy/`, `src/battle/` | The rules. All numbers are in `src/core/balance.ts` |
| `src/ai/` | The computer player |
| `src/session/`, `src/net/` | Keeps two players in step |
| `src/render/`, `src/ui/`, `src/audio/`, `src/input/` | Pictures, panels, sound, keys and mouse |
| `src/lobby/`, `src/persistence/` | Starting a game, saving |
| `src/assets/`, `public/` | Loading models, files that are sent as they are |
| `tests/` | Tests of several parts together. The others are next to the code |
| `scripts/`, `tools/ships/` | Tools for pictures, sounds, ships and measurements |
| `docs/` | How it all works. Start with [docs/README.md](./docs/README.md) |

## Licenses

Music, sounds, fonts and libraries made by others keep their own licenses. The Credits screen in the game lists every one with its maker and source, and the license texts are next to the files or, for libraries, in `licenses.txt` of the finished build.
