# The base of the rules

This folder holds what the map and the battles are built on: types, numbers, the clock, random numbers and the starting states. It uses nothing from the browser and nothing from Three.js, so it runs in Node as well.

**Everything a tick can reach must give exactly the same result on every computer.** Two players of an online game each calculate everything themselves, and a single different value would drive their games apart. So here, and in `src/galaxy/` and `src/battle/`:

- no clock of the computer, and no `Math.random` (use `rng.ts`)
- no going through a `Map`, a `Set` or the keys of an object without sorting
- no `sin`, `cos` and the like in a tick (use the tables)
- always steps of the same length

All rules, and the tests that check them, are in [`docs/determinism.md`](../../docs/determinism.md).

| File | What it does |
| --- | --- |
| `types.ts` | The state of the game |
| `balance.ts` | All numbers |
| `eras.ts` | The maps that can be played |
| `scenarios/` | The starting states |
| `rng.ts`, `safeSqrt.ts` | Random numbers and square roots |
| `clock.ts` | Steps of the same length |
| `keepAliveScheduler.ts`, `workerTicker.ts`, `tickWorker.ts` | Keep the clock going while the tab is hidden |
| `seedBattle.ts`, `applyBattleResult.ts` | From the map into a battle, and back |
| `replay/` | Plays recorded games for the tests |

The rules themselves are described in [`docs/galaxy.md`](../../docs/galaxy.md) and [`docs/battle.md`](../../docs/battle.md).
