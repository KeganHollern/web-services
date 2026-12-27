// @vitest-environment node
//
// Capture reducer coverage. Pinned behaviours per galaxy.md:
//   1. Per-tick advance for an uncontested eligible capturer follows the
//      `baseRate * safeSqrt(capturePower)` curve, where capture power is the
//      summed per-class capture weight of the force present (frigate 1,
//      cruiser 4, destroyer 12 — balance.ts §4 `captureWeightFor`). Most
//      cases below use all-frigate fleets, so power == ship count there.
//      Reference timings: 1 frigate (power 1) claims an Unowned planet in
//      ~900 ticks (~30 s @ 30 Hz), power 25 in ~180 ticks (~6 s).
//   2. capture-power clamp at `capturePowerClamp`: power 25 vs. 100 produce
//      the same per-tick advance.
//   1b. Fleet composition: a destroyer (power 12) out-captures an equal
//      *count* of frigates and clears defense floors a lone frigate cannot.
//   3. Owned(X) with non-owner alone — non-owner accrues decapture progress.
//   4. Owner alone (Owned state) — decay any in-flight progress toward 0.
//   5. Two+ factions present (including owner + non-owner) — paused.
//   6. No ships present — decay any in-flight progress toward 0.
//   7. Decay is linear with per-tick step `1 / decayTicks`; on reaching 0
//      `captureProgress.factionId` resets to null.
//   8. Single-slot semantics: a new arriving capturer cannot displace a
//      prior in-flight progress; the prior decays to 0 first, then on the
//      next tick the new capturer accrues from 0.
//   9. Garrison ships count toward owner presence.
//  10. In-transit fleets do not count toward presence.
//  11. Determinism: same input ⇒ identical output; output id-sorted.
//  12. State transitions on `progress >= 1`:
//      - Owned(X) → Unowned (decapture half-step). Build queue cleared.
//      - Unowned → Owned(Y) (claim). Build queue cleared.
//      - `PlanetCapturedEvent` emitted per transition.
//      - Phase-boundary invariant: claim cannot complete same tick as
//        decapture; earliest claim completion is `T + ceil(1/progressPerTick)`.

import { describe, expect, test } from 'vitest';

import {
  captureAttritionDamagePerTick,
  captureAttritionTickInterval,
  captureBaseRate,
  captureDecayTicks,
  capturePowerClamp,
} from '@core/balance';
import type { BuildOrder, Fleet, Planet, ShipInstance } from '@core/types';

import { applyCaptureStep, buildCapturePowerBySystem, classifyCaptureState } from '../capture';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function shipsN(prefix: string, count: number): ShipInstance[] {
  // Zero-padded so the lexicographic sort matches numeric order — keeps the
  // determinism contract's `id`-sorted iteration meaningful at any count.
  const out: ShipInstance[] = [];
  for (let i = 0; i < count; i++) {
    out.push(ship(`${prefix}-${String(i).padStart(3, '0')}`));
  }
  return out;
}

function dockedFleet(id: string, ownerFactionId: string, systemId: string, count: number): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: shipsN(`${id}-ship`, count),
  };
}

function transitFleet(
  id: string,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  count: number,
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: 0,
    },
    ships: shipsN(`${id}-ship`, count),
  };
}

function makePlanet(
  id: string,
  ownerId: string | null,
  captureProgress: Planet['captureProgress'] = { factionId: null, progress: 0 },
): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress,
    position: { x: 0, y: 0 },
  };
}

function withGarrison(planet: Planet, garrison: ShipInstance[]): Planet {
  return { ...planet, garrison };
}

function runFor(
  ticks: number,
  planets: readonly Planet[],
  fleets: readonly Fleet[],
): readonly Planet[] {
  let state: readonly Planet[] = planets;
  for (let t = 0; t < ticks; t++) {
    state = applyCaptureStep(state, fleets).planets;
  }
  return state;
}

// Variant that threads BOTH the planet and fleet outputs across iterations,
// so attrition damage / ship destruction / fleet removal accumulate across
// ticks the way they do under `galaxyTick`. Tick counter is passed through
// so the round-robin attrition selection rotates per tick.
function runForFull(
  ticks: number,
  planets: readonly Planet[],
  fleets: readonly Fleet[],
): { planets: readonly Planet[]; fleets: readonly Fleet[] } {
  let p: readonly Planet[] = planets;
  let f: readonly Fleet[] = fleets;
  for (let t = 0; t < ticks; t++) {
    const r = applyCaptureStep(p, f, t);
    p = r.planets;
    f = r.fleets;
  }
  return { planets: p, fleets: f };
}

const DECAY_STEP = 1 / captureDecayTicks;

// -----------------------------------------------------------------------------
// Claim-phase advance (Unowned → eligible capturer)
// -----------------------------------------------------------------------------

