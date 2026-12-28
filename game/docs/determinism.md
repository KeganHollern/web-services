# Determinism

The rules of the game must give exactly the same result on every computer and in every browser: same seed, same commands in the same order, same state down to the last bit.

Two things depend on it:

- **Online play.** The two players only send each other commands, never the state. Each computer works out the game for itself. If one bit differs, they are playing two different games, and nothing puts them back together. See [sessions.md](./sessions.md).
- **The replay tests.** They play recorded games in Node, Chromium and Firefox and compare a hash of the state after every tick.

## The contract

| Rule | Forbidden | Why |
| --- | --- | --- |
| **Fixed step** | A step that changes in length | The speed setting runs more or fewer steps a second. It never makes a step longer, because that would change the arithmetic |
| **No real time** | `Date.now()`, `performance.now()`, the global `performance` | Real time differs on every computer. The rules count ticks |
| **No unseeded random numbers** | `Math.random()` | Every random number comes from an `RngStream` with a known seed |
| **No order by chance** | Going through a `Map`, a `Set`, the keys of an object or a miniplex query where the order can change the result | Sort by id first, or go through a list that already has a fixed order |
| **No bare `sin`, `cos`, `atan2` and the like in a tick** | Calling them where the result reaches the state | Browsers may round them differently. Use a table made at start, or arithmetic that needs none |

`Math.sqrt` is allowed where it is needed: the standard fixes its result to the last bit, and the browser tests check it. Comparing squared distances is still better.

The rules must also never produce `NaN` or an infinite number.

### Where it applies

`eslint.config.js` lists the folders as `SIM_DIRS`: `src/core`, `src/galaxy`, `src/battle` and `src/content`. `src/content` is in the list because the rules read the map and the ships from it.

`src/session` follows the same rules, but only by agreement. `src/ai` must too: the computer player's commands are part of the replay tests.

`src/render`, `src/ui`, `src/audio`, `src/input`, `src/net`, `src/lobby`, `src/app` and `src/main.ts` may use real time. They must not write to the state.

Tests inside the `SIM_DIRS` folders are exempt, because they drive fake clocks.

### What checks it

| Check | Finds |
| --- | --- |
| ESLint, `no-restricted-properties` and `no-restricted-globals` | `Date.now()`, `performance.now()`, `Math.random()` and `performance` written out in `SIM_DIRS`. An alias slips through |
| `tests/battle-determinism.test.ts` | The same in `src/battle`, plus `atan2`, `acos`, `asin` and `tan` anywhere, `sin`, `cos` and `sqrt` outside a list of known places, and imports of unknown packages |
| `src/core/__tests__/dom-free.test.ts` | Tests run without a DOM by default, so rules that touch the page fail |
| The replay tests | Everything else |

## How the code keeps the rules

### Fixed step: `src/core/clock.ts`

`SIM_TICK_HZ` is 30, for the map and for battles. The clock collects real time and runs one step for every 1/30 second:

```ts
while (accumulator >= dtMs) {
  simCb?.(currentTick);
  currentTick++;
  accumulator -= dtMs;
}
```

The step gets a whole number, the tick, and never a time. The speed (`SpeedMultiplier`: 0, 0.2, 1, 2 or 4) only changes how fast the collected time grows. 0.2 is for the debug panel.

At speed 0 the clock keeps running at normal speed. Pause is a rule of the game: `galaxyTick` still takes commands but doesn't move anything. Without that, the command that ends the pause could never arrive.

`clock.ts` is the one place in `src/core` that reads real time. The lines carry an ESLint exception, and nothing it reads reaches the rules.

### Random numbers: `src/core/rng.ts`

`RngStream` wraps `seedrandom` and offers `next`, `int`, `pick` and `fork`.

`fork(label)` makes a new stream from the current state and a label, without moving the old one on. So a battle or the computer player can have its own numbers, and it doesn't matter how many of them there are. Other streams get a seed text of their own, for example `battleSeed::reinforce::arrivalTick::shipId` for the place where a reinforcement appears.

### Seeds of battles: `src/core/seedBattle.ts`

`deriveBattleSeed(rngSeed, encounterId)` is a 32-bit FNV-1a hash of both, in whole numbers only. `galaxyTick` stores the seed in the encounter, and `seedBattle` works out the same one again.

### Tables instead of functions

- `safeSqrt` (`src/core/safeSqrt.ts`) is a table of square roots for 0 to 25, filled once at start. Captures use it every tick. Its input is a sum of whole numbers, capped at `capturePowerClamp`, which is 25.
- `TURN_TRIG` (`src/battle/systems/targeting.ts`) holds the sine and cosine of the highest turn rate for each ship class. A ship turns with these and with products of vectors, never by working out an angle.

### Order

