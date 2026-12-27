# Is it still the same game?

Some changes must not change how the game plays: new names, new pictures, cleaned-up code. This page says how to prove that, and how the game plays now, so that a change on purpose can be measured.

There are two tools, and neither of them runs in `pnpm test`:

| Question | Tool | Takes |
| --- | --- | --- |
| Is every single tick the same as before? | `scripts/baseline/fingerprint.ts check` | 12 seconds |
| Do matches still go the same way on average? | `scripts/baseline/measure.ts` and `compare.ts` | 5 minutes |

The saved results are in `tests/fixtures/baseline/`. In all of them "a" is the side with the id `charter` and "b" is `marshalate`.

**The rule: unless something in the rules was changed on purpose, `fingerprint.ts check` must say 13 of 13 twice, and `compare.ts` 400 of 400 on both maps.**

## 1. How the results were recorded

With Node 26.13.1, on December 26, 2026.

`pnpm test:coverage` is much slower than `pnpm test`, so each test may take up to 60 seconds there. `pnpm typecheck` only covers `src/`, not the scripts and tests.

## 2. Same result in every browser

`pnpm test:determinism` compares Chromium, Firefox and Node. On a computer without Playwright's browsers, this script does the same with one Chromium-based browser:

```sh
node scripts/baseline/browser.ts
```

The browser must listen on port 9333 (`--remote-debugging-port=9333`), and port 5192 must be free. It takes about 8 seconds. It plays 100 ticks of aiming and moving, both recorded games, and two whole matches of computer against computer, and compares every value with Node. With Brave 159 and Node 26 all of them matched.

**A risk for online games:** Brave 159 and Node 26 round `cos` and `sin` differently in the last digit for about 3% of the inputs tried between 0 and 2. `cos(0.1)` is one of them. The three turn rates in use (0.05, 0.03 and 0.015) come out the same. A new turn rate might not, and two players with different browsers would then drift apart. Run this check after changing one. Whether new versions of Chrome and Firefox still agree hasn't been checked.

## 3. Computer against computer

400 matches on each map, seeds 1 to 400, at most 20 minutes of game time each. Both sides are the Hard computer player (a decision every 20 ticks, give or take 3) without its extra credits. The ranges are 95% intervals. These are the numbers of the saved results:

| | Real map | Even test map |
| --- | --- | --- |
| a wins | **86.0%** (82.3 to 89.1) | **61.5%** (56.6 to 66.1) |
| b wins | **0 of 400** (0 to 1.0) | **29.0%** (24.8 to 33.6) |
| Nobody within 20 minutes | 14.0% (10.9 to 17.7) | 9.5% (7.0 to 12.8) |
| Length, minutes | 13.0 ± 0.4 | 12.6 ± 0.4 |
| Battles | 13.7 ± 0.4 | 25.1 ± 0.9 |
| Length of a battle, seconds | 19.3 ± 0.4 | 23.0 ± 0.4 |

Ships in a match, as frigates / cruisers / destroyers:

| | Real map, a | Real map, b | Even map, a | Even map, b |
| --- | --- | --- | --- | --- |
| Built | 19.8 / 1.8 / 5.0 | 7.6 / 3.0 / 2.2 | 26.5 / 8.2 / 3.9 | 25.6 / 6.1 / 3.9 |
| Lost | 13.1 / 2.4 / 0.4 | 9.3 / 3.9 / 2.0 | 23.9 / 7.1 / 2.1 | 25.7 / 6.8 / 2.5 |

The losses include up to about one ship for each side that wears out while capturing a world.

Worlds held, a : b. A finished match keeps its last count.

| Minute | 2 | 4 | 6 | 8 | 10 | 12 | 15 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Real map | 3.9 : 4.9 | 3.7 : 4.8 | 5.4 : 5.2 | 10.9 : 3.6 | 12.4 : 2.0 | 13.2 : 1.5 | 15.5 : 0.9 |
| Even map | 5.0 : 5.0 | 6.9 : 7.3 | 7.6 : 7.5 | 9.9 : 5.2 | 9.9 : 5.2 | 10.0 : 5.0 | 9.8 : 5.1 |