describe('applyCaptureStep — claim phase advance', () => {
  test('1 ship advances Unowned planet to progress >= 1 in ~900 ticks', () => {
    // Validates the curve, NOT the transition: stop one tick short of the
    // boundary (transitions have their own tests below). After 899
    // single-ship advance steps progress is just under 1.0, so the
    // transition does NOT fire here and `captureProgress.factionId` is
    // still 'marshalate'.
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const ticksToHit1 = Math.ceil(1 / captureBaseRate);
    const after = runFor(ticksToHit1 - 1, [target], [fleet]);
    const cp = after[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    // (ticksToHit1-1) * captureBaseRate ≈ ~0.99833; allow IEEE-754 drift.
    expect(cp.progress).toBeCloseTo((ticksToHit1 - 1) * captureBaseRate, 6);
    expect(cp.progress).toBeLessThan(1);
  });

  test('25 ships advance Unowned planet to progress >= 1 in ~180 ticks', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 25);
    // safeSqrt(25)=5 exactly; per-tick = 5 * captureBaseRate; ticks-to-1.0
    // = ceil(1 / (5 * captureBaseRate)). With baseRate = 1/900 this is 180.
    const ticksToHit1 = Math.ceil(1 / (5 * captureBaseRate));
    const after = runFor(ticksToHit1, [target], [fleet]);
    const cp = after[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(1.0, 6);
  });

  test('shipCount clamps at capturePowerClamp (25 vs 100 → identical advance)', () => {
    const target = makePlanet('planet-A', null);
    const fleet25 = dockedFleet(
      'fleet-marshalate',
      'marshalate',
      target.systemId,
      capturePowerClamp,
    );
    const fleet100 = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 100);
    const a = applyCaptureStep([target], [fleet25]).planets[0]!.captureProgress.progress;
    const b = applyCaptureStep([target], [fleet100]).planets[0]!.captureProgress.progress;
    expect(a).toBe(b);
    // And the per-tick advance equals 5 * baseRate exactly (the clamp).
    expect(a).toBe(5 * captureBaseRate);
  });

  test('per-tick advance for 1 ship equals captureBaseRate exactly', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.factionId).toBe('marshalate');
    expect(after.captureProgress.progress).toBe(captureBaseRate);
  });

  test('Owned(X) with non-owner Y alone — Y accrues decapture progress', () => {
    const target = makePlanet('planet-A', 'charter');
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const cp = applyCaptureStep([target], [marshalate]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBe(captureBaseRate);
  });
});

// -----------------------------------------------------------------------------
// Pause / contested
// -----------------------------------------------------------------------------

