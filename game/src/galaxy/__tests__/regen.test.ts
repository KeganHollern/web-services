// @vitest-environment node
//
// Docked-repair pass (ship HP regen) — pinned behaviours per the regen.ts
// header:
//   1. Cadence: applies on tick % 30 === 0 only; non-cadence ticks are a
//      reference-equal no-op so the per-tick state hash is stable.
//   2. Eligibility: docked fleets at FRIENDLY worlds + garrisons heal;
//      in-transit fleets, fleets at neutral/hostile worlds, systems with an
//      active encounter, and contested planets (capture in progress) do not.
//   3. Rate: `regenPerSecondFor(class, planet)` per second, clamped to the
//      ship's own hp.max; `repair-yard` multiplies via `regenMult`.
//   4. Reference stability: untouched ships / fleets / planets keep their
//      identity; a fully-healed world heals nothing and changes nothing.

import { describe, expect, test } from 'vitest';

import { hpForClass, modifierEffect, regenPerSecondFor } from '@core/balance';
import type {
  Encounter,
  FactionId,
  Fleet,
  GalaxyState,
  Planet,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { applyRegenStep } from '../regen';
import { galaxyTick } from '../tick';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function ship(id: string, current: number, shipClass: ShipClassId = 'frigate'): ShipInstance {
  return { id, shipClass, hp: { current, max: hpForClass(shipClass) }, xp: 0 };
}

function planet(overrides: Partial<Planet> = {}): Planet {
  return {
    id: overrides.id ?? 'planet-00',
    systemId: overrides.systemId ?? overrides.id ?? 'system-00',
    ...('modifiers' in overrides ? { modifiers: overrides.modifiers } : {}),
    ownerId: 'ownerId' in overrides ? (overrides.ownerId ?? null) : 'charter',
    production: overrides.production ?? { queue: [] },
    garrison: overrides.garrison ?? [],
    captureProgress: overrides.captureProgress ?? { factionId: null, progress: 0 },
    position: overrides.position ?? { x: 0, y: 0 },
  };
}

function fleet(overrides: Partial<Fleet> = {}): Fleet {
  return {
    id: overrides.id ?? 'fleet-1',
    ownerFactionId: overrides.ownerFactionId ?? 'charter',
    location: overrides.location ?? { kind: 'docked', systemId: 'system-00' },
    ships: overrides.ships ?? [ship('s-1', 10)],
  };
}

function encounterAt(systemId: string): Encounter {
  return {
    id: `enc-${systemId}`,
    systemId,
    participants: ['charter', 'marshalate'] as FactionId[],
    startedAtTick: 0,
    battleSeed: 1,
  };
}

const CADENCE_TICK = 30;

// -----------------------------------------------------------------------------

describe('applyRegenStep — cadence', () => {
  test('non-cadence tick is a reference-equal no-op', () => {
    const fleets = [fleet()];
    const planets = [planet()];
    const r = applyRegenStep(fleets, planets, [], 31);
    expect(r.fleets).toBe(fleets);
    expect(r.planets).toBe(planets);
  });

  test('cadence tick heals a damaged docked fleet at its own world', () => {
    const f = fleet({ ships: [ship('s-1', 10)] });
    const r = applyRegenStep([f], [planet()], [], CADENCE_TICK);
    expect(r.fleets[0]!.ships[0]!.hp.current).toBe(10 + regenPerSecondFor('frigate'));
  });
});

describe('applyRegenStep — eligibility', () => {
  test('in-transit fleets do not heal', () => {
    const f = fleet({
      location: {
        kind: 'transit',
        fromSystemId: 'system-00',
        toSystemId: 'system-01',
        transitProgress: 5,
      },
      ships: [ship('s-1', 10)],
    });
    const r = applyRegenStep([f], [planet()], [], CADENCE_TICK);
    expect(r.fleets[0]).toBe(f);
  });

  test('fleets docked at neutral or hostile worlds do not heal', () => {
    const atNeutral = fleet({ id: 'f-1', ships: [ship('s-1', 10)] });
    const atHostile = fleet({
      id: 'f-2',
      location: { kind: 'docked', systemId: 'system-01' },
      ships: [ship('s-2', 10)],
    });
    const planets = [
      planet({ id: 'planet-00', systemId: 'system-00', ownerId: null }),
      planet({ id: 'planet-01', systemId: 'system-01', ownerId: 'marshalate' }),
    ];
    const r = applyRegenStep([atNeutral, atHostile], planets, [], CADENCE_TICK);
    expect(r.fleets[0]).toBe(atNeutral);
    expect(r.fleets[1]).toBe(atHostile);
  });

  test('systems with an active encounter do not heal (fleet nor garrison)', () => {
    const f = fleet({ ships: [ship('s-1', 10)] });
    const p = planet({ garrison: [ship('g-1', 10)] });
    const r = applyRegenStep([f], [p], [encounterAt('system-00')], CADENCE_TICK);
    expect(r.fleets[0]).toBe(f);
    expect(r.planets[0]).toBe(p);
  });

  test('contested planets (capture in progress) do not heal', () => {
    const f = fleet({ ships: [ship('s-1', 10)] });
    const p = planet({
      garrison: [ship('g-1', 10)],
      captureProgress: { factionId: 'marshalate', progress: 0.4 },
    });
    const r = applyRegenStep([f], [p], [], CADENCE_TICK);
    expect(r.fleets[0]).toBe(f);
    expect(r.planets[0]).toBe(p);
  });

  test('garrison ships heal on owned, peaceful worlds', () => {
    const p = planet({ garrison: [ship('g-1', 10, 'cruiser')] });
    const r = applyRegenStep([], [p], [], CADENCE_TICK);
    expect(r.planets[0]!.garrison[0]!.hp.current).toBe(10 + regenPerSecondFor('cruiser'));
  });
});

describe('applyRegenStep — rate, clamp, modifier', () => {
  test('heals at the per-class rate and clamps to hp.max', () => {
    const nearlyFull = ship('s-1', hpForClass('frigate') - 1);
    const f = fleet({ ships: [nearlyFull] });
    const r = applyRegenStep([f], [planet()], [], CADENCE_TICK);
    expect(r.fleets[0]!.ships[0]!.hp.current).toBe(hpForClass('frigate'));
  });

  test('repair-yard multiplies the rate', () => {
    const p = planet({ modifiers: ['repair-yard'] });
    const base = regenPerSecondFor('destroyer');
    const boosted = regenPerSecondFor('destroyer', p);
    expect(boosted).toBe(base * (modifierEffect('repair-yard').regenMult ?? 1));

    const f = fleet({ ships: [ship('s-1', 100, 'destroyer')] });
    const r = applyRegenStep([f], [p], [], CADENCE_TICK);
    expect(r.fleets[0]!.ships[0]!.hp.current).toBe(100 + boosted);
  });

  test('every class has a positive integer baseline rate', () => {
    for (const cls of ['frigate', 'cruiser', 'destroyer'] as const) {
      const rate = regenPerSecondFor(cls);
      expect(rate).toBeGreaterThanOrEqual(1);
      expect(Number.isInteger(rate)).toBe(true);
    }
  });
});

describe('applyRegenStep — reference stability', () => {
  test('full-HP ships leave fleet, planet, and arrays untouched', () => {
    const f = fleet({ ships: [ship('s-1', hpForClass('frigate'))] });
    const p = planet({ garrison: [ship('g-1', hpForClass('frigate'))] });
    const fleets = [f];
    const planets = [p];
    const r = applyRegenStep(fleets, planets, [], CADENCE_TICK);
    expect(r.fleets).toBe(fleets);
    expect(r.planets).toBe(planets);
  });

  test('only the touched fleet is re-allocated; siblings keep identity', () => {
    const damaged = fleet({ id: 'f-1', ships: [ship('s-1', 10)] });
    const full = fleet({ id: 'f-2', ships: [ship('s-2', hpForClass('frigate'))] });
    const r = applyRegenStep([damaged, full], [planet()], [], CADENCE_TICK);
    expect(r.fleets[0]).not.toBe(damaged);
    expect(r.fleets[1]).toBe(full);
  });
});

// -----------------------------------------------------------------------------
// End-to-end via galaxyTick — pins the tick.ts wiring, not just the reducer.
// -----------------------------------------------------------------------------

describe('regen — end-to-end via galaxyTick', () => {
  function makeGalaxy(opts: { planets: readonly Planet[]; fleets: readonly Fleet[] }): GalaxyState {
    return {
      tick: 0,
      rngSeed: 0,
      era: 'armistice',
      factions: [
        {
          id: 'charter',
          name: 'charter',
          color: '#000000',
          credits: 10_000,
          bankruptcy: { status: 'solvent', counter: 0 },
        },
      ],
      planets: [...opts.planets],
      fleets: [...opts.fleets],
      hyperlanes: [],
      encounters: [],
      techState: { charter: {} },
      victoryRule: 'eliminate',
    };
  }

  test('a damaged docked fleet + garrison heal over simulated seconds; full HP is the ceiling', () => {
    const start = 10;
    let state = makeGalaxy({
      planets: [planet({ garrison: [ship('g-1', start)] })],
      fleets: [fleet({ ships: [ship('s-1', start)] })],
    });
    // 5 simulated seconds = 5 cadence fires.
    for (let t = 0; t < 150; t++) state = galaxyTick(state).next;
    const rate = regenPerSecondFor('frigate');
    expect(state.fleets[0]!.ships[0]!.hp.current).toBe(start + 5 * rate);
    expect(state.planets[0]!.garrison[0]!.hp.current).toBe(start + 5 * rate);

    // Run long past full — clamps at max, and the state hash stays put
    // (reference-stable fleet once healed).
    for (let t = 0; t < 30 * 120; t++) state = galaxyTick(state).next;
    expect(state.fleets[0]!.ships[0]!.hp.current).toBe(hpForClass('frigate'));
    expect(state.planets[0]!.garrison[0]!.hp.current).toBe(hpForClass('frigate'));
  });
});
