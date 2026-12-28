# Battles

A battle starts when both sides have ships at the same world. It is calculated by its own set of rules in `src/battle/`, at the same speed as the map: one tick of the map is one tick of every battle. Whether somebody watches makes no difference.

The ships fight on their own. The player can watch, move the camera and look at single ships, but can't give orders in a battle. Each ship gets its orders from the tactics code anew every tick, so orders from a player could be put in the same place later.

The rules follow [determinism.md](./determinism.md).

## Files

| File | What it does |
| --- | --- |
| `src/battle/scene.ts` | `createBattleScene`: runs the steps of a tick, ends the battle, adds the picture |
| `src/battle/spawn.ts` | Puts ships into the battle |
| `src/battle/tactics.ts` | Decides who attacks whom and how |
| `src/battle/systems/` | Aiming, moving, firing, shots, damage |
| `src/battle/types.ts`, `world.ts` | The parts of a ship and of a shot, in a miniplex world |
| `src/battle/telemetry.ts` | What the panel can read |
| `src/battle/replay/` | The hash for the replay tests |
| `src/core/seedBattle.ts` | From the map to a battle |
| `src/core/applyBattleResult.ts` | From the battle back to the map |
| `src/core/balance.ts` | All numbers of ships and weapons |
| `src/ui/BattlesListPanel.ts`, `BattleTacticalPanel.ts` | List of battles, panel while watching |

## From the map and back

1. `detectEncounters` finds a world with ships of both sides and adds an encounter.
2. `src/galaxy/encounterHandoff.ts` calls `seedBattle`, which collects the ships: all docked fleets there and the owner's garrison. The scene manager in `src/render/sceneManager.ts` starts the battle.
3. Every tick, the map and all battles move on together. When the map is paused, the battles are too.
4. A fleet of one of the sides that arrives in the meantime joins the battle (`src/galaxy/reinforcementHandoff.ts`).
5. The battle ends when only one side has ships left, or none. There is no time limit and no retreat.
6. `applyBattleResult` puts the surviving ships back into their fleets and the garrison, with the hit points they have left. Every survivor gets 1 `xp`. Lost ships are gone, and so are fleets without ships. The encounter is removed.

Who owns the world afterward is decided by [captures](./galaxy.md#captures).

## The start

All ships are on one flat plane, so `y` is always 0. The battlefield reaches 500 units from the middle in each direction. Nothing stops a ship at the edge.

- The side whose id comes first in the alphabet starts 300 units to one side of the middle, the other 300 units opposite. That is the Charter on +x and the Marshalate on −x.
- Each side forms a line facing the other, sorted by ship id. Between ships are 35 (frigate), 70 (cruiser) or 110 (destroyer) units; between two classes, the average. Frigates stand 40 units further forward.
- Ships start at full speed, toward the middle.
- The first shot of each ship comes after a delay that depends on its id, so that they don't all fire at once.

**Reinforcements** come in at the edge of the battlefield on their own side, at a random place along it. They start with a full reload time.

## A tick

1. `planBattleTactics` gives each ship an order, from the positions before this tick.
2. `targetingSystem` turns the ships toward their targets.
3. `movementSystem` moves them.
4. `weaponSystem` fires.
5. `projectileSystem` moves the shots, finds hits and deals damage.
6. The scene checks whether the battle is over.

### Orders

For each ship, every enemy gets a score from:

- the distance, and whether it is in range,
- how much of the damage gets through its armor,
- how damaged it is already,
- how much damage is already on its way to it,
- how many other enemies are near it, for weapons that hit an area,
- whether it was the target before, so that ships don't keep changing.

The enemy with the lowest score becomes the target. Then the ship gets one of five maneuvers:

| Maneuver | When |
| --- | --- |
| Approach | The target is out of range |
| Flank | A frigate gets close. It moves more to the side |
| Engage | In range. Frigates circle at 48% of their range, larger ships stay at 72% |
| Kite | A larger ship outranges its target, and the target is too close. It backs off while firing |
| Regroup | 30% of the hit points or less, and a healthy ship of its side near. It falls back to 92% of its range |

Damaged ships never leave the battle.

### Turning and moving

A ship turns toward its target by at most its turn rate per tick. It moves in whatever direction the maneuver asks for, so it can fly backward and fire forward.

Ships of one side keep apart from each other. How fast a ship can change its speed depends on its class.

### Firing

A ship fires when it has reloaded and the target is in range. It doesn't have to face the target.

It aims at the point where the shot and the target will meet. If there is no such point, it aims at where the target is now.

### Shots and damage

A shot flies straight until it hits an enemy or its time is up. It can hit any enemy on the way, not only the target. It never hits its own side.

```
damage = max(1, weapon damage - armor of the ship that is hit)
```

Cruisers and destroyers also hit everything of the other side near the point of impact, each with its own armor.

A frigate does 8 damage and a destroyer has 8 armor, so each hit of a frigate takes only 1 hit point.

## Ships and weapons

These are the values in `src/core/balance.ts`. In a battle everything runs at half speed (`combatSpeedMultiplier` 0.5): speed, turn rate and the speed of shots are halved, reload time and flight time are doubled. Damage and range stay the same.

| | Frigate | Cruiser | Destroyer |
| --- | --- | --- | --- |
| Hit points | 80 | 240 | 800 |
| Armor | 0 | 4 | 8 |
| Hull radius | 8 | 14 | 24 |
| Speed, units per tick | 2.7 | 1.7 | 0.83 |
| Turn rate, radians per tick | 0.1 | 0.06 | 0.03 |
| Acceleration, not halved | 0.4 | 0.12 | 0.05 |
| Damage | 8 | 30 | 80 |
| Range | 200 | 250 | 350 |
| Reload, ticks | 15 | 45 | 90 |
| Speed of shots | 10 | 8.3 | 6.7 |
| Flight time of shots, ticks | 60 | 90 | 120 |
| Radius of the blast | none | 30 | 60 |
| Distance to other ships | 30 | 55 | 90 |

The percentages in the maneuvers and the weights of the scores are in `tactics.ts`.

`balance.ts` has a few more numbers for steering: `dogfightOrbitBias`, `standoffRangeFraction`, `standoffBandDistance` and `capitalTargetingBias`. They only work when the aiming and moving code is called without orders, which only tests do.

## Watching

The *Battles* list shows all battles that are running. Clicking one shows it with its own camera and music. The panel shows how many ships each side has left and how strong their hulls are. The player can pick one ship from a list to see its hit points, target, distance and maneuver.

`BattleScene` gives out copies for this (`sampleTacticalState`, `sampleLiveShips`). Reading them changes nothing. The map uses the second one to show current hit points in the fleet panel.

The backdrop depends on the world. See [rendering.md](./rendering.md).

The rules send four sounds and get nothing back: `weapon.fired`, `projectile.hit`, `projectile.nearMiss` and `ship.destroyed`. A near miss is a shot that passes its target within 16 units of the hull. See [audio.md](./audio.md).

## Known gaps

- Bankruptcy should make ships weaker, but the battle never learns who is bankrupt. See [economy.md](./economy.md#bankruptcy).
- `BattleOutcome` has a value `'retreat'` that nothing uses.