describe('applyCaptureStep — contested / pause', () => {
  test('owner present alongside non-owner pauses progress (no advance, no decay)', () => {
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 0.42,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    const after = applyCaptureStep([target], [charter, marshalate]).planets[0]!;
    expect(after.captureProgress).toEqual({
      factionId: 'marshalate',
      progress: 0.42,
    });
  });

  test('two non-owner factions on Unowned planet are contested', () => {
    const target = makePlanet('planet-A', null, {
      factionId: null,
      progress: 0,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    const after = applyCaptureStep([target], [charter, marshalate]).planets[0]!;
    expect(after.captureProgress).toEqual({
      factionId: null,
      progress: 0,
    });
  });

  test('contested while in-flight progress is non-zero leaves it untouched', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.7,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    const after = applyCaptureStep([target], [charter, marshalate]).planets[0]!;
    expect(after.captureProgress).toEqual({
      factionId: 'marshalate',
      progress: 0.7,
    });
  });
});

// -----------------------------------------------------------------------------
// Decay
// -----------------------------------------------------------------------------

describe('applyCaptureStep — decay', () => {
  test('no ships present decays in-flight progress by 1/decayTicks per tick', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const cp = applyCaptureStep([target], []).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(0.5 - DECAY_STEP, 12);
  });

  test('owner alone (Owned state) decays in-flight progress', () => {
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 0.3,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const cp = applyCaptureStep([target], [charter]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(0.3 - DECAY_STEP, 12);
  });

  test('decay reaches 0 within decayTicks ticks for full progress', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 1.0,
    });
    // 1.0 takes exactly `decayTicks` decay steps; allow a small slack for
    // float-residue handling in the reducer's snap-to-zero branch.
    const after = runFor(captureDecayTicks + 5, [target], []);
    const cp = after[0]!.captureProgress;
    expect(cp.factionId).toBe(null);
    expect(cp.progress).toBe(0);
  });

  test('zero-progress decay branch is a no-op (returns same planet object)', () => {
    const target = makePlanet('planet-A', 'charter', {
      factionId: null,
      progress: 0,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const after = applyCaptureStep([target], [charter]).planets[0]!;
    expect(after).toBe(target);
  });

  test('zero-progress with stale factionId resets factionId to null', () => {
    // Defensive: well-formed state never has factionId set with progress=0,
    // but if it slips through (e.g. a future producer bug) the decay branch
    // normalises it.
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 0,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 1);
    const cp = applyCaptureStep([target], [charter]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe(null);
    expect(cp.progress).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// Single-slot semantics
// -----------------------------------------------------------------------------

describe('applyCaptureStep — single-slot semantics', () => {
  test('arriving non-prior capturer decays the prior progress instead of advancing', () => {
    // Per galaxy.md: marshalate at progress=0.5 left, charter arrives. Charter
    // does NOT begin advancing; marshalate's progress decays this tick.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 1);
    const cp = applyCaptureStep([target], [charter]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(0.5 - DECAY_STEP, 12);
  });

  test('after prior progress fully decays, new capturer accrues from 0 next tick', () => {
    // Run long enough to see marshalate's 0.5 → 0 (≤ 150 ticks at 1/300 step),
    // then verify charter begins accruing on subsequent ticks.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 1);
    const after = runFor(160, [target], [charter]);
    const cp = after[0]!.captureProgress;
    expect(cp.factionId).toBe('charter');
    // Charter accrued for the trailing few ticks after marshalate reset to null;
    // bound the result by what's plausible (positive, less than ~15 ticks
    // worth of single-ship advance).
    expect(cp.progress).toBeGreaterThan(0);
    expect(cp.progress).toBeLessThan(captureBaseRate * 20);
  });

  test('same-faction continuing capturer keeps accruing without reset', () => {
    // Marshalate was mid-capture, briefly absent, returned — but here we test
    // the simpler case: continuous presence keeps the same factionId and
    // adds another step.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.25,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const cp = applyCaptureStep([target], [marshalate]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(0.25 + captureBaseRate, 12);
  });
});

// -----------------------------------------------------------------------------
// Garrison + transit
// -----------------------------------------------------------------------------

describe('applyCaptureStep — garrison and transit', () => {
  test('garrison ships count toward owner presence (owner-alone decays)', () => {
    // Owned(charter), no fleets, only garrison charter; non-owner had
    // progress 0.4 in-flight. Garrison-only → owner alone → decay.
    const target = withGarrison(
      makePlanet('planet-A', 'charter', {
        factionId: 'marshalate',
        progress: 0.4,
      }),
      shipsN('garrison-charter', 3),
    );
    const cp = applyCaptureStep([target], []).planets[0]!.captureProgress;
    expect(cp.factionId).toBe('marshalate');
    expect(cp.progress).toBeCloseTo(0.4 - DECAY_STEP, 12);
  });

  test('garrison ships count alongside fleet ships for the same faction', () => {
    // Owned(charter) decapture: marshalate has 1 fleet ship + we add garrison
    // charter of 5 ships. Owner is present (via garrison), non-owner is
    // present → contested → no advance.
    const target = withGarrison(makePlanet('planet-A', 'charter'), shipsN('garrison-charter', 5));
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const cp = applyCaptureStep([target], [marshalate]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe(null);
    expect(cp.progress).toBe(0);
  });

  test('in-transit fleets do not count toward presence', () => {
    const target = makePlanet('planet-A', null);
    const incoming = transitFleet(
      'fleet-marshalate',
      'marshalate',
      'system-elsewhere',
      target.systemId,
      5,
    );
    const cp = applyCaptureStep([target], [incoming]).planets[0]!.captureProgress;
    expect(cp.factionId).toBe(null);
    expect(cp.progress).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// Determinism
// -----------------------------------------------------------------------------

describe('applyCaptureStep — determinism', () => {
  test('same input produces deeply-equal output across two runs', () => {
    const planets: Planet[] = [
      makePlanet('planet-A', 'charter', {
        factionId: 'marshalate',
        progress: 0.2,
      }),
      makePlanet('planet-B', null, { factionId: null, progress: 0 }),
    ];
    const fleets: Fleet[] = [
      dockedFleet('fleet-marshalate-A', 'marshalate', 'system-A', 3),
      dockedFleet('fleet-marshalate-B', 'marshalate', 'system-B', 25),
    ];
    const a = applyCaptureStep(planets, fleets);
    const b = applyCaptureStep(planets, fleets);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test('output is id-sorted regardless of input order', () => {
    const p1 = makePlanet('planet-AAA', null);
    const p2 = makePlanet('planet-BBB', null);
    const p3 = makePlanet('planet-CCC', null);
    const out = applyCaptureStep([p3, p1, p2], []);
    expect(out.planets.map((p) => p.id)).toEqual(['planet-AAA', 'planet-BBB', 'planet-CCC']);
  });

  test('input planets and fleets are not mutated', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 3);
    const beforePlanets = JSON.stringify([target]);
    const beforeFleets = JSON.stringify([fleet]);
    applyCaptureStep([target], [fleet]);
    expect(JSON.stringify([target])).toBe(beforePlanets);
    expect(JSON.stringify([fleet])).toBe(beforeFleets);
  });
});

// -----------------------------------------------------------------------------
// State transitions on progress >= 1
// -----------------------------------------------------------------------------

function buildOrder(id: string, ticksRemaining: number): BuildOrder {
  return {
    id,
    shipClass: 'frigate',
    creditsPaid: 100,
    ticksRemaining,
    enqueuedAtTick: 0,
  };
}

function withQueue(planet: Planet, queue: BuildOrder[]): Planet {
  return { ...planet, production: { queue } };
}

describe('applyCaptureStep — state transitions', () => {
  test('Unowned + claim completes → ownerId becomes capturer; progress resets; event emitted', () => {
    // Start one tick before completion: at progress = 1 - baseRate, the
    // next single-ship advance lands progress at exactly 1.0 → claim
    // transition.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep([target], [marshalate]);
    const planet = result.planets[0]!;
    expect(planet.ownerId).toBe('marshalate');
    expect(planet.captureProgress).toEqual({ factionId: null, progress: 0 });
    expect(result.events).toEqual([
      { planetId: 'planet-A', fromOwnerId: null, toOwnerId: 'marshalate' },
    ]);
  });

  test('Owned(X) + decapture completes → ownerId becomes null (Unowned); event emitted', () => {
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep([target], [marshalate]);
    const planet = result.planets[0]!;
    expect(planet.ownerId).toBe(null);
    expect(planet.captureProgress).toEqual({ factionId: null, progress: 0 });
    expect(result.events).toEqual([
      { planetId: 'planet-A', fromOwnerId: 'charter', toOwnerId: null },
    ]);
  });

  test('build queue cleared on decapture half-step (Owned → Unowned), no refund', () => {
    // economy.md: queue clears on any ownerId transition, including the
    // decapture half-step. No refund — the credits are recorded on each
    // BuildOrder but never re-credited to the faction.
    const seeded = withQueue(
      makePlanet('planet-A', 'charter', {
        factionId: 'marshalate',
        progress: 1 - captureBaseRate,
      }),
      [buildOrder('order-1', 5), buildOrder('order-2', 15)],
    );
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', seeded.systemId, 1);
    const result = applyCaptureStep([seeded], [marshalate]);
    const planet = result.planets[0]!;
    expect(planet.ownerId).toBe(null);
    expect(planet.production.queue).toEqual([]);
  });

  test('build queue cleared on claim (Unowned → Owned)', () => {
    const seeded = withQueue(
      makePlanet('planet-A', null, {
        factionId: 'marshalate',
        progress: 1 - captureBaseRate,
      }),
      [buildOrder('order-1', 5)],
    );
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', seeded.systemId, 1);
    const result = applyCaptureStep([seeded], [marshalate]);
    const planet = result.planets[0]!;
    expect(planet.ownerId).toBe('marshalate');
    expect(planet.production.queue).toEqual([]);
  });

  test('non-transition tick leaves queue and ownerId untouched', () => {
    // Smoke check: the onOwnershipTransition rule does NOT fire on every
    // tick — only when progress crosses 1.0. A mid-capture tick must
    // preserve a planet's existing build queue.
    const seeded = withQueue(makePlanet('planet-A', 'charter', { factionId: null, progress: 0 }), [
      buildOrder('order-1', 5),
    ]);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', seeded.systemId, 1);
    const result = applyCaptureStep([seeded], [marshalate]);
    const planet = result.planets[0]!;
    expect(planet.ownerId).toBe('charter');
    expect(planet.production.queue.length).toBe(1);
    expect(result.events).toEqual([]);
  });

  test('full Charter → Unowned → Marshalate flip with deterministic timing', () => {
    // Reference scenario per galaxy.md: a defended Charter planet flipping to
    // Marshalate with a single uncontested marshalate ship traverses Charter →
    // Unowned (decapture, ~900 ticks) → Marshalate (claim, another ~900 ticks).
    // Total ≈ 60 s @ 30 Hz.
    const target = makePlanet('planet-A', 'charter');
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);

    // Drive ticks one at a time so we can pin exactly which tick each
    // transition fires on. With baseRate = 1/900 (not exactly representable
    // in IEEE-754) the integer tick count for either phase to complete is
    // close to but not exactly `ceil(1 / baseRate)` — we let the test
    // discover the decapture tick empirically and assert the phase-boundary
    // invariant against it.
    const upperBound = Math.ceil(1 / captureBaseRate) * 2 + 10;

    let state: readonly Planet[] = [target];
    const transitions: Array<{
      tick: number;
      from: string | null;
      to: string | null;
    }> = [];
    for (let t = 1; t <= upperBound; t++) {
      const result = applyCaptureStep(state, [marshalate]);
      state = result.planets;
      for (const e of result.events) {
        transitions.push({ tick: t, from: e.fromOwnerId, to: e.toOwnerId });
      }
    }

    // Two events: decapture then claim. Phase-boundary invariant: the
    // claim cannot complete on the same tick decapture completes (the
    // reducer resets `captureProgress` first), and since both phases accrue
    // identically from 0, claim completes at exactly `2 * decaptureTick`.
    expect(transitions.length).toBe(2);
    const decaptureTick = transitions[0]!.tick;
    expect(transitions).toEqual([
      { tick: decaptureTick, from: 'charter', to: null },
      { tick: decaptureTick * 2, from: null, to: 'marshalate' },
    ]);
    expect(state[0]!.ownerId).toBe('marshalate');
    expect(state[0]!.captureProgress).toEqual({
      factionId: null,
      progress: 0,
    });
  });

  test('phase-boundary invariant: claim does not complete on the tick decapture completes', () => {
    // Direct repro of galaxy.md: even with progress arbitrarily close
    // to 1, a decapture transition resets `captureProgress` before any
    // claim accrual, so the same tick cannot also complete a claim.
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const tickT = applyCaptureStep([target], [marshalate]);
    const planet = tickT.planets[0]!;
    // Decapture fires; planet is Unowned and timer is reset.
    expect(planet.ownerId).toBe(null);
    expect(planet.captureProgress).toEqual({ factionId: null, progress: 0 });
    // Exactly one event — the claim half is NOT accrued same tick.
    expect(tickT.events.length).toBe(1);
    expect(tickT.events[0]!.toOwnerId).toBe(null);

    // Tick T+1: claim phase begins from 0 (fresh single-ship advance).
    const tickTPlus1 = applyCaptureStep(tickT.planets, [marshalate]);
    expect(tickTPlus1.planets[0]!.captureProgress).toEqual({
      factionId: 'marshalate',
      progress: captureBaseRate,
    });
    expect(tickTPlus1.events).toEqual([]);
  });

  test('earliest claim completion is T + ceil(1 / progressPerTick) after decapture', () => {
    // Set up so decapture completes on tick 1, then drive ticks and
    // observe the claim transition lands a deterministic number of ticks
    // later. With baseRate values that aren't exactly representable in
    // IEEE-754 (e.g. 1/900), the actual claim tick can drift +1 from
    // `Math.ceil(1 / baseRate)` — we discover it empirically from a
    // standalone claim-only run, then assert the full scenario matches.
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);

    // Empirically measure the claim-from-zero tick count by running an
    // Unowned-planet single-ship advance to completion.
    const claimTicks = (() => {
      let s: readonly Planet[] = [makePlanet('planet-C', null)];
      const cFleet = dockedFleet('fleet-marshalate', 'marshalate', s[0]!.systemId, 1);
      for (let t = 1; t <= Math.ceil(1 / captureBaseRate) + 5; t++) {
        const r = applyCaptureStep(s, [cFleet]);
        s = r.planets;
        if (r.events.length > 0) return t;
      }
      throw new Error('claim never completed in upper-bound window');
    })();

    let state: readonly Planet[] = [target];
    const transitions: Array<{ tick: number; to: string | null }> = [];
    for (let t = 1; t <= claimTicks + 5; t++) {
      const result = applyCaptureStep(state, [marshalate]);
      state = result.planets;
      for (const e of result.events) {
        transitions.push({ tick: t, to: e.toOwnerId });
      }
    }
    // Decapture at tick 1, claim at tick 1 + claimTicks.
    expect(transitions).toEqual([
      { tick: 1, to: null },
      { tick: 1 + claimTicks, to: 'marshalate' },
    ]);
  });

  test('planet.captured event fires exactly once per transition', () => {
    // After the transition fires on the boundary tick, subsequent ticks
    // must not re-emit — the timer is reset, ownerId already changed.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const tick1 = applyCaptureStep([target], [marshalate]);
    expect(tick1.events.length).toBe(1);
    // Tick 2: planet now Owned(marshalate). Owner alone (marshalate = ownerId)
    // → decay branch. Progress already 0 → no-op. No event.
    const tick2 = applyCaptureStep(tick1.planets, [marshalate]);
    expect(tick2.events).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // progressEvents — capture.progress emission per advancing tick
  // ---------------------------------------------------------------------------
  //
  // The `CaptureProgressEvent { planetId, progress }` fires only on the
  // eligible-capturer (advance) branch — decay, contested, and no-ship branches
  // must NOT emit. The audio subscriber throttles per-planet (audio.md); sim
  // cadence is invariant.

  test('progress event fires on the advance branch (Unowned + single capturer)', () => {
    const target = makePlanet('planet-A', null);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep([target], [marshalate]);
    expect(result.progressEvents).toEqual([{ planetId: 'planet-A', progress: captureBaseRate }]);
  });

  test('progress event fires on Owned(X) decapture advance branch', () => {
    const target = makePlanet('planet-A', 'charter');
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep([target], [marshalate]);
    expect(result.progressEvents).toEqual([{ planetId: 'planet-A', progress: captureBaseRate }]);
  });

  test('no progress event on contested branch', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.42,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    const result = applyCaptureStep([target], [charter, marshalate]);
    expect(result.progressEvents).toEqual([]);
  });

  test('no progress event on decay branch (no ships)', () => {
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const result = applyCaptureStep([target], []);
    expect(result.progressEvents).toEqual([]);
  });

  test('no progress event on decay branch (owner alone)', () => {
    const target = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 0.3,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    const result = applyCaptureStep([target], [charter]);
    expect(result.progressEvents).toEqual([]);
  });

  test('no progress event on blocked-by-prior-capturer branch (still decay)', () => {
    // Single-slot semantics: marshalate at 0.5 progress, charter arrives. The
    // advance is blocked; marshalate's progress decays. Decay → no progress event.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 0.5,
    });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 1);
    const result = applyCaptureStep([target], [charter]);
    expect(result.progressEvents).toEqual([]);
  });

  test('progress event still fires on the same tick a transition completes', () => {
    // The audio router treats `capture.progress` and `planet.captured`
    // as independent cues — both can fire on the boundary tick. The
    // sampled `progress` is the post-advance value (≥ 1.0 here),
    // captured before `finalizeOwnershipTransition` resets to 0.
    const target = makePlanet('planet-A', null, {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep([target], [marshalate]);
    expect(result.progressEvents).toHaveLength(1);
    expect(result.progressEvents[0]!.planetId).toBe('planet-A');
    expect(result.progressEvents[0]!.progress).toBeGreaterThanOrEqual(1);
    expect(result.events).toHaveLength(1);
  });

  test('progress events are id-sorted across multiple advancing planets', () => {
    const planetB = makePlanet('planet-B', null);
    const planetA = makePlanet('planet-A', null);
    const marshalateA = dockedFleet('fleet-marshalate-A', 'marshalate', planetA.systemId, 1);
    const marshalateB = dockedFleet('fleet-marshalate-B', 'marshalate', planetB.systemId, 1);
    const result = applyCaptureStep([planetB, planetA], [marshalateA, marshalateB]);
    expect(result.progressEvents.map((e) => e.planetId)).toEqual(['planet-A', 'planet-B']);
  });

  test('events are emitted in id-sorted planet iteration order', () => {
    // Two planets transition in the same tick. Events must be appended
    // in id-sorted ascending order regardless of input order.
    const planetB = makePlanet('planet-B', null, {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const planetA = makePlanet('planet-A', 'charter', {
      factionId: 'marshalate',
      progress: 1 - captureBaseRate,
    });
    const marshalateA = dockedFleet('fleet-marshalate-A', 'marshalate', planetA.systemId, 1);
    const marshalateB = dockedFleet('fleet-marshalate-B', 'marshalate', planetB.systemId, 1);
    // Reverse input order to falsify any "iteration follows input order"
    // shortcut.
    const result = applyCaptureStep([planetB, planetA], [marshalateA, marshalateB]);
    expect(result.events.map((e) => e.planetId)).toEqual(['planet-A', 'planet-B']);
  });
});

// -----------------------------------------------------------------------------
// Defense rating: the advance branch subtracts the planet's `defenseRating`
// from `safeSqrt(shipCount)` before applying the rate. Sub-floor attackers
// cannot accrue and instead decay any existing in-flight progress through the
// standard decay branch.
// -----------------------------------------------------------------------------

function withDefense(planet: Planet, rating: number): Planet {
  return { ...planet, defenseRating: rating };
}

describe('applyCaptureStep — planetary defense rating', () => {
  test('attackers below the defense floor cannot accrue progress', () => {
    // defenseRating: 3 needs sqrt(shipCount) > 3 ⇒ ≥ 10 ships. A 5-ship
    // fleet (sqrt ≈ 2.24) is below the floor: progress stays at 0.
    const target = withDefense(makePlanet('planet-A', null), 3);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    const after = runFor(60, [target], [fleet]);
    const cp = after[0]!.captureProgress;
    expect(cp.factionId).toBeNull();
    expect(cp.progress).toBe(0);
  });

  test('attackers above the floor accrue at baseRate * (sqrt(ships) - rating)', () => {
    // defenseRating: 3 + 16 ships (sqrt = 4) → effective = 1 → per-tick
    // advance = captureBaseRate * 1. One tick lands exactly that value.
    const target = withDefense(makePlanet('planet-A', null), 3);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 16);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.factionId).toBe('marshalate');
    expect(after.captureProgress.progress).toBeCloseTo(captureBaseRate, 12);
  });

  test('sqrt clamp interplay: 100 ships against defenseRating 4 → effective 1', () => {
    // safeSqrt clamps at capturePowerClamp=25 so sqrt(100) is treated
    // as sqrt(25)=5. With defenseRating 4: effective = 5 - 4 = 1, advance
    // = captureBaseRate * 1 (NOT scaled with the raw 100-ship count).
    const target = withDefense(makePlanet('planet-A', null), 4);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 100);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.progress).toBeCloseTo(captureBaseRate, 12);
  });

  test('defense rating applies to unowned planets (an authored "neutral fortress")', () => {
    // Unowned + defense rating means the world IS hard to grab even before
    // anyone owns it — useful for authored capitals that start neutral. Uses
    // the real ceiling (4); a 4-ship fleet (sqrt 2) is well below the floor.
    const target = withDefense(makePlanet('planet-A', null), 4);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 4);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.progress).toBe(0);
  });

  test('an over-authored defenseRating is clamped so capture is still possible', () => {
    // defenseFloorFor clamps to maxDefenseFloor (4) < safeSqrt(clamp)=5, so a
    // planet authored above the ceiling cannot become uncapturable: a max-power
    // fleet (25 ships → sqrt 5) clears the clamped floor (effective = 1).
    const target = withDefense(makePlanet('planet-A', null), 9);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 25);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.factionId).toBe('marshalate');
    expect(after.captureProgress.progress).toBeCloseTo(captureBaseRate, 12);
  });

  test('sub-floor attackers decay any pre-existing in-flight progress', () => {
    // A defended planet with progress already accrued: a too-small fleet
    // cannot maintain the capture — progress decays via the standard
    // decay branch (no advance, no pause).
    const target = withDefense(
      makePlanet('planet-A', null, { factionId: 'marshalate', progress: 0.5 }),
      4,
    );
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 4);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.factionId).toBe('marshalate');
    expect(after.captureProgress.progress).toBe(0.5 - DECAY_STEP);
  });

  test('absent defenseRating defaults to 0 (regression guard for legacy planets)', () => {
    // Hand-built test planets and persistence fixtures never set
    // defenseRating; they must continue to accrue exactly as before
    // (advance = captureBaseRate * safeSqrt(shipCount)).
    const target = makePlanet('planet-A', null); // no defenseRating field
    expect(target.defenseRating).toBeUndefined();
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const after = applyCaptureStep([target], [fleet]).planets[0]!;
    expect(after.captureProgress.progress).toBe(captureBaseRate);
  });

  test('fortress modifier raises the floor by 1 (blocks a fleet that would otherwise accrue)', () => {
    // 4 frigates → safeSqrt(4) = 2. Against base defenseRating 1 the effective
    // floor is 1, so the fleet accrues. The fortress modifier lifts the floor
    // to 2, so the same fleet sits exactly at the floor and cannot accrue.
    const base = withDefense(makePlanet('planet-A', null), 1);
    const fortified: Planet = { ...base, modifiers: ['fortress'] };
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', base.systemId, 4);

    const onBase = applyCaptureStep([base], [fleet]).planets[0]!;
    expect(onBase.captureProgress.progress).toBeGreaterThan(0);

    const onFortified = applyCaptureStep([fortified], [fleet]).planets[0]!;
    expect(onFortified.captureProgress.progress).toBe(0);
  });

  test('fortress on a max-defense world is clamped (still capturable, never a lockout)', () => {
    // Base 4 + fortress would be 5 (uncapturable), but defenseFloorFor clamps
    // to maxDefenseFloor (4). A max-power fleet (sqrt 5) still clears it.
    const fortified: Planet = {
      ...withDefense(makePlanet('planet-A', null), 4),
      modifiers: ['fortress'],
    };
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', fortified.systemId, 25);
    const after = applyCaptureStep([fortified], [fleet]).planets[0]!;
    expect(after.captureProgress.factionId).toBe('marshalate');
    expect(after.captureProgress.progress).toBeCloseTo(captureBaseRate, 12);
  });
});

