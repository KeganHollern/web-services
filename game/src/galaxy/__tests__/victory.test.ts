// @vitest-environment node
//
// Galaxy victory / elimination detection coverage. Pinned behaviours
// (galaxy.md, Winning):
//
//   1. ELIMINATE (single faction): A loses last planet → one
//      `faction-eliminated` event. B and C still own planets → no
//      `game-victory`. Then C loses last planet → one
//      `faction-eliminated` event + one `game-victory` event with
//      `winnerFactionId = B`.
//   2. SIMULTANEOUS: in a 4-faction game with A, B, C, D all alive,
//      B and C both transition to zero on the same tick → two
//      `faction-eliminated` events emitted in (factionId asc) order;
//      no `game-victory` because two survivors (A, D) remain.
//   3. DRAW: every faction transitions to zero on the same tick →
//      one `faction-eliminated` per faction in (factionId asc) order
//      + one `game-victory` with `winnerFactionId: null`.
//   4. IDEMPOTENCY: re-running the reducer with already-eliminated
//      factions (pre == 0 == post) emits no events; victory once
//      reached does not re-fire on subsequent ticks.
//   5. VICTORY-RULE: `'eliminate'` is the active v1 rule;
//      `'core-control'` falls through to eliminate behaviour (TODO
//      marker).
//   6. INTEGRATION + DETERMINISM: events flow through `galaxyTick`;
//      bit-identical output across two runs of the same fixture.

import { describe, expect, test } from 'vitest';

import type {
  BuildOrder,
  Faction,
  Fleet,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipInstance,
} from '@core/types';

import { galaxyTick } from '../tick';
import { detectVictory } from '../victory';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function faction(id: string, credits = 1000): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, ownerId: string | null): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] as readonly BuildOrder[] },
    garrison: [] as readonly ShipInstance[],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets?: readonly Fleet[];
  hyperlanes?: readonly Hyperlane[];
  victoryRule?: GalaxyState['victoryRule'];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0xa15ed,
    era: 'armistice',
    factions: [...opts.factions].sort(compareById),
    planets: [...opts.planets].sort(compareById),
    fleets: [...(opts.fleets ?? [])].sort(compareById),
    hyperlanes: [...(opts.hyperlanes ?? [])].sort(compareById),
    encounters: [],
    techState: Object.fromEntries(opts.factions.map((f) => [f.id, {}])),
    victoryRule: opts.victoryRule ?? 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// detectVictory — pure function unit tests
// -----------------------------------------------------------------------------

describe('detectVictory — single-faction elimination', () => {
  test('4-faction game (effectively 3-faction: A, B, C own planets; D never has any) — A loses last planet → one faction-eliminated for A, no game-victory', () => {
    const factions = [faction('A'), faction('B'), faction('C'), faction('D')];
    const prevPlanets = [planet('planet-1', 'A'), planet('planet-2', 'B'), planet('planet-3', 'C')];
    const nextPlanets = [
      planet('planet-1', null), // A loses last planet
      planet('planet-2', 'B'),
      planet('planet-3', 'C'),
    ];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      42,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'A' }]);
    expect(victoryEvents).toEqual([]);
  });

  test('subsequent tick — C loses last planet → faction-eliminated for C + game-victory for B', () => {
    const factions = [faction('A'), faction('B'), faction('C'), faction('D')];
    // After A's elimination: A and D own no planets; B and C still alive.
    const prevPlanets = [
      planet('planet-1', null),
      planet('planet-2', 'B'),
      planet('planet-3', 'C'),
    ];
    const nextPlanets = [
      planet('planet-1', null),
      planet('planet-2', 'B'),
      planet('planet-3', null), // C loses last planet
    ];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      77,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'C' }]);
    expect(victoryEvents).toEqual([{ winnerFactionId: 'B', tick: 77 }]);
  });
});

describe('detectVictory — simultaneous elimination (no game-victory while survivors remain)', () => {
  test('4-faction game, B and C both hit 0 same tick, A and D still own planets → two faction-eliminated in (factionId asc) order, no game-victory', () => {
    const factions = [faction('A'), faction('B'), faction('C'), faction('D')];
    const prevPlanets = [
      planet('planet-1', 'A'),
      planet('planet-2', 'B'),
      planet('planet-3', 'C'),
      planet('planet-4', 'D'),
    ];
    const nextPlanets = [
      planet('planet-1', 'A'),
      planet('planet-2', null),
      planet('planet-3', null),
      planet('planet-4', 'D'),
    ];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      100,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'B' }, { factionId: 'C' }]);
    expect(victoryEvents).toEqual([]);
  });

  test('emission order is deterministic regardless of input factions array ordering', () => {
    const factionsDesc = [faction('D'), faction('C'), faction('B'), faction('A')];
    const prevPlanets = [
      planet('planet-1', 'A'),
      planet('planet-2', 'B'),
      planet('planet-3', 'C'),
      planet('planet-4', 'D'),
    ];
    const nextPlanets = [
      planet('planet-1', 'A'),
      planet('planet-2', null),
      planet('planet-3', null),
      planet('planet-4', 'D'),
    ];

    const { eliminationEvents } = detectVictory(
      factionsDesc,
      prevPlanets,
      nextPlanets,
      100,
      'eliminate',
    );

    expect(eliminationEvents.map((e) => e.factionId)).toEqual(['B', 'C']);
  });
});

