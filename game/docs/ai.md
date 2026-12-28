# The computer player

The computer player takes the place of the second player. It uses the same commands, prices and rules as a human. It has two advantages: it sees the whole map, and on two of the three difficulties it starts with more money.

## Difficulty

All three use the same planner. They differ in how often it thinks and in the starting credits:

| | Easy | Medium | Hard |
| --- | --- | --- | --- |
| Name in the code | `easy` | `normal` | `hard` |
| Time between two decisions, at 1× | 5.7 to 7.7 s | 1.3 to 2.7 s | 0.57 to 0.77 s |
| `cadenceK`, ticks | 200 | 60 | 20 |
| `cadenceJitterTicks` | 30 | 20 | 3 |
| Added to the 500 starting credits | −100 | +75 | +600 |

The numbers are in `src/ai/presets.ts`. Medium is the default. The time is counted in ticks, so the computer player reacts faster when the game runs faster.

The credits are only added when a new game starts. A saved game stores the difficulty, and loading it doesn't add them again.

In the tutorial the other side does nothing (`src/ai/idleDriver.ts`).

`perfectInfo` in the presets is always `true`. There is no version that only sees what a player would see.

## Files

| File | What it does |
| --- | --- |
| `src/ai/index.ts` | `createCommanderAiPeer`, what the game uses |
| `src/ai/presets.ts` | The three difficulties |
| `src/ai/commander/driver.ts` | When to think, and the four steps |
| `src/ai/commander/intel.ts` | Step 1: what is going on |
| `src/ai/commander/missions.ts` | Step 2: what to do |
| `src/ai/commander/tasking.ts` | Step 3: which fleets do it |
| `src/ai/commander/production.ts` | Step 4: what to build and buy |
| `src/ai/commander/config.ts` | The settings of the planner |
| `src/ai/power.ts` | Strength of fleets |
| `src/ai/idleDriver.ts` | The side that does nothing |
| `src/session/aiPeer.ts` | Connects it to the session |

## How it takes part

For the session, the computer player is a player like any other. After every tick `createAiPeer` shows it the new state. When it decides something, it hands over commands, and they go through the same queue and checks as the player's. It never changes the state itself. See [sessions.md](./sessions.md).

It follows [determinism.md](./determinism.md): it counts ticks, sorts everything by id and uses whole numbers. The only random part is the exact tick of the next decision. That comes from a stream of its own, `sessionRng.fork('ai-driver:<peerId>')`. The same game with the same orders of the player gives the same orders of the computer.

## The four steps

Each decision gives at most 16 commands (`maxCommandsPerEval`).

**1. Look.** Where are whose ships, which fleets are on their way and when do they arrive, how much money comes in, which worlds still resist.

It uses two kinds of strength. *Capture power* is the one from the rules: 1, 4 and 12. *Combat power* is an estimate of who wins a battle: 1, 6 and 24, because armor and blasts make large ships worth more than their price.

**2. Choose goals.** In this order:

1. Defend a world that is being taken.
2. Help a battle that is going badly, or a world that is about to be attacked.
3. Take neutral worlds near its own. How many at once depends on its army. It stops when resisting worlds eat up its income, but a weak side always keeps one goal.
4. Attack enemy worlds, when its army is clearly stronger. Worlds without protection earlier.

**3. Send fleets.** Each goal has a strength it needs. The nearest free fleets are assigned until that is reached. A fleet keeps its goal until it is done.

- If the first fleets would arrive too weak and too early, all of them meet at a safe world first.
- A way that leads past defenses the fleet can't beat isn't used.
- A large fleet can send off a small part to take a world.
- Garrisons stay where they are needed, and leave worlds that are calm and safe.
- Fleets without a goal join up.

**4. Build and buy.** First ships for worlds in danger, if they are ready in time. Then small garrisons for worlds that resist. Then ships for the army: destroyers when possible, cruisers against many frigates, frigates only when there is no money for more. It prefers worlds with a shipyard or a foundry. When it is safe and has enough ships, it buys trade hubs. It never buys other traits.

## Checking it

- `src/ai/commander/__tests__/` tests the steps one by one.
- `tests/ai/` plays whole games without a screen, with real battles.
- The replay test of the map has it as one of the two players. A change to its decisions changes the hashes there; see [determinism.md](./determinism.md#the-replay-tests).

To compare two versions, let them play against each other:

```sh
AI_BASELINE_DRIVER=/path/to/old/commander/driver.ts \
  pnpm exec vitest run -c scripts/vitest.playtest.config.ts scripts/ai-playtest.test.ts --reporter=verbose
```

`AI_BASELINE_DRIVER` is a copy of `src/ai/commander/` from before, next to its `power.ts`. Without it, the current version plays against itself. `AI_CANDIDATE_DRIVER` replaces the other player in the same way. The script plays on the real map and on an even one with 16 worlds, from both sides, with equal money. It can take up to ten minutes.

## Known gaps

- It doesn't calculate battles in advance. It only estimates them.
- Nobody has measured how the three difficulties do against people.
