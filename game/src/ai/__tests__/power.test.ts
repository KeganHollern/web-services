// Unit tests for `ai/power.ts` — the AI's fleet-power heuristics.
//
// Pins:
//   1. `fleetCapturePower` matches the sim's capture-weight ladder (1/4/12)
//      so the AI's floor reasoning agrees with `galaxy/capture.ts`.
//   2. `fleetCombatPower` uses the superlinear combat ladder (1/6/24).
//   3. `canClearFloor` mirrors the sim's `safeSqrt(power) > floor` gate,
//      including the `capturePowerClamp`/`safeSqrt` clamp boundary.

import { describe, expect, test } from 'vitest';
import { captureWeightFor, combatWeightFor } from '@core/balance';
import type { ShipInstance } from '@core/types';
import { canClearFloor, fleetCapturePower, fleetCombatPower } from '../power';

function ship(id: string, shipClass: ShipInstance['shipClass']): ShipInstance {
  return { id, shipClass, hp: { current: 1, max: 1 }, xp: 0 };
}

describe('fleetCapturePower', () => {
  test('empty fleet is 0', () => {
    expect(fleetCapturePower([])).toBe(0);
  });

  test('sums per-class capture weight (1 / 4 / 12)', () => {
    const ships = [ship('a', 'frigate'), ship('b', 'cruiser'), ship('c', 'destroyer')];
    expect(fleetCapturePower(ships)).toBe(
      captureWeightFor('frigate') + captureWeightFor('cruiser') + captureWeightFor('destroyer'),
    );
    expect(fleetCapturePower(ships)).toBe(1 + 4 + 12);
  });
});

describe('fleetCombatPower', () => {
  test('empty fleet is 0', () => {
    expect(fleetCombatPower([])).toBe(0);
  });

  test('sums per-class combat weight (1 / 6 / 24)', () => {
    const ships = [ship('a', 'frigate'), ship('b', 'cruiser'), ship('c', 'destroyer')];
    expect(fleetCombatPower(ships)).toBe(
      combatWeightFor('frigate') + combatWeightFor('cruiser') + combatWeightFor('destroyer'),
    );
    expect(fleetCombatPower(ships)).toBe(1 + 6 + 24);
  });

  test('combat ladder is steeper than the capture ladder', () => {
    // A destroyer is worth far more than 12 frigates in a fight (armor+splash)
    // even though it is worth exactly 12 in capture pressure.
    expect(fleetCombatPower([ship('d', 'destroyer')])).toBeGreaterThan(
      fleetCapturePower([ship('d', 'destroyer')]),
    );
  });
});

describe('canClearFloor', () => {
  test('any non-zero power clears an undefended planet (floor 0)', () => {
    expect(canClearFloor(1, {})).toBe(true);
    expect(canClearFloor(1, { defenseRating: 0 })).toBe(true);
  });

  test('zero power never clears, even floor 0', () => {
    // safeSqrt(0) = 0, and 0 > 0 is false.
    expect(canClearFloor(0, {})).toBe(false);
  });

  test('floor 3 needs capture power > 9 (safeSqrt(power) > 3)', () => {
    // power 9 → safeSqrt 3, not > 3 → below; power 10 → safeSqrt 3.16 > 3.
    expect(canClearFloor(9, { defenseRating: 3 })).toBe(false);
    expect(canClearFloor(10, { defenseRating: 3 })).toBe(true);
    // one destroyer (power 12) clears a floor-3 world.
    expect(canClearFloor(12, { defenseRating: 3 })).toBe(true);
  });

  test('floor 4 needs power > 16 (one destroyer alone is not enough)', () => {
    expect(canClearFloor(12, { defenseRating: 4 })).toBe(false); // safeSqrt(12)=3.46
    expect(canClearFloor(17, { defenseRating: 4 })).toBe(true); // safeSqrt(17)=4.12
  });

  test('defense floor is clamped to maxDefenseFloor (4) so capture is always possible', () => {
    // `defenseFloorFor` clamps the (post-modifier) floor to `maxDefenseFloor`
    // = 4, strictly below `safeSqrt(capturePowerClamp)` = 5. So even a planet
    // authored or modifier-inflated to a nominal floor of 5+ is capped at 4
    // and remains capturable with enough power — no world can ever be locked
    // out of capture. The AI inherits this via `defenseFloorFor`.
    expect(canClearFloor(17, { defenseRating: 5 })).toBe(true); // safeSqrt(17)=4.12 > 4
    expect(canClearFloor(1000, { defenseRating: 5 })).toBe(true); // clamps to 25→5 > 4
    // Below the clamped floor still cannot accrue.
    expect(canClearFloor(12, { defenseRating: 5 })).toBe(false); // safeSqrt(12)=3.46 < 4
  });
});