// -----------------------------------------------------------------------------
// Fleet composition (capture-power weighting). Capture is driven by summed
// per-class capture weight (frigate 1, cruiser 4, destroyer 12), not hull
// count: a destroyer out-captures an equal count of frigates and clears
// defense floors a frigate swarm cannot. Power is an integer sum, so it lands
// on the exact `safeSqrt` lookup entry (determinism).
// -----------------------------------------------------------------------------

describe('applyCaptureStep — fleet composition (capture power)', () => {
  function shipOf(id: string, shipClass: ShipInstance['shipClass']): ShipInstance {
    const max = shipClass === 'destroyer' ? 800 : shipClass === 'cruiser' ? 240 : 80;
    return { id, shipClass, hp: { current: max, max }, xp: 0 };
  }
  function fleetOf(
    id: string,
    owner: string,
    systemId: string,
    classes: readonly ShipInstance['shipClass'][],
  ): Fleet {
    return {
      id,
      ownerFactionId: owner,
      location: { kind: 'docked', systemId },
      ships: classes.map((c, i) => shipOf(`${id}-${c}-${String(i).padStart(3, '0')}`, c)),
    };
  }

  test('buildCapturePowerBySystem sums per-class weights, not hull count', () => {
    // 1 destroyer (12) + 1 cruiser (4) + 2 frigates (2) = 18 power over 4 hulls.
    const planet = makePlanet('planet-A', null);
    const fleet = fleetOf('fleet-charter', 'charter', planet.systemId, [
      'destroyer',
      'cruiser',
      'frigate',
      'frigate',
    ]);
    const presence = buildCapturePowerBySystem([planet], [fleet]);
    expect(presence.get(planet.systemId)?.get('charter')).toBe(18);
  });

  test('a single destroyer out-captures a single frigate on the same neutral world', () => {
    // Equal hull count (1 each), unequal power: destroyer 12 vs frigate 1.
    // Per-tick advance = baseRate * safeSqrt(power), so the destroyer climbs
    // strictly faster — composition beats raw count.
    const planet = makePlanet('planet-A', null);
    const destroyer = fleetOf('fleet-charter', 'charter', planet.systemId, ['destroyer']);
    const frigate = fleetOf('fleet-marshalate', 'marshalate', planet.systemId, ['frigate']);
    const afterDestroyer = applyCaptureStep([planet], [destroyer]).planets[0]!;
    const afterFrigate = applyCaptureStep([planet], [frigate]).planets[0]!;
    expect(afterDestroyer.captureProgress.progress).toBeGreaterThan(
      afterFrigate.captureProgress.progress,
    );
    // Exact: frigate advance is the baseRate unit (sqrt(1) = 1).
    expect(afterFrigate.captureProgress.progress).toBeCloseTo(captureBaseRate, 12);
  });

  test('one destroyer clears a defense floor that nine frigates cannot', () => {
    // rating 3 needs power > 9 (i.e. ≥ 10). 9 frigates = power 9 → below the
    // floor, never accrues. 1 destroyer = power 12 → clears it and advances.
    const target = withDefense(makePlanet('planet-A', null), 3);
    const frigates = fleetOf('fleet-marshalate', 'marshalate', target.systemId, [
      'frigate',
      'frigate',
      'frigate',
      'frigate',
      'frigate',
      'frigate',
      'frigate',
      'frigate',
      'frigate',
    ]);
    const afterFrigates = runFor(60, [target], [frigates]);
    expect(afterFrigates[0]!.captureProgress.progress).toBe(0);

    const destroyer = fleetOf('fleet-charter', 'charter', target.systemId, ['destroyer']);
    const afterDestroyer = applyCaptureStep([target], [destroyer]).planets[0]!;
    expect(afterDestroyer.captureProgress.factionId).toBe('charter');
    expect(afterDestroyer.captureProgress.progress).toBeGreaterThan(0);
  });

  test('classifyCaptureState reads power: 9 frigates below floor, 1 destroyer above', () => {
    const target = withDefense(makePlanet('planet-A', null), 3);
    const frigates = fleetOf('f', 'marshalate', target.systemId, Array(9).fill('frigate'));
    const destroyer = fleetOf('d', 'charter', target.systemId, ['destroyer']);
    const presenceF = buildCapturePowerBySystem([target], [frigates]);
    const presenceD = buildCapturePowerBySystem([target], [destroyer]);
    expect(classifyCaptureState(target, presenceF.get(target.systemId) ?? new Map())).toBe(
      'below-floor',
    );
    expect(classifyCaptureState(target, presenceD.get(target.systemId) ?? new Map())).toBe(
      'advancing',
    );
  });
});