- **The real map is lopsided when two computers play.** b has never won.
- **The even map isn't fair either.** The order of the side ids isn't the reason: with the order turned around, a still won 65.5% of 200 matches, measured with an earlier version. The cause isn't known.
- **Without random timing** (`--jitter 0`, 60 matches on each map, an earlier version) a won 88% and 77%.

To measure again, about 5 minutes with 3 threads:

```sh
node scripts/baseline/measure.ts --out /tmp/new.json
node scripts/baseline/compare.ts tests/fixtures/baseline/matches.json /tmp/new.json
```

`compare.ts` first counts the matches that are identical, seed by seed. If the rules didn't change, that is all of them. Otherwise it marks every number that moved by more than 3 standard errors. With 34 numbers for each map, chance alone does that in about one comparison in five. With only one file, it prints the numbers.

`--seeds 1-100`, then `101-200` and so on, splits the work. `--map authored` is the real map, `--map symmetric` the even one.

## 4. The fingerprint of the rules

`fingerprints.json` holds hashes of three replays at every tick (the battle, and the map game in both setups) and of ten matches, five on each map with the seeds 101 to 105, every 100 ticks. That makes 13. Each is stored twice:

- **raw:** the game's own hash. It changes when an id changes.
- **neutral:** the same hash after the side ids inside every id have been replaced by `side-a` and `side-b`, and the id of the map has been left out. Same game with other ids: same neutral hash.

```sh
node scripts/baseline/fingerprint.ts check
node scripts/baseline/fingerprint.ts rehearse dawn reef        # tries new ids without changing a file
node scripts/baseline/fingerprint.ts dump authored 101 4400    # prints one state, to compare two versions
node scripts/baseline/fingerprint.ts record                    # saves new ones
```

If the first difference is at some tick, `dump` that state with the old and the new code and compare the two.

### Where the text of a side id matters

Ship ids contain the id of their side, and two places turn the text of a ship id into a number. So **renaming a side changes battles, even if nothing else changes.** Some names were tried in memory:

| New ids | As the game would play | With those two places still given the old text |
| --- | --- | --- |
| `dawn`, `reef` (same order) | all 10 matches differ | **13 of 13 fingerprints identical, and 400 of 400 matches** |
| `reef`, `dawn` (order turned around) | all 10 differ | all 10 differ |
| `acre`, `reef` (`acre` sorts before `ai`) | all 10 differ | 54 of 60 matches on the real map identical |
| `dawn`, `tide` (`tide` sorts after `ship`) | all 10 differ | 1 of 10 differs (even map only) |

The first row shows that in computer matches nothing outside list A depends on what the ids say, as long as their order stays the same. Lists B and C come from reading every sort and comparison in the rules, and the other rows agree with them. Single battles change, but the averages don't: over 200 matches on each map with `dawn` and `reef`, no number moved by more than chance explains.

**A. The text becomes a number.** Changes battles with any new id.

| Where | What |
| --- | --- |
| `materializeBattle` in `src/battle/spawn.ts` | A ship's first shot is delayed by a hash of its id |
| `spawnReinforcement`, same file | The place where a reinforcement enters is drawn with its ship id in the seed |

**B. The order of the two side ids matters.** Safe if new ids keep the order.

| Where | What |
| --- | --- |
| `materializeBattle` in `src/battle/spawn.ts` | Which side starts at +x or -x, and which ships get the lower numbers. Lower numbers aim, move, fire and are hit first, and odd or even decides the direction in which a ship circles (`src/battle/tactics.ts`) |
| `src/battle/scene.ts` | At which edge reinforcements enter, and the order of the survivors |
| `detectEncounters` in `src/galaxy/tick.ts` | The order of the sides in a new battle |
| `detectReinforcements`, same file | The order of reinforcements that arrive in the same tick, by fleet id |

