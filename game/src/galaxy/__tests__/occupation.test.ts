// @vitest-environment node
//
// Occupation-resistance phase coverage. Pinned behaviours per
// galaxy/occupation.ts + the core/balance formulas (fixed-point scale
// `0..occupationResistanceMax`, 10000 ≙ 100%):
//   1. Seed: an `Unowned → Owned` claim event seeds resistance to
//      `occupationResistanceInitial` (full); a decapture event clears it to 0.
//   2. Decay: applies on the 1 Hz cadence (tick % 30 === 0) only; an
//      off-cadence tick with no capture events is a reference-equal no-op.
//   3. Pacification rate: base trickle ungarrisoned; garrison capture power adds
//      at full weight; a docked owner fleet adds at quarter weight; clamped at
//      the cap; never drives resistance below 0.
//   4. Rapid-expansion penalty: the more worlds an owner is occupying at once,
//      the slower they ALL pacify (uniform dilution), floored so they still
//      eventually pacify.
//   5. Income coupling: `effectiveIncomeForPlanet` is −base at full resistance,
//      0 at half, and the full authored income at 0.

import { describe, expect, test } from 'vitest';

import {
  effectiveIncomeForPlanet,
  occupationDecayCap,
  occupationDecayMinPerSecond,
  occupationDecayPerSecond,
  occupationResistanceInitial,
  occupationResistanceMax,
} from '@core/balance';
import type { FactionId, Fleet, Planet, ShipClassId, ShipInstance } from '@core/types';

import type { PlanetCapturedEvent } from '../capture';
import { applyOccupationStep } from '../occupation';

const CADENCE_TICK = 30; // tick % SIM_TICK_HZ === 0
const OFF_CADENCE_TICK = 31;

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function ship(id: string, shipClass: ShipClassId = 'frigate'): ShipInstance {
  return { id, shipClass, hp: { current: 1, max: 1 }, xp: 0 };
}