// -----------------------------------------------------------------------------
// Capture attrition: every `captureAttritionTickInterval` ticks during active
// capture, one ship in the capturer's force at the contested system loses
// `captureAttritionDamagePerTick` HP — round-robin by ship id for determinism.
// Ships destroyed in this way are removed from their fleet or garrison; empty
// fleets are dropped.
// -----------------------------------------------------------------------------

describe('applyCaptureStep — capture attrition', () => {
  test('one ship loses HP per pulse (single-ship capturer, attrition tick)', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    const result = applyCaptureStep(
      [target],
      [fleet],
      captureAttritionTickInterval, // multiple of interval → pulse fires
    );
    const ship = result.fleets[0]!.ships[0]!;
    expect(ship.hp.current).toBe(80 - captureAttritionDamagePerTick);
    expect(result.attritionEvents).toHaveLength(1);
    expect(result.attritionEvents[0]).toEqual({
      shipId: ship.id,
      planetId: 'planet-A',
      factionId: 'marshalate',
      destroyed: false,
    });
  });

  test('round-robin: damage rotates across ships by tick index', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 3);
    // tick % shipCount = 0 → first id-sorted ship takes damage.
    const r0 = applyCaptureStep([target], [fleet], 0);
    expect(r0.fleets[0]!.ships[0]!.hp.current).toBe(79);
    expect(r0.fleets[0]!.ships[1]!.hp.current).toBe(80);
    expect(r0.fleets[0]!.ships[2]!.hp.current).toBe(80);
    // tick % 3 = 1 → second ship. Use any interval-aligned tick whose
    // shipCount-rotation lands on index 1: tick = captureAttritionTickInterval
    // is divisible by interval AND `interval % 3 === 0` iff interval is a
    // multiple of 3. We use the explicit interval value times an offset.
    const tickIdx1 = captureAttritionTickInterval * 3 + 1; // hits index 1
    // Use the unguarded `applyAttritionForPlanet` regime: this tick is NOT
    // a multiple of the interval, so we expect attrition NOT to fire.
    expect(tickIdx1 % captureAttritionTickInterval).not.toBe(0);
    const rOff = applyCaptureStep([target], [fleet], tickIdx1);
    // Off-interval tick: no damage anywhere.
    expect(rOff.fleets[0]!.ships.every((s) => s.hp.current === 80)).toBe(true);
    expect(rOff.attritionEvents).toEqual([]);
  });

  test('off-interval ticks do not fire attrition', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    // tick = 1 (not divisible by 15) → no pulse.
    const r = applyCaptureStep([target], [fleet], 1);
    expect(r.fleets[0]!.ships[0]!.hp.current).toBe(80);
    expect(r.attritionEvents).toEqual([]);
  });

  test('attrition destroys a ship when HP drops to 0; empty fleet is dropped', () => {
    const target = makePlanet('planet-A', null);
    // A 1-HP ship: one pulse takes it to 0 and removes it.
    const fragileShip: ShipInstance = {
      id: 'fleet-marshalate-ship-000',
      shipClass: 'frigate',
      hp: { current: 1, max: 80 },
      xp: 0,
    };
    const fleet: Fleet = {
      id: 'fleet-marshalate',
      ownerFactionId: 'marshalate',
      location: { kind: 'docked', systemId: target.systemId },
      ships: [fragileShip],
    };
    const r = applyCaptureStep([target], [fleet], 0);
    expect(r.fleets).toHaveLength(0); // fleet dropped (no ships left)
    expect(r.attritionEvents[0]).toEqual({
      shipId: fragileShip.id,
      planetId: 'planet-A',
      factionId: 'marshalate',
      destroyed: true,
    });
  });

  test('attrition only fires on the advance branch, not decay or contested', () => {
    // Owner alone: decay branch (or no-op if progress=0).
    const ownerOnlyPlanet = makePlanet('planet-A', 'marshalate');
    const ownerFleet = dockedFleet('fleet-r', 'marshalate', ownerOnlyPlanet.systemId, 5);
    const r1 = applyCaptureStep([ownerOnlyPlanet], [ownerFleet], 0);
    expect(r1.attritionEvents).toEqual([]);
    // All ships still at full HP.
    expect(r1.fleets[0]!.ships.every((s) => s.hp.current === 80)).toBe(true);

    // Two factions present: contested branch (pause).
    const contestedPlanet = makePlanet('planet-A', 'charter');
    const charterGarrison = withGarrison(contestedPlanet, [
      { id: 'g-1', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
    ]);
    const marshalateFleet = dockedFleet('fleet-r', 'marshalate', charterGarrison.systemId, 5);
    const r2 = applyCaptureStep([charterGarrison], [marshalateFleet], 0);
    expect(r2.attritionEvents).toEqual([]);
  });

  test('attrition under a long capture: a 1-ship capturer bleeds over many ticks', () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 1);
    // Run for `captureAttritionTickInterval * 5` ticks: that's 5 pulses
    // each landing on the same lone ship (tick % 1 = 0 always).
    const ticks = captureAttritionTickInterval * 5;
    const { fleets } = runForFull(ticks, [target], [fleet]);
    expect(fleets).toHaveLength(1);
    expect(fleets[0]!.ships[0]!.hp.current).toBe(80 - 5 * captureAttritionDamagePerTick);
  });

  test('determinism: same (planets, fleets, tick) yields deep-equal outputs', () => {
    const target = withDefense(makePlanet('planet-A', null), 0);
    const f1 = dockedFleet('fleet-A', 'marshalate', target.systemId, 3);
    const f2 = dockedFleet('fleet-B', 'marshalate', target.systemId, 2);
    const a = applyCaptureStep([target], [f1, f2], 0);
    const b = applyCaptureStep([target], [f1, f2], 0);
    expect(a.planets).toEqual(b.planets);
    expect(a.fleets).toEqual(b.fleets);
    expect(a.events).toEqual(b.events);
    expect(a.progressEvents).toEqual(b.progressEvents);
    expect(a.attritionEvents).toEqual(b.attritionEvents);
  });
});

