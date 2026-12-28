# Economy

One currency, credits. Worlds bring income, ships cost upkeep, and whoever stays below zero goes bankrupt. All numbers are in `src/core/balance.ts`; the ones here are copies.

## Files

| File | What it does |
| --- | --- |
| `src/core/balance.ts` | Every number, and the functions that combine them |
| `src/galaxy/economy.ts` | Income and upkeep, once a second |
| `src/galaxy/occupation.ts` | Resistance of captured worlds |
| `src/galaxy/buildQueue.ts` | Ordering and cancelling ships |
| `src/galaxy/tick.ts` | Build progress and finished ships |
| `src/galaxy/bankruptcy.ts` | Going bankrupt and recovering |
| `src/galaxy/reducers/upgradePlanet.ts` | Buying traits for worlds |
| `src/content/map/worlds/` | Income, defense and traits of each world |
| `src/ui/galaxyHudState.ts` | The same sums for the panels |

Everything is in whole numbers. Each side starts with 500 credits. Credits can go below zero.

## Income

Once a second a side gets the income of all its worlds. The map gives each world a number from 3 to 16. A trade hub adds 12. A world without a number would get 8; that only happens in tests.

All worlds are listed with their income in [world.md](./world.md#5-the-map). At the start the Charter earns 35 credits a second and the Marshalate 24.

Neutral worlds pay nobody, and neither does a world in the middle of changing hands.

### Occupation

A world that gets a new owner starts with full resistance, 10,000 points, and resistance costs income:

```
income = base - floor(base × 2 × resistance / 10000)
```

So right after the capture the world costs as much as it will later bring. At half resistance it brings nothing, and at zero the full amount.

Once a second resistance falls by:

| What | Points |
| --- | --- |
| Always | 40 |
| Each point of garrison power (frigate 1, cruiser 4, destroyer 12) | 40 |
| Each point of power in the owner's docked fleets | 10 |
| At most | 500 |

Without a garrison that takes 250 seconds, with a cruiser in the garrison 50. If a side has several resisting worlds, all of them calm down more slowly: with two at two thirds of the speed, with three at half. It never falls below 8 points a second.

## Upkeep

Every ship costs upkeep once a second, also on a lane and in a battle.

| Class | In a fleet | In a garrison |
| --- | --- | --- |
| Frigate | 2 | 0.4 |
| Cruiser | 8 | 1.6 |
| Destroyer | 18 | 3.6 |

The garrison of a world pays a fifth of the sum, rounded down, so two frigates in a garrison cost nothing. A garrison still defends its world.

## Building ships

| Class | Price | Time |
| --- | --- | --- |
| Frigate | 150 | 22 s |
| Cruiser | 600 | 50 s |
| Destroyer | 1,800 | 90 s |

- **Ordering** (`queue-build`) takes the whole price at once. If there isn't enough money for the full number, nothing is ordered.
- Only the first order in a queue moves. When it is done, the ship joins the garrison with full hit points. Ships stay there until the player deploys them.
- **Cancelling** (`cancel-build`) returns the full price. The first order can't be cancelled, because it is already being built. Orders are named by id and not by position, since the queue may have moved on.
- If the world changes hands, the queue is lost without a refund.

A shipyard shortens the time by a quarter. A foundry lowers the price by a fifth.

## Traits of worlds

Some worlds have traits from the start. A side can buy the missing ones for its worlds, each once per world. Traits are permanent, work at once and stay with the world when it changes hands.

| Trait | Price | Effect |
| --- | --- | --- |
| Trade hub | 1,200 | 12 more income |
| Shipyard | 900 | Ships take 25% less time |
| Foundry | 1,500 | Ships cost 20% less |
| Fortress | 750 | 1 more defense, up to 4 |
| Sensor array | 450 | Sees one lane further |
| Repair yard | 600 | Repairs three times as fast |

A purchase (`upgrade-planet`) fails if the trait is already there, the money is missing, or the world isn't safe: a battle, a capture in progress, or an enemy fleet docked there. A fortress can't be bought where the defense is already 4. Shipyards and foundries only count for ships ordered afterward.

`planetUpgradeBlock` in `upgradePlanet.ts` gives the reason, and the panel uses the same function to disable the button.

## Bankruptcy

| State | Changes when |
| --- | --- |
| Solvent | Credits stay below 0 for 10 seconds → bankrupt |
| Bankrupt | Credits stay at 50 or more for 20 seconds → solvent |

In a battle, the ships of a bankrupt side would do 10% less damage and take 10% longer to reload, both rounded down. **This has no effect in the game yet:** nobody tells the battle who is bankrupt. `createBattleScene` takes a `factionStatus` for it, and only tests pass one.

Bankruptcy doesn't end the game. A side that can't pay can get rid of ships with `scuttle-fleet`, `scuttle-ships` or `scuttle-garrison`. There is no refund for them.

## The computer player

It plays by the same rules. Each difficulty only changes its starting credits, by −100, +75 or +600, and how fast it reacts. See [ai.md](./ai.md).

## In the panels

The panels work out the numbers with the same functions as the rules, so they always match. `computeEconomyBreakdown` in `src/ui/galaxyHudState.ts` splits the change per second into worlds, occupation, fleets and garrisons. The player opens this list from the line with the change per second.