describe('detectVictory — draw (all factions hit 0 same tick)', () => {
  test('all-zero transition → game-victory with winnerFactionId: null + faction-eliminated for each, factionId asc', () => {
    const factions = [faction('A'), faction('B'), faction('C')];
    const prevPlanets = [planet('planet-1', 'A'), planet('planet-2', 'B'), planet('planet-3', 'C')];
    const nextPlanets = [
      planet('planet-1', null),
      planet('planet-2', null),
      planet('planet-3', null),
    ];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      999,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'A' }, { factionId: 'B' }, { factionId: 'C' }]);
    expect(victoryEvents).toEqual([{ winnerFactionId: null, tick: 999 }]);
  });

  test('two-faction draw — both die together → both eliminated + game-victory null', () => {
    const factions = [faction('A'), faction('B')];
    const prevPlanets = [planet('planet-1', 'A'), planet('planet-2', 'B')];
    const nextPlanets = [planet('planet-1', null), planet('planet-2', null)];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      5,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'A' }, { factionId: 'B' }]);
    expect(victoryEvents).toEqual([{ winnerFactionId: null, tick: 5 }]);
  });
});

describe('detectVictory — idempotency', () => {
  test('already-eliminated faction (pre == 0, post == 0) emits no event', () => {
    const factions = [faction('A'), faction('B')];
    const prevPlanets = [planet('planet-1', null), planet('planet-2', 'B')];
    const nextPlanets = [planet('planet-1', null), planet('planet-2', 'B')];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      10,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([]);
    expect(victoryEvents).toEqual([]);
  });

  test('game already won (pre count == 1) emits no game-victory even if a planet flips', () => {
    const factions = [faction('A'), faction('B'), faction('C')];
    // Only B owns planets pre-tick (game already won); A and C both at 0.
    const prevPlanets = [
      planet('planet-1', 'B'),
      planet('planet-2', 'B'),
      planet('planet-3', null),
    ];
    // B captures another unowned planet — no transition for any faction.
    const nextPlanets = [planet('planet-1', 'B'), planet('planet-2', 'B'), planet('planet-3', 'B')];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      200,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([]);
    expect(victoryEvents).toEqual([]);
  });

  test('pre count == 1 and post count == 0 (lone survivor decaptures) emits no game-victory', () => {
    const factions = [faction('A'), faction('B')];
    const prevPlanets = [planet('planet-1', null), planet('planet-2', 'B')];
    const nextPlanets = [planet('planet-1', null), planet('planet-2', null)];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      11,
      'eliminate',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'B' }]);
    // Game already had ≤1 non-eliminated faction pre-tick — no fresh
    // victory transition.
    expect(victoryEvents).toEqual([]);
  });
});

describe('detectVictory — victoryRule handling', () => {
  test("victoryRule: 'core-control' is treated as eliminate (not implemented)", () => {
    const factions = [faction('A'), faction('B')];
    const prevPlanets = [planet('planet-1', 'A'), planet('planet-2', 'B')];
    const nextPlanets = [planet('planet-1', null), planet('planet-2', 'B')];

    const { eliminationEvents, victoryEvents } = detectVictory(
      factions,
      prevPlanets,
      nextPlanets,
      33,
      'core-control',
    );

    expect(eliminationEvents).toEqual([{ factionId: 'A' }]);
    expect(victoryEvents).toEqual([{ winnerFactionId: 'B', tick: 33 }]);
  });
});

// -----------------------------------------------------------------------------
// galaxyTick — integration: events flow through the tick reducer
// -----------------------------------------------------------------------------