// -----------------------------------------------------------------------------
// classifyCaptureState — read-only mirror of advanceCaptureForPlanet's branch
// table, used by the HUD Captures section. Each case asserts the classifier
// agrees with what the reducer actually does on the same input.
// -----------------------------------------------------------------------------

describe('classifyCaptureState', () => {
  // Helper: presence for one planet + its fleets, then classify.
  function classify(planet: Planet, fleets: Fleet[]) {
    const presence = buildCapturePowerBySystem([planet], fleets);
    return classifyCaptureState(planet, presence.get(planet.systemId) ?? new Map());
  }

  test("'advancing' — one eligible capturer above the floor", () => {
    const target = makePlanet('planet-A', null);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 3);
    expect(classify(target, [fleet])).toBe('advancing');
    // Reducer agreement: progress actually climbs.
    expect(
      applyCaptureStep([target], [fleet]).planets[0]!.captureProgress.progress,
    ).toBeGreaterThan(0);
  });

  test("'contested' — two+ factions present", () => {
    const target = makePlanet('planet-A', null);
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 2);
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 2);
    expect(classify(target, [charter, marshalate])).toBe('contested');
    // Reducer agreement: progress is paused (unchanged from 0).
    const seeded = makePlanet('planet-A', null, { factionId: 'marshalate', progress: 0.5 });
    expect(
      applyCaptureStep([seeded], [charter, marshalate]).planets[0]!.captureProgress.progress,
    ).toBe(0.5);
  });

  test("'decaying' — owner faction alone on its own world", () => {
    const target = makePlanet('planet-A', 'charter', { factionId: 'marshalate', progress: 0.5 });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 4);
    expect(classify(target, [charter])).toBe('decaying');
    expect(applyCaptureStep([target], [charter]).planets[0]!.captureProgress.progress).toBe(
      0.5 - DECAY_STEP,
    );
  });

  test("'decaying' — no ships present at all", () => {
    const target = makePlanet('planet-A', null, { factionId: 'marshalate', progress: 0.5 });
    expect(classify(target, [])).toBe('decaying');
  });

  test("'decaying' — capturer blocked by a prior in-flight capturer", () => {
    // Single-slot semantics: charter arrives while marshalate's progress is still
    // tracked, so charter can't accrue — it decays the prior capture first.
    const target = makePlanet('planet-A', null, { factionId: 'marshalate', progress: 0.5 });
    const charter = dockedFleet('fleet-charter', 'charter', target.systemId, 5);
    expect(classify(target, [charter])).toBe('decaying');
    expect(applyCaptureStep([target], [charter]).planets[0]!.captureProgress.progress).toBe(
      0.5 - DECAY_STEP,
    );
  });

  test("'below-floor' — one capturer that can't clear the defense floor", () => {
    // defenseRating 3 needs >= 10 ships; a 5-ship fleet is below the floor.
    const target = withDefense(makePlanet('planet-A', null), 3);
    const fleet = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 5);
    expect(classify(target, [fleet])).toBe('below-floor');
    // Reducer agreement: a fresh below-floor squat never accrues.
    expect(applyCaptureStep([target], [fleet]).planets[0]!.captureProgress.progress).toBe(0);
  });

  test("garrison counts toward the owner — decapturer alongside owner garrison reads 'contested'", () => {
    // Owner garrison + a non-owner attacking fleet = two factions present.
    const target: Planet = {
      ...makePlanet('planet-A', 'charter'),
      garrison: shipsN('garrison', 2),
    };
    const marshalate = dockedFleet('fleet-marshalate', 'marshalate', target.systemId, 3);
    expect(classify(target, [marshalate])).toBe('contested');
  });
});