function planet(
  id: string,
  opts: {
    ownerId?: FactionId | null;
    occupationResistance?: number;
    income?: number;
    garrison?: ShipInstance[];
  } = {},
): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId: 'ownerId' in opts ? (opts.ownerId ?? null) : 'charter',
    income: opts.income,
    occupationResistance: opts.occupationResistance,
    production: { queue: [] },
    garrison: opts.garrison ?? [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function dockedFleet(
  id: string,
  ownerId: FactionId,
  systemId: string,
  ships: ShipInstance[],
): Fleet {
  return {
    id,
    ownerFactionId: ownerId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

function claimEvent(planetId: string, toOwnerId: FactionId): PlanetCapturedEvent {
  return { planetId, fromOwnerId: null, toOwnerId };
}

function decaptureEvent(planetId: string, fromOwnerId: FactionId): PlanetCapturedEvent {
  return { planetId, fromOwnerId, toOwnerId: null };
}

function resistanceOf(planets: readonly Planet[], id: string): number | undefined {
  return planets.find((p) => p.id === id)?.occupationResistance;
}

// -----------------------------------------------------------------------------
// 1. Seed / clear on transition
// -----------------------------------------------------------------------------

describe('seed & clear on capture transitions', () => {
  test('a claim (Unowned → Owned) seeds resistance to the initial value', () => {
    const before = [planet('planet-00', { ownerId: 'charter', occupationResistance: undefined })];
    const after = applyOccupationStep(
      before,
      [],
      [claimEvent('planet-00', 'charter')],
      CADENCE_TICK,
    );
    expect(resistanceOf(after, 'planet-00')).toBe(occupationResistanceInitial);
  });

  test('a decapture (Owned → Unowned) clears any stale resistance to 0', () => {
    const before = [planet('planet-00', { ownerId: null, occupationResistance: 80 })];
    const after = applyOccupationStep(
      before,
      [],
      [decaptureEvent('planet-00', 'charter')],
      CADENCE_TICK,
    );
    expect(resistanceOf(after, 'planet-00')).toBe(0);
  });

  test('seeding takes precedence over decay on the same tick (no same-tick decay)', () => {
    // A world claimed on a cadence tick starts at full resistance, it does not
    // also decay one step on the same tick.
    const before = [planet('planet-00', { ownerId: 'charter', occupationResistance: undefined })];
    const after = applyOccupationStep(
      before,
      [],
      [claimEvent('planet-00', 'charter')],
      CADENCE_TICK,
    );
    expect(resistanceOf(after, 'planet-00')).toBe(occupationResistanceInitial);
  });
});

// -----------------------------------------------------------------------------
// 2. Cadence gating / no-op
// -----------------------------------------------------------------------------

describe('cadence gating', () => {
  test('off-cadence tick with no capture events is a reference-equal no-op', () => {
    const before = [planet('planet-00', { occupationResistance: 100 })];
    const after = applyOccupationStep(before, [], [], OFF_CADENCE_TICK);
    expect(after).toBe(before); // same array reference
  });

  test('off-cadence tick still seeds on a capture event', () => {
    const before = [planet('planet-00', { ownerId: 'charter', occupationResistance: undefined })];
    const after = applyOccupationStep(
      before,
      [],
      [claimEvent('planet-00', 'charter')],
      OFF_CADENCE_TICK,
    );
    expect(resistanceOf(after, 'planet-00')).toBe(occupationResistanceInitial);
  });

  test('off-cadence tick does NOT decay an existing resistance', () => {
    const before = [planet('planet-00', { occupationResistance: 100 })];
    const after = applyOccupationStep(
      before,
      [],
      [claimEvent('planet-99', 'charter')],
      OFF_CADENCE_TICK,
    );
    // planet-99 isn't present; planet-00 must be untouched (no decay off-cadence).
    expect(resistanceOf(after, 'planet-00')).toBe(100);
  });
});

// -----------------------------------------------------------------------------
// 3. Decay rate
// -----------------------------------------------------------------------------

describe('decay rate (single occupied world ⇒ count = 1)', () => {
  // At count 1 the expansion divisor is the identity, so these isolate the
  // garrison/fleet/cap mechanics. Decay per call: base 40, garrison +40/power,
  // docked +40/power at quarter weight, capped at 500.
  const FULL = occupationResistanceMax; // 10000

  test('ungarrisoned world decays by the base trickle (40/s)', () => {
    const before = [planet('planet-00', { occupationResistance: FULL, garrison: [] })];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 40);
  });

  test('garrison accelerates decay at full capture weight (cruiser → +160/s)', () => {
    const before = [
      planet('planet-00', { occupationResistance: FULL, garrison: [ship('s0', 'cruiser')] }),
    ];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 200); // 40 base + 4·40 garrison
  });

  test('a docked owner fleet adds a small (quarter-weight) bonus', () => {
    // Destroyer power 12 → floor(12·40 / 4) = 120 → decay 40 + 120 = 160.
    const before = [planet('planet-00', { ownerId: 'charter', occupationResistance: FULL })];
    const fleets = [dockedFleet('f0', 'charter', 'system-00', [ship('s0', 'destroyer')])];
    const after = applyOccupationStep(before, fleets, [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 160);
  });

  test('an enemy docked fleet does NOT accelerate pacification', () => {
    const before = [planet('planet-00', { ownerId: 'charter', occupationResistance: FULL })];
    const fleets = [dockedFleet('f0', 'marshalate', 'system-00', [ship('s0', 'destroyer')])];
    const after = applyOccupationStep(before, fleets, [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 40); // base only
  });

  test('decay is clamped at the cap', () => {
    // Garrison power well above the cap.
    const garrison = [ship('s0', 'destroyer'), ship('s1', 'destroyer')]; // 24 power
    const before = [planet('planet-00', { occupationResistance: FULL, garrison })];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - occupationDecayCap);
  });

  test('resistance never goes below 0', () => {
    const garrison = [ship('s0', 'destroyer')]; // would remove far more than 2
    const before = [planet('planet-00', { occupationResistance: 2, garrison })];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(0);
  });

  test('a pacified (0) or unowned world is untouched and kept by reference', () => {
    const pacified = planet('planet-00', { occupationResistance: 0 });
    const unowned = planet('planet-01', { ownerId: null, occupationResistance: 5000 });
    const before = [pacified, unowned];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(after.find((p) => p.id === 'planet-00')).toBe(pacified);
    expect(after.find((p) => p.id === 'planet-01')).toBe(unowned);
  });
});

// -----------------------------------------------------------------------------
// 3b. Rapid-expansion penalty (per-faction dilution)
// -----------------------------------------------------------------------------

describe('rapid-expansion penalty', () => {
  const FULL = occupationResistanceMax;

  test('more simultaneously-occupied worlds ⇒ every one of them pacifies slower', () => {
    // Three ungarrisoned charter worlds, all resisting → count = 3.
    // diluted = floor(40 · 2 / (2 + 2)) = 20, vs 40 for a lone world.
    const before = [
      planet('planet-00', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-01', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-02', { ownerId: 'charter', occupationResistance: FULL }),
    ];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    for (const id of ['planet-00', 'planet-01', 'planet-02']) {
      expect(resistanceOf(after, id)).toBe(FULL - 20);
    }
  });

  test('the tax is per-faction — a rival charter is not slowed by your occupations', () => {
    // Charter holds 3 (count 3 → −20); marshalate hold 1 (count 1 → −40).
    const before = [
      planet('planet-00', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-01', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-02', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-09', { ownerId: 'marshalate', occupationResistance: FULL }),
    ];
    const after = applyOccupationStep(before, [], [], CADENCE_TICK);
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 20);
    expect(resistanceOf(after, 'planet-09')).toBe(FULL - 40);
  });

  test('a world claimed THIS tick counts toward its owner’s tally immediately', () => {
    // Two charter worlds already resisting + a third claimed this cadence tick.
    // The claimed world is seeded (no same-tick decay); the two existing ones see
    // count = 3 (the fresh claim included) → −20 rather than −26 (count 2).
    const before = [
      planet('planet-00', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-01', { ownerId: 'charter', occupationResistance: FULL }),
      planet('planet-02', { ownerId: 'charter', occupationResistance: undefined }),
    ];
    const after = applyOccupationStep(
      before,
      [],
      [claimEvent('planet-02', 'charter')],
      CADENCE_TICK,
    );
    expect(resistanceOf(after, 'planet-02')).toBe(occupationResistanceInitial); // seeded, no decay
    expect(resistanceOf(after, 'planet-00')).toBe(FULL - 20);
    expect(resistanceOf(after, 'planet-01')).toBe(FULL - 20);
  });
});

// -----------------------------------------------------------------------------
// 4. Income coupling (the balance formula)
// -----------------------------------------------------------------------------

describe('effectiveIncomeForPlanet penalty', () => {
  const FULL = occupationResistanceMax; // 10000
  test('full resistance drains income to −base', () => {
    expect(effectiveIncomeForPlanet({ income: 8, occupationResistance: FULL })).toBe(-8);
  });
  test('half resistance breaks even', () => {
    expect(effectiveIncomeForPlanet({ income: 8, occupationResistance: FULL / 2 })).toBe(0);
  });
  test('quarter resistance pays a reduced positive income', () => {
    expect(effectiveIncomeForPlanet({ income: 8, occupationResistance: FULL / 4 })).toBe(4);
  });
  test('no resistance pays the full authored income', () => {
    expect(effectiveIncomeForPlanet({ income: 8, occupationResistance: 0 })).toBe(8);
    expect(effectiveIncomeForPlanet({ income: 8 })).toBe(8);
  });
});

describe('occupationDecayPerSecond formula', () => {
  test('base only when nothing on-site (count 1)', () => {
    expect(occupationDecayPerSecond(0, 0, 1)).toBe(40);
  });
  test('garrison full weight, fleet quarter weight (count 1)', () => {
    expect(occupationDecayPerSecond(4, 0, 1)).toBe(200); // 40 + 4·40
    expect(occupationDecayPerSecond(0, 12, 1)).toBe(160); // 40 + floor(12·40/4)
    expect(occupationDecayPerSecond(4, 12, 1)).toBe(320);
  });
  test('clamped at the cap before dilution', () => {
    expect(occupationDecayPerSecond(50, 0, 1)).toBe(occupationDecayCap);
  });
  test('rapid-expansion divisor slows the rate as the occupied count climbs', () => {
    expect(occupationDecayPerSecond(0, 0, 1)).toBe(40); // K/(K) = 1
    expect(occupationDecayPerSecond(0, 0, 2)).toBe(26); // floor(40·2/3)
    expect(occupationDecayPerSecond(0, 0, 3)).toBe(20); // floor(40·2/4)
    expect(occupationDecayPerSecond(0, 0, 4)).toBe(16); // floor(40·2/5)
  });
  test('dilution applies to garrisoned worlds too (uniform tax)', () => {
    // Cruiser garrison ⇒ capped-rate 200; at count 3 it is still diluted to 100.
    expect(occupationDecayPerSecond(4, 0, 3)).toBe(100); // floor(200·2/4)
  });
  test('floored at the minimum so a sprawling charter still pacifies', () => {
    expect(occupationDecayPerSecond(0, 0, 20)).toBe(occupationDecayMinPerSecond);
  });
});