- The reducers of the map sort fleets, worlds and ships by id before they write anything.
- `seedBattle` sorts everything by id before it hands the ships to a battle.
- The scheduler sorts the players by id once. Commands run in the order (player id, position in the player's packet).
- Battle systems sort by the id that miniplex gives each entity. Miniplex only hands out an id when somebody asks for it, so `addShipEntity` and the code that fires a shot ask at once. Asking for the first time inside a sort would give an order that depends on the browser. Any new code that adds entities has to do the same.

## The hash

`src/core/replay/hash.ts` has a 64-bit FNV-1a hash in BigInt, which every engine calculates the same way.

- Numbers that can have a fraction are hashed as the 8 bytes of the double, big-endian. Nothing is rounded.
- Whole numbers are hashed as 32 bits.
- Strings are hashed two bytes per character.
- `NaN` and infinite numbers are not hidden. If the rules ever produce one, the comparison shows it.

Each tick gives a `TickHash`: the tick, the hash and a readable text of the state. When two runs differ, the report shows both texts for the first tick that differs.

**A battle** (`src/battle/replay/canonicalize.ts`) is hashed in the order in which its entities were added: position, velocity, heading, hit points, side, target, cooldown, hull radius, the data of a shot, and the ship's id and xp. The model, the splash radius and the near-miss marker for sounds are left out, and so is the entity's own id.

**The map** (`src/galaxy/replay/canonicalize.ts`) is hashed sorted by id:

- the tick, the seed, the era, the victory rule and the speed. A change of speed isn't stored in the state, so it has to be added here to be seen
- each side: credits and bankruptcy
- each world: owner, capture, occupation resistance, traits, build queue, garrison
- each fleet: owner, place, ships, and the worlds still ahead on its route
- each lane and each encounter

Traits and routes are only hashed when there are any. That way old recordings kept their hashes when these were added. Do the same with a new optional field.

The names of the sides and the ids of the ships are part of what is hashed. A new name for an id changes every hash even though the game is the same; [baseline.md](./baseline.md) shows how to prove that.

## The replay tests

A recording is a JSON file with everything needed to play a scenario again: seeds, the starting state and the commands.

| Recording | What it plays |
| --- | --- |
| `tests/fixtures/replay/v0-battle-only.json` | One battle, 600 ticks |
| `tests/fixtures/replays/v1-mp-galaxy-ai.json` | The map with commands from both sides, 240 ticks, in two setups |

The two setups for the map:

1. **Against the computer.** The Charter plays the recorded commands and the Marshalate is the real computer player. This proves that its decisions are the same everywhere.
2. **Two players online.** Two clients joined by a stand-in for the WebRTC channel. Both must have the same hash after every tick.

Each setup is compared with itself in other engines. The two are not compared with each other.

Both run the real `Session`, `Scheduler` and rules. `src/core/replay/run.ts` plays a battle recording and finds the first tick that differs. `src/core/` doesn't import the battle or the map code; those bring their own hash functions.

`src/core/replay/fixture.ts` and `src/galaxy/replay/fixture.ts` describe the two file formats. Both have a version number, and a file with another version is refused.

### How to run them

| Command | Runs |
| --- | --- |
| `pnpm test` | `tests/replay.canary.test.ts` and `tests/galaxy-replay.canary.test.ts`, in Node. The second also compares the last hash with a fixed value |
| `pnpm test:determinism` | Everything in `tests/determinism/` and `tests/replay/`, with Playwright's Chromium and Firefox |

`pnpm test:determinism` checks three things:

| Test | Compares |
| --- | --- |
| `tests/determinism/determinism.test.ts` | Chromium with Firefox, operation by operation: vectors, `sqrt`, `sin`, `cos`, `TURN_TRIG`, the start of a battle, and 100 ticks of aiming and moving. It shows which operation differs |
| `tests/replay/canary.browser.test.ts` | The battle recording: Chromium with Node, Firefox with Node |
| `tests/replay/galaxy-canary.browser.test.ts` | The map recording: Chromium, Firefox and Node with each other, and both players of the online setup |

### When a hash changes

**A change to the rules must keep these tests green.** If two engines or two runs differ, the rules are broken. Look for something that isn't sorted, a bare `sin` or `cos`, or a read of real time.

If only a fixed value changes, the rules now do something else. That can be intended. Then update the value in the same change and say why.

### Changing a recording

The recordings are only useful while they stay the same. Change or replace one only when a feature needs something that no recording covers. Then say in the pull request:

- which feature it is,
- what the new recording covers that the old one didn't,
- that the old recording still gives its old hashes with the new code.

`REGEN_GALAXY_REPLAY_FIXTURE=1` writes the map recording again from `tests/replay/galaxyReplayFixture.gen.ts`.

For changes that must not change the game at all, there is a stronger check in [baseline.md](./baseline.md).

## When the tab is hidden

Browsers slow down or stop pages that nobody sees. In an online game the other player would freeze. So the clock gets its frames from a Web Worker while the tab is hidden, and from `requestAnimationFrame` while it is visible: `src/core/keepAliveScheduler.ts`, `workerTicker.ts` and `tickWorker.ts`.

This doesn't touch determinism. The worker only says "run a frame". How many ticks that means is still decided by the clock. Against the computer, the game pauses when the tab is hidden.

## Numbers live in one file

Every number of the rules is in `src/core/balance.ts`. No other file may write one down. `tests/balance-source-grep.test.ts` looks through `src/` for four typical ones (80, 240, 800 and 350) and fails when it finds one that isn't on its list of exceptions.

The computer player's settings are in `src/ai/commander/config.ts` and `src/ai/presets.ts`. They decide which commands it gives, not how the rules work.
