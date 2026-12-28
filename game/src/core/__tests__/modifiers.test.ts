// Planetary-modifier balance helpers (planetary-modifiers feature). Pins the
// magnitude registry and the four resolver helpers, plus the load-bearing
// safety invariant: `fortress` can never push a planet's capture floor high
// enough to make it uncapturable (`maxDefenseFloor < safeSqrt(capturePowerClamp)`).

import { describe, expect, test } from 'vitest';

import {
  buildCostForPlanet,
  buildSecondsFor,
  buildTicksForPlanet,
  capturePowerClamp,
  costFor,
  defenseFloorFor,
  incomeForPlanet,
  incomePerSystemPerSecond,
  maxDefenseFloor,
  modifierEffect,
} from '../balance';
import { SIM_TICK_HZ } from '../clock';
import { safeSqrt } from '../safeSqrt';
import type { PlanetModifierId, ShipClassId } from '../types';

const ALL_MODIFIERS: readonly PlanetModifierId[] = [
  'shipyard',
  'trade-hub',
  'fortress',
  'foundry',
  'sensor-array',
];

const SHIP_CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];

describe('modifierEffect registry', () => {
  test('every PlanetModifierId has an entry with a label and blurb', () => {
    for (const id of ALL_MODIFIERS) {
      const effect = modifierEffect(id);
      expect(effect).toBeDefined();
      expect(typeof effect.label).toBe('string');
      expect(effect.label.length).toBeGreaterThan(0);
      expect(typeof effect.blurb).toBe('string');
      expect(effect.blurb.length).toBeGreaterThan(0);
    }
  });

  test('declared magnitudes match the authored design', () => {
    expect(modifierEffect('shipyard').buildTimeMult).toBe(0.75);
    expect(modifierEffect('foundry').buildCostMult).toBe(0.8);
    expect(modifierEffect('trade-hub').incomeBonus).toBe(12);
    expect(modifierEffect('fortress').captureFloorBonus).toBe(1);
    expect(modifierEffect('sensor-array').sensorBonusHops).toBe(1);
  });
});

describe('incomeForPlanet', () => {
  test('no modifiers / empty list / undefined income all fall through to baseline', () => {
    expect(incomeForPlanet({})).toBe(incomePerSystemPerSecond);
    expect(incomeForPlanet({ modifiers: [] })).toBe(incomePerSystemPerSecond);
    expect(incomeForPlanet({ income: 20 })).toBe(20);
    expect(incomeForPlanet({ income: 20, modifiers: [] })).toBe(20);
  });

  test('trade-hub adds a flat integer bonus over the base', () => {
    expect(incomeForPlanet({ income: 24, modifiers: ['trade-hub'] })).toBe(36);
    // Bonus also applies on top of the flat baseline when income is omitted.
    expect(incomeForPlanet({ modifiers: ['trade-hub'] })).toBe(incomePerSystemPerSecond + 12);
  });

  test('non-income modifiers do not change income', () => {
    expect(incomeForPlanet({ income: 10, modifiers: ['shipyard', 'fortress'] })).toBe(10);
  });

  test('stacked trade-hub bonuses sum', () => {
    expect(incomeForPlanet({ income: 10, modifiers: ['trade-hub', 'trade-hub'] })).toBe(34);
  });
});

describe('defenseFloorFor', () => {
  test('no modifiers falls through to the authored rating (default 0)', () => {
    expect(defenseFloorFor({})).toBe(0);
    expect(defenseFloorFor({ defenseRating: 3 })).toBe(3);
    expect(defenseFloorFor({ defenseRating: 3, modifiers: [] })).toBe(3);
  });

  test('fortress adds +1 on sub-cap worlds', () => {
    expect(defenseFloorFor({ defenseRating: 2, modifiers: ['fortress'] })).toBe(3);
    expect(defenseFloorFor({ defenseRating: 0, modifiers: ['fortress'] })).toBe(1);
  });

  test('the post-modifier floor is clamped to maxDefenseFloor', () => {
    // Rating-4 capital + fortress would be 5, but is clamped to 4.
    expect(defenseFloorFor({ defenseRating: 4, modifiers: ['fortress'] })).toBe(maxDefenseFloor);
    // Even a hypothetical over-authored rating is capped.
    expect(defenseFloorFor({ defenseRating: 9, modifiers: ['fortress'] })).toBe(maxDefenseFloor);
  });
});

describe('capture-floor safety invariant', () => {
  test('maxDefenseFloor stays strictly below safeSqrt(capturePowerClamp)', () => {
    // This is the guarantee that fortress can never lock a system out of
    // capture: a maxed fleet reaches safeSqrt(capturePowerClamp), which must
    // exceed the highest possible floor.
    expect(maxDefenseFloor).toBeLessThan(safeSqrt(capturePowerClamp));
  });

  test('a maxed fleet still clears the highest possible (clamped) floor', () => {
    const worstFloor = defenseFloorFor({ defenseRating: 99, modifiers: ['fortress'] });
    const effective = Math.max(0, safeSqrt(capturePowerClamp) - worstFloor);
    expect(effective).toBeGreaterThan(0);
  });
});

describe('buildTicksForPlanet', () => {
  test('no modifiers equals the unmodified seconds*tickHz', () => {
    for (const c of SHIP_CLASSES) {
      expect(buildTicksForPlanet({}, c, SIM_TICK_HZ)).toBe(buildSecondsFor(c) * SIM_TICK_HZ);
    }
  });

  test('shipyard floors the discounted tick count', () => {
    // frigate: 22 * 30 = 660 → floor(660 * 0.75) = 495
    expect(buildTicksForPlanet({ modifiers: ['shipyard'] }, 'frigate', SIM_TICK_HZ)).toBe(495);
    // cruiser: 50 * 30 = 1500 → floor(1500 * 0.75) = 1125
    expect(buildTicksForPlanet({ modifiers: ['shipyard'] }, 'cruiser', SIM_TICK_HZ)).toBe(1125);
  });

  test('stacked build-time multipliers compose multiplicatively', () => {
    // 660 * 0.75 * 0.75 = 371.25 → 371
    expect(
      buildTicksForPlanet({ modifiers: ['shipyard', 'shipyard'] }, 'frigate', SIM_TICK_HZ),
    ).toBe(371);
  });

  test('never returns less than 1 tick', () => {
    expect(buildTicksForPlanet({ modifiers: ['shipyard'] }, 'frigate', 0)).toBe(1);
  });
});

describe('buildCostForPlanet', () => {
  test('no modifiers equals the unmodified per-class cost', () => {
    for (const c of SHIP_CLASSES) {
      expect(buildCostForPlanet({}, c)).toBe(costFor(c));
    }
  });

  test('foundry floors the discounted cost', () => {
    // frigate 150 → floor(150 * 0.8) = 120
    expect(buildCostForPlanet({ modifiers: ['foundry'] }, 'frigate')).toBe(120);
    // cruiser 600 → floor(600 * 0.8) = 480
    expect(buildCostForPlanet({ modifiers: ['foundry'] }, 'cruiser')).toBe(480);
    // destroyer 1800 → floor(1800 * 0.8) = 1440
    expect(buildCostForPlanet({ modifiers: ['foundry'] }, 'destroyer')).toBe(1440);
  });

  test('stacked cost multipliers compose multiplicatively', () => {
    // 150 * 0.8 * 0.8 = 96
    expect(buildCostForPlanet({ modifiers: ['foundry', 'foundry'] }, 'frigate')).toBe(96);
  });
});