describe('galaxyTick — victory wire-up', () => {
  test('owner-flip via capture surfaces faction-eliminated through GalaxyTickResult', () => {
    // Minimal scenario: B has a docked fleet at A's planet (capture in
    // progress); A has no defenders. Drive ticks until A's last planet
    // transitions to Unowned via decapture — observe the elimination
    // event on that tick.
    const factionA = faction('A', 1000);
    const factionB = faction('B', 1000);
    // A owns one planet (system-x). B has a docked fleet there (captures
    // begin immediately per galaxy.md).
    const planetA: Planet = {
      ...planet('planet-x', 'A'),
      // Pre-set capture progress so the decapture transition lands on
      // the very next tick (avoids running ~100 ticks just to step the
      // capture meter — that's covered by capture.test.ts).
      // Pre-set capture progress just below 1.0 so the first
      // tick's advance (1/600 with 1 frigate ≈ 0.00167) lands the
      // decapture transition — avoids spinning ~100 ticks just to
      // step the capture meter (that's covered by capture.test.ts).
      captureProgress: { factionId: 'B', progress: 0.999 },
    };
    const bFleet: Fleet = {
      id: 'fleet-b1',
      ownerFactionId: 'B',
      location: { kind: 'docked', systemId: 'system-x' },
      ships: [
        {
          id: 'ship-b1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    // Give B its own planet too so eliminations of B are not also in scope.
    const planetB: Planet = planet('planet-y', 'B');

    const galaxy = makeGalaxy({
      factions: [factionA, factionB],
      planets: [planetA, planetB],
      fleets: [bFleet],
    });

    const result = galaxyTick(galaxy);

    // Decapture half-step: A loses planet-x to Unowned. A's owned count
    // goes 1 → 0 → emit faction-eliminated for A. B's count unchanged.
    expect(result.next.planets.find((p) => p.id === 'planet-x')!.ownerId).toBe(null);
    expect(result.eliminationEvents).toEqual([{ factionId: 'A' }]);
    // Survivor count after this tick: B only (1) → game-victory(B).
    expect(result.victoryEvents).toEqual([{ winnerFactionId: 'B', tick: galaxy.tick + 1 }]);
  });

  test('paused tick (multiplier 0) emits no elimination or victory events', () => {
    const factionA = faction('A');
    const factionB = faction('B');
    const planetA: Planet = {
      ...planet('planet-x', 'A'),
      // Pre-set capture progress just below 1.0 so the first
      // tick's advance (1/600 with 1 frigate ≈ 0.00167) lands the
      // decapture transition — avoids spinning ~100 ticks just to
      // step the capture meter (that's covered by capture.test.ts).
      captureProgress: { factionId: 'B', progress: 0.999 },
    };
    const bFleet: Fleet = {
      id: 'fleet-b1',
      ownerFactionId: 'B',
      location: { kind: 'docked', systemId: 'system-x' },
      ships: [
        {
          id: 'ship-b1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const galaxy = makeGalaxy({
      factions: [factionA, factionB],
      planets: [planetA, planet('planet-y', 'B')],
      fleets: [bFleet],
    });

    // Pause: multiplier 0. Capture step is skipped, so no ownership flips,
    // so no elimination events should fire — even if pre-tick progress
    // was 0.95.
    const result = galaxyTick(galaxy, [], null, 0);

    expect(result.eliminationEvents).toEqual([]);
    expect(result.victoryEvents).toEqual([]);
    // Sanity: planet ownership unchanged.
    expect(result.next.planets.find((p) => p.id === 'planet-x')!.ownerId).toBe('A');
  });
});

describe('galaxyTick — determinism', () => {
  test('two identical fixture runs produce bit-identical elimination + victory streams', () => {
    function fixtureGalaxy(): GalaxyState {
      const planetA: Planet = {
        ...planet('planet-x', 'A'),
        // Pre-set capture progress just below 1.0 so the first
        // tick's advance (1/600 with 1 frigate ≈ 0.00167) lands the
        // decapture transition — avoids spinning ~100 ticks just to
        // step the capture meter (that's covered by capture.test.ts).
        captureProgress: { factionId: 'B', progress: 0.999 },
      };
      const bFleet: Fleet = {
        id: 'fleet-b1',
        ownerFactionId: 'B',
        location: { kind: 'docked', systemId: 'system-x' },
        ships: [
          {
            id: 'ship-b1',
            shipClass: 'frigate',
            hp: { current: 80, max: 80 },
            xp: 0,
          },
        ],
      };
      return makeGalaxy({
        factions: [faction('A'), faction('B')],
        planets: [planetA, planet('planet-y', 'B')],
        fleets: [bFleet],
      });
    }

    // Run the same scenario twice over a multi-tick window. The streams
    // of elimination + victory events (and the tick at which each fires)
    // must be bit-identical across runs.
    function runScenario(): {
      eliminations: readonly { tick: number; factionId: string }[];
      victories: readonly { tick: number; winnerFactionId: string | null }[];
    } {
      let state = fixtureGalaxy();
      const eliminations: { tick: number; factionId: string }[] = [];
      const victories: { tick: number; winnerFactionId: string | null }[] = [];
      for (let t = 0; t < 5; t++) {
        const r = galaxyTick(state);
        for (const e of r.eliminationEvents) {
          eliminations.push({ tick: r.next.tick, factionId: e.factionId });
        }
        for (const v of r.victoryEvents) {
          victories.push({ tick: v.tick, winnerFactionId: v.winnerFactionId });
        }
        state = r.next;
      }
      return { eliminations, victories };
    }

    const runA = runScenario();
    const runB = runScenario();
    expect(JSON.stringify(runA)).toBe(JSON.stringify(runB));
    // Sanity: the streams are non-empty (the decapture transition fired).
    expect(runA.eliminations.length).toBeGreaterThanOrEqual(1);
    expect(runA.victories.length).toBe(1);
  });
});