**C. The side id is compared with other words inside ship ids.** Ships at the start are called `ship-<side>-…`, those of the computer player `ship-ai-<side>-…`, those of a person `ship-local-human-…`. In an online game the id of the player stands there, which begins with `host-` or `guest-`.

| Where | What |
| --- | --- |
| `src/battle/spawn.ts` | The order of ships in the line and in a reinforcement |
| `applyAttritionForPlanet` in `src/galaxy/capture.ts` | Which ship is damaged while capturing |
| `captureParty` in `src/ai/commander/tasking.ts` | Which of several equal ships the computer player sends |

Safe if the id of a sorts after `ai` and before `guest`, and that of b after `local-human` and before `ship`: a begins with a letter from b to f, b with one from m to r.

**D. Where side ids get into other ids:** `src/ai/commander/driver.ts`, `src/core/scenarios/armistice.ts`, `src/core/scenarios/tutorial.ts` and `tests/ai/benchmarkGalaxy.ts`.

**E. Seeds made from side ids, in tests only:** `scripts/ai-playtest.test.ts` and `tests/ai/commander-gameplay.test.ts`. No effect today, because the computer player only draws random numbers when its timing is random. The game itself seeds it with the player id `ai`.

**F. Only looks change:** the name of a fleet (`src/galaxy/fleetName.ts`) and the angle at which it stands at a world (`src/galaxy/scene.ts`) come from a hash of its id. The order of the sides on screen follows their ids (`src/ui/state.ts`, `src/ui/debugPanel.ts`, `src/ui/BattleTacticalPanel.ts`).

**G. Nothing fails loudly if one place is missed.** An unknown side id gives worlds without a ring, general names for ships, or a wrong color.

**H. What has to be recorded again:** the expected hashes in `tests/galaxy-replay.canary.test.ts` and `src/ai/__tests__/state-hash.test.ts`, and both recordings in `tests/fixtures/`. Saved games with the old ids can't be loaded any more.

No effect, checked by reading: income, bankruptcy and winning go through the sides by id but handle each one separately. Lanes and the seeds of battles only use the seed, world ids and ticks. Merging keeps the lowest fleet id and the computer player sorts its fleets by id, but there the first word (`ai`, `fleet`, `local-human`) decides. The backgrounds use the id of the world, which has no side in it.

### How to rename a side

1. Pick ids that keep the order, one word each, and try them with `rehearse`.
2. Rename, and set `CURRENT_SIDES` in `scripts/baseline/ids.ts`.
3. Run `fingerprint.ts check`. Its second half must say 13 of 13. That proves that the renaming changed nothing else.
4. Run `measure.ts` and `compare.ts`. The averages should hold.
5. Save new recordings in one commit: `fingerprint.ts record`, the new `matches.json`, both replays with the new ids, and `RECORDED_SIDES`.

The check changes `src/battle/spawn.ts` in memory and stops with an error if the two lines from list A are no longer there. So rename first, and change those lines later.

## 5. Changing the map

The places of the worlds are part of the state of the game, so the recordings of the real map change with them. Their names are not part of it.

After any change to places or lanes, in this order, from the root of the repository. Each `measure.ts` line takes about a minute and adds to the same file. The new file must not exist yet.

```sh
for map in authored symmetric; do for seeds in 1-100 101-200 201-300 301-400; do
  node scripts/baseline/measure.ts --out /tmp/new.json --map $map --seeds $seeds
done; done
node scripts/baseline/compare.ts tests/fixtures/baseline/matches.json /tmp/new.json   # read it before going on
cp /tmp/new.json tests/fixtures/baseline/matches.json
node scripts/baseline/fingerprint.ts record
node scripts/baseline/fingerprint.ts check     # 13 of 13, twice
pnpm test
```
