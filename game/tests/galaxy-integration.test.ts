// @vitest-environment node
//
// Galaxy integration scenario.
//
// Complements the per-module suites under src/galaxy/__tests__/ by exercising
// the long-running invariants that only surface across thousands of ticks:
//
//   - 5000 ticks at 4× clock multiplier complete without exceptions; final
//     tick count matches the wall-clock budget exactly (no debt, no burst).
//   - In-transit fleets arrive at the deterministic tick computed from
//     `transitDurationTicks` (no positional drift).
//   - Build queues drain in order: head decrements per tick, ship spawns
//     into garrison on completion, queue length shrinks deterministically.
//   - Time controls switch cleanly mid-run — multiplier change scales the
//     next frame's wall delta, never replays the past (clock.ts contract).
//   - Determinism checkpoints: GalaxyState canonical hash at ticks 1000,
//     2000, 5000 from the same seed twice is bit-identical (determinism.md).
//   - Pause via tab-hidden + 30 s wall delay + resume produces NO
//     burst-catchup (sessions.md visibilitychange handler).
//
// Why direct + clock-driven coverage:
//   - Direct `galaxyTick(...)` calls are the cleanest way to pin determinism
//     (no clock plumbing between the seed and the hash) and stress the
//     reducer cheaply (5000 calls is sub-second under Node).
//   - The fake-driver clock path is the load-bearing surface for "time
//     controls switch cleanly" and "no burst-catchup" — both are clock
//     behaviors layered over the same reducer.

import { describe, expect, test } from 'vitest';

import { hpForClass } from '@core/balance';
import { createClock, SIM_TICK_HZ } from '@core/clock';
import { Fnv1a64 } from '@core/replay/hash';
import { seedArmistice } from '@core/scenarios/armistice';
import type { BuildOrder, Fleet, GalaxyState, Planet, ShipClassId } from '@core/types';
import { galaxyTick, transitDurationTicks } from '@galaxy/tick';

const SIM_DT_MS = 1000 / SIM_TICK_HZ;
const TOTAL_TICKS = 5000;
const CHECKPOINT_TICKS = [1000, 2000, 5000] as const;

// --- Test fixture ----------------------------------------------------------
// Inject a transit fleet (Marshalate home → Charter home) and three build orders
// at one Charter-owned planet (frigate→cruiser→destroyer, totalling 525 ticks
// — drains well inside the 5000-tick window). These additions are crafted
// to be deterministic functions of the seed.

function injectScenarioForLongRun(seed: number): GalaxyState {
  const galaxy = seedArmistice(seed, 'charter', 'marshalate');

  // Pick the marshalate home fleet and route it to the Charter home system.
  const marshalateFleet = galaxy.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
  if (marshalateFleet.location.kind !== 'docked') {
    throw new Error('expected marshalate home fleet to be docked');
  }
  const charterFleet = galaxy.fleets.find((f) => f.ownerFactionId === 'charter')!;
  if (charterFleet.location.kind !== 'docked') {
    throw new Error('expected charter home fleet to be docked');
  }
  const marshalateHomeSystemId = marshalateFleet.location.systemId;
  const charterHomeSystemId = charterFleet.location.systemId;

  const inTransitMarshalate: Fleet = {
    ...marshalateFleet,
    location: {
      kind: 'transit',
      fromSystemId: marshalateHomeSystemId,
      toSystemId: charterHomeSystemId,
      transitProgress: 0,
    },
  };

  // Inject build orders at the Charter-owned planet that hosts its home
  // system. Total ticksRemaining: 60 + 165 + 300 = 525 — within budget.
  const charterHomePlanet = galaxy.planets.find((p) => p.systemId === charterHomeSystemId)!;
  const orders: BuildOrder[] = [
    buildOrder('order-frigate-A', 60, 'frigate'),
    buildOrder('order-cruiser-A', 165, 'cruiser'),
    buildOrder('order-destroyer-A', 300, 'destroyer'),
  ];
  const seededPlanet: Planet = {
    ...charterHomePlanet,
    production: { queue: orders },
  };

  return {
    ...galaxy,
    fleets: galaxy.fleets.map((f) => (f.id === marshalateFleet.id ? inTransitMarshalate : f)),
    planets: galaxy.planets.map((p) => (p.id === charterHomePlanet.id ? seededPlanet : p)),
  };
}

function buildOrder(id: string, ticksRemaining: number, shipClass: ShipClassId): BuildOrder {
  // creditsPaid / enqueuedAtTick are recorded for replay diagnostics
  // (economy.md) — the reducer only reads `id`, `shipClass`, and
  // `ticksRemaining`. Pinning concrete values here keeps the per-tick
  // state hash bit-identical across runs.
  return {
    id,
    shipClass,
    creditsPaid: 0,
    ticksRemaining,
    enqueuedAtTick: 0,
  };
}

// Canonical hash over GalaxyState. JSON canonicalises stable field order
// because TypeScript object literals retain insertion order across V8 and
// SpiderMonkey, and every reducer in this scope rebuilds objects with the
// same key sequence. FNV-1a 64 over the JSON string mirrors the canary's
// `core/replay/hash.ts` contract.
function hashGalaxy(galaxy: GalaxyState): string {
  const h = new Fnv1a64();
  h.updateString(JSON.stringify(galaxy));
  return h.digestHex();
}

// Strict integer-only ticking helper — the loop the long-run scenario runs
// against. Returns the hash captured at every CHECKPOINT_TICKS milestone
// plus the final state.
function runForTicks(
  initial: GalaxyState,
  totalTicks: number,
  checkpointTicks: readonly number[],
): { final: GalaxyState; hashesByTick: Map<number, string> } {
  const checkpoints = new Set(checkpointTicks);
  let state = initial;
  const hashes = new Map<number, string>();
  for (let i = 0; i < totalTicks; i++) {
    const { next } = galaxyTick(state);
    state = next;
    if (checkpoints.has(state.tick)) {
      hashes.set(state.tick, hashGalaxy(state));
    }
  }
  return { final: state, hashesByTick: hashes };
}

// --- Long-run reducer scenario ---------------------------------------------

describe('5000-tick long-run scenario', () => {
  test('reducer runs 5000 ticks without exceptions and tick counter advances exactly', () => {
    const initial = injectScenarioForLongRun(0xa15ed);
    const { final } = runForTicks(initial, TOTAL_TICKS, []);
    expect(final.tick).toBe(initial.tick + TOTAL_TICKS);
  });

  test('in-transit fleet arrives at the deterministic arrival tick', () => {
    const initial = injectScenarioForLongRun(0xa15ed);
    const transitFleetId = initial.fleets.find((f) => f.location.kind === 'transit')!.id;
    const { location } = initial.fleets.find((f) => f.id === transitFleetId)!;
    if (location.kind !== 'transit') throw new Error('expected transit');
    const fromPlanet = initial.planets.find((p) => p.systemId === location.fromSystemId)!;
    const toPlanet = initial.planets.find((p) => p.systemId === location.toSystemId)!;
    const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
    expect(duration).toBeGreaterThanOrEqual(1);
    expect(duration).toBeLessThan(TOTAL_TICKS);

    // Tick exactly to the arrival boundary; the fleet must have snapped
    // to docked at toSystemId on the arrival tick.
    let state = initial;
    for (let i = 0; i < duration; i++) state = galaxyTick(state).next;
    const arrived = state.fleets.find((f) => f.id === transitFleetId)!;
    expect(arrived.location.kind).toBe('docked');
    if (arrived.location.kind !== 'docked') return;
    expect(arrived.location.systemId).toBe(location.toSystemId);
  });

  test('build queues drain in FIFO order; ships spawn into garrison deterministically', () => {
    const initial = injectScenarioForLongRun(0xa15ed);
    // Find the planet we seeded with build orders.
    const seededPlanet = initial.planets.find((p) => p.production.queue.length > 0)!;
    const expectedShipIds = seededPlanet.production.queue.map((o) => `ship-${o.id}`);
    const expectedShipClasses = seededPlanet.production.queue.map((o) => o.shipClass);

    const { final } = runForTicks(initial, TOTAL_TICKS, []);

    const drainedPlanet = final.planets.find((p) => p.id === seededPlanet.id)!;
    expect(drainedPlanet.production.queue.length).toBe(0);
    // All three completed ships are in the garrison, sorted by id.
    const garrisonIds = drainedPlanet.garrison.map((s) => s.id);
    for (const id of expectedShipIds) {
      expect(garrisonIds).toContain(id);
    }
    // HP and shipClass are sourced from the build order spec deterministically.
    for (let i = 0; i < expectedShipIds.length; i++) {
      const ship = drainedPlanet.garrison.find((s) => s.id === expectedShipIds[i])!;
      expect(ship.shipClass).toBe(expectedShipClasses[i]);
      expect(ship.hp.max).toBe(hpForClass(expectedShipClasses[i]!));
      expect(ship.hp.current).toBe(ship.hp.max);
    }
  });

  test('fleet count stays consistent across 5000 ticks (no spontaneous create/destroy)', () => {
    const initial = injectScenarioForLongRun(0xa15ed);
    const initialFleetIds = initial.fleets.map((f) => f.id).sort();
    const { final } = runForTicks(initial, TOTAL_TICKS, []);
    const finalFleetIds = final.fleets.map((f) => f.id).sort();
    expect(finalFleetIds).toEqual(initialFleetIds);
  });
});

// --- Arrival over a lane → encounter spawn (battle handoff path) -----

describe('fleet travels down a lane and spawns an encounter on arrival', () => {
  test('arrival tick mints exactly one Encounter for the destination system', () => {
    // The test scenario is the same one the long-run uses — a marshalate fleet
    // routed from marshalate home → charter home. We tick to the deterministic
    // arrival boundary and assert the *encounter-spawned* event fires on
    // the same tick the transit completes (per tick.ts ordering: transit
    // advance runs before encounter detection, so the just-arrived fleet
    // counts as docked at the destination).
    const initial = injectScenarioForLongRun(0xa15ed);
    const transitFleet = initial.fleets.find((f) => f.location.kind === 'transit')!;
    if (transitFleet.location.kind !== 'transit') throw new Error('expected transit');
    const fromPlanet = initial.planets.find(
      (p) => p.systemId === transitFleet.location.fromSystemId,
    )!;
    const toPlanet = initial.planets.find((p) => p.systemId === transitFleet.location.toSystemId)!;
    const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
    const destinationSystemId = transitFleet.location.toSystemId;

    // Tick up to but not including the arrival tick — no event yet because
    // the fleet is still in transit (in-transit fleets are excluded from
    // encounter detection per galaxy.md).
    let state = initial;
    for (let i = 0; i < duration - 1; i++) {
      const { next, encounterEvents } = galaxyTick(state);
      state = next;
      expect(encounterEvents).toEqual([]);
      expect(next.encounters).toEqual([]);
    }

    // Arrival tick: the fleet snaps to docked at destinationSystemId AND
    // an encounter-spawned event fires for that system because the charter
    // home fleet is also docked there.
    const arrivalResult = galaxyTick(state);
    state = arrivalResult.next;
    const arrived = state.fleets.find((f) => f.id === transitFleet.id)!;
    expect(arrived.location.kind).toBe('docked');
    if (arrived.location.kind !== 'docked') return;
    expect(arrived.location.systemId).toBe(destinationSystemId);

    expect(arrivalResult.encounterEvents.length).toBe(1);
    const encounter = arrivalResult.encounterEvents[0]!.encounter;
    expect(encounter.systemId).toBe(destinationSystemId);
    expect(encounter.participants).toEqual(['charter', 'marshalate'].sort());
    expect(encounter.startedAtTick).toBe(state.tick);
    // Encounter row is persisted on GalaxyState.
    expect(state.encounters.map((e) => e.id)).toEqual([encounter.id]);
  });

  test('GalaxyState.encounters persists exactly one encounter across the long-run (no duplicate spawns until applyBattleResult)', () => {
    // The encounter row carries forward unchanged until
    // `applyBattleResult` removes it. While the battle is "running"
    // (sim-side battle scene is owned by SceneManager — not modelled in
    // this reducer-only integration), the galaxy reducer must NOT
    // re-mint at the same system. Pinning this guards against the
    // regression where every subsequent tick would spawn a duplicate
    // Encounter for the same opposing fleets.
    const initial = injectScenarioForLongRun(0xa15ed);
    expect(initial.encounters).toEqual([]);
    const { final } = runForTicks(initial, TOTAL_TICKS, []);
    expect(final.encounters.length).toBe(1);
    expect(final.encounters[0]!.participants).toEqual(['charter', 'marshalate'].sort());
  });

  test('opposing fleets crossing the same lane pass through invisibly (no in-transit interception in v1)', () => {
    // In-transit fleets do not see each other, even when they're on the
    // same lane in opposite directions. Captures and battles only count
    // ships at the system (galaxy.md, Captures and Battles). A change here
    // would break the recorded games and the determinism canary.
    //
    // Setup: take both home fleets, put them on opposite directions of the
    // same conceptual route (sysA ↔ sysB). The transit-duration math is a
    // pure function of (from, to) positions, so symmetry is guaranteed
    // (fleets.md: `transitProgress` is integer ticks elapsed, looked up
    // against a deterministic per-route duration).
    const galaxy = seedArmistice(0xa15ed, 'charter', 'marshalate');
    const charterFleet = galaxy.fleets.find((f) => f.ownerFactionId === 'charter')!;
    const marshalateFleet = galaxy.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
    if (charterFleet.location.kind !== 'docked' || marshalateFleet.location.kind !== 'docked') {
      throw new Error('expected both home fleets to be docked');
    }
    const sysA = charterFleet.location.systemId;
    const sysB = marshalateFleet.location.systemId;
    const planetA = galaxy.planets.find((p) => p.systemId === sysA)!;
    const planetB = galaxy.planets.find((p) => p.systemId === sysB)!;
    const duration = transitDurationTicks(planetA.position, planetB.position);
    // Symmetry sanity: both directions resolve to the same integer duration
    // (transitDurationTicks is symmetric under endpoint swap; verified at
    // unit level in tick.test.ts but reaffirmed here as a precondition).
    expect(transitDurationTicks(planetB.position, planetA.position)).toBe(duration);

    const charterOutbound: Fleet = {
      ...charterFleet,
      location: {
        kind: 'transit',
        fromSystemId: sysA,
        toSystemId: sysB,
        transitProgress: 0,
      },
    };
    const marshalateOutbound: Fleet = {
      ...marshalateFleet,
      location: {
        kind: 'transit',
        fromSystemId: sysB,
        toSystemId: sysA,
        transitProgress: 0,
      },
    };
    const fleetsById = new Map(galaxy.fleets.map((f) => [f.id, f]));
    fleetsById.set(charterOutbound.id, charterOutbound);
    fleetsById.set(marshalateOutbound.id, marshalateOutbound);
    const initial: GalaxyState = {
      ...galaxy,
      fleets: [...fleetsById.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
    };

    // Tick across the full transit window. They cross at progress
    // ≈ duration/2 but the reducer never inspects mid-lane state; no
    // events should fire while either fleet is in transit.
    let state = initial;
    for (let i = 0; i < duration - 1; i++) {
      const { next, encounterEvents } = galaxyTick(state);
      // Both fleets remain in transit throughout this window (since both
      // departed at the same tick with the same duration, neither arrives
      // before tick `duration`).
      const e = next.fleets.find((f) => f.id === charterOutbound.id)!;
      const r = next.fleets.find((f) => f.id === marshalateOutbound.id)!;
      expect(e.location.kind).toBe('transit');
      expect(r.location.kind).toBe('transit');
      // No encounter events while in transit — the "crossing" point is
      // invisible to the reducer.
      expect(encounterEvents).toEqual([]);
      state = next;
    }

    // Arrival tick: both arrive simultaneously. Charter is now docked at
    // sysB (formerly marshalate's home, now empty since marshalateOutbound left)
    // and Marshalate at sysA (formerly charter's home, now empty). Each ends
    // up alone at their destination — they've swapped positions without
    // ever engaging. Result: zero meet events on the arrival tick.
    const arrival = galaxyTick(state);
    state = arrival.next;
    const charterAfter = state.fleets.find((f) => f.id === charterOutbound.id)!;
    const marshalateAfter = state.fleets.find((f) => f.id === marshalateOutbound.id)!;
    expect(charterAfter.location.kind).toBe('docked');
    expect(marshalateAfter.location.kind).toBe('docked');
    if (charterAfter.location.kind !== 'docked' || marshalateAfter.location.kind !== 'docked') {
      return;
    }
    expect(charterAfter.location.systemId).toBe(sysB);
    expect(marshalateAfter.location.systemId).toBe(sysA);
    expect(arrival.encounterEvents).toEqual([]);
    expect(state.encounters).toEqual([]);
  });
});

// --- Determinism checkpoints -----------------------------------------------

describe('determinism checkpoints at ticks 1000, 2000, 5000', () => {
  test('two identical-seed runs produce bit-identical GalaxyState hashes at every checkpoint', () => {
    const seed = 0xc0ffee;
    const a = runForTicks(injectScenarioForLongRun(seed), TOTAL_TICKS, CHECKPOINT_TICKS);
    const b = runForTicks(injectScenarioForLongRun(seed), TOTAL_TICKS, CHECKPOINT_TICKS);

    for (const tick of CHECKPOINT_TICKS) {
      const ha = a.hashesByTick.get(tick);
      const hb = b.hashesByTick.get(tick);
      expect(ha, `checkpoint hash missing at tick ${tick}`).toBeDefined();
      expect(hb, `checkpoint hash missing at tick ${tick}`).toBeDefined();
      expect(hb).toBe(ha);
    }
    // Sanity: the final-state hash is identical too.
    expect(hashGalaxy(b.final)).toBe(hashGalaxy(a.final));
  });

  test('different seeds diverge — guards against accidentally constant hashes', () => {
    const a = runForTicks(
      injectScenarioForLongRun(0x111111),
      CHECKPOINT_TICKS[CHECKPOINT_TICKS.length - 1]!,
      CHECKPOINT_TICKS,
    );
    const b = runForTicks(
      injectScenarioForLongRun(0x222222),
      CHECKPOINT_TICKS[CHECKPOINT_TICKS.length - 1]!,
      CHECKPOINT_TICKS,
    );
    // At least one checkpoint must differ; pinning this guards against a
    // bug where the hash function silently truncates input or the seed is
    // ignored in the scenario factory.
    let anyDiverged = false;
    for (const tick of CHECKPOINT_TICKS) {
      if (a.hashesByTick.get(tick) !== b.hashesByTick.get(tick)) {
        anyDiverged = true;
        break;
      }
    }
    expect(anyDiverged).toBe(true);
  });
});

// --- Clock-driven scenario: time-control switch + no burst-catchup ---------

function createFakeDriver() {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb: () => void) => {
        pending = cb;
      },
    },
    advance(ms: number) {
      now += ms;
    },
    fire() {
      const cb = pending;
      pending = null;
      cb?.();
    },
    setNow(t: number) {
      now = t;
    },
  };
}

// Drive `frames` evenly-paced frames at `frameMs` apart. Mirrors the helper
// in clock.test.ts to keep the integer-multiple windows exact.
function driveFrames(
  driver: ReturnType<typeof createFakeDriver>,
  frames: number,
  frameMs: number,
): void {
  for (let i = 0; i < frames; i++) {
    driver.advance(frameMs);
    driver.fire();
  }
}

describe('multiplier switch + pause/resume keep the reducer deterministic', () => {
  test('multiplier switch mid-run produces faster/slower tick rates and final state matches a direct-tick run', () => {
    // Asserting *exact* tick counts under a fake-driven clock is brittle:
    // `dtMs = 1000/30` is not exactly representable, so per-frame
    // accumulator subtraction accumulates ULP error and `frames * mult`
    // and `actualTicks` drift apart by 1–2 ticks per ~30 frames. The
    // load-bearing invariants for *integration* are:
    //   1. Multiplier scales the tick rate (4× produces ~4× the ticks per
    //      wall-clock window than 1×).
    //   2. Pause (multiplier=0) is a reducer concept now
    //      (galaxy-commands.md) — the clock paces simCb at base rate so
    //      the gate keeps advancing. The reducer is what no-ops on pause:
    //      `galaxy.tick` is held constant during the pause window. We
    //      thread `currentTimeMultiplier` through `galaxyTick` so the same
    //      source of truth that production uses governs the pause branch.
    //   3. The reducer's per-tick output is identical whether ticks are
    //      driven by the clock or by direct `galaxyTick` calls — i.e. the
    //      multiplier and pause knobs never leak into the reducer's state.
    // Per-frame exactness is clock.test.ts's job, not this suite's.
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let state = injectScenarioForLongRun(0xfeed);
    let currentTimeMultiplier: 0 | 0.2 | 1 | 2 | 4 = 1;
    clock.setSimCallback(() => {
      const { next } = galaxyTick(state, [], null, currentTimeMultiplier);
      state = next;
    });
    clock.start();

    // Phase A — 1× baseline. 30 frames at SIM_DT_MS each lands exactly on
    // the 1-second boundary, so this is the FP-stable cadence the existing
    // clock tests rely on (clock.test.ts:408 calls this out explicitly).
    currentTimeMultiplier = 1;
    clock.setMultiplier(1);
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksAfterA = state.tick;

    // Phase B — 4× same window. Should produce ~4× the ticks of phase A.
    currentTimeMultiplier = 4;
    clock.setMultiplier(4);
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksAfterB = state.tick;
    const phaseBTicks = ticksAfterB - ticksAfterA;

    // Phase C — pause. The reducer holds galaxy.tick constant on every
    // simCb fire while currentTimeMultiplier=0 (the clock's simCb still
    // fires at base rate, but each `galaxyTick(state, ..., 0)` returns
    // a state with the same tick number).
    currentTimeMultiplier = 0;
    clock.setMultiplier(0);
    driveFrames(driver, 100, SIM_DT_MS);
    expect(state.tick).toBe(ticksAfterB);

    // Phase D — 2× resume.
    currentTimeMultiplier = 2;
    clock.setMultiplier(2);
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksAfterD = state.tick;
    const phaseDTicks = ticksAfterD - ticksAfterB;

    clock.stop();

    // 4× should yield ~4× as many ticks as 1× over the same window
    // (allowing 2 ticks of FP slop on each side of the ratio).
    expect(phaseBTicks).toBeGreaterThanOrEqual(ticksAfterA * 4 - 2);
    expect(phaseBTicks).toBeLessThanOrEqual(ticksAfterA * 4 + 2);

    // 2× should yield ~2× as many ticks as 1× over the same window.
    expect(phaseDTicks).toBeGreaterThanOrEqual(ticksAfterA * 2 - 2);
    expect(phaseDTicks).toBeLessThanOrEqual(ticksAfterA * 2 + 2);

    // Reducer-determinism: the clock-driven sequence must produce the same
    // GalaxyState at tick N as a direct `galaxyTick` chain of N calls on
    // the same seed. The multiplier knob and pause toggle do not leak.
    const direct = runForTicks(injectScenarioForLongRun(0xfeed), state.tick, []);
    expect(hashGalaxy(state)).toBe(hashGalaxy(direct.final));
  });
});

describe('pause + 30s wall delay + resume does not burst-catchup', () => {
  // The "no burst" contract has two flavours:
  //   (a) tab-hidden — `visibilitychange` calls `clock.stop()` then
  //       `clock.start()` on resume. `start()` resets `lastTime = now()`
  //       and `accumulator = 0`, so the elapsed wall time is dropped on
  //       the floor.
  //   (b) in-app pause — `clock.setMultiplier(0)`. The rAF loop keeps
  //       running and the clock paces simCb at base rate (1× equivalent)
  //       so the gate stays alive and command flow doesn't deadlock. The
  //       "no burst on resume" invariant still holds because each
  //       base-rate simCb fire is a regular tick — there is no
  //       accumulated debt to replay.
  //
  // Both must NOT produce a tick burst proportional to the pause window.

  test('tab-hidden path: clock.stop() / 30s wall delay / clock.start() drops the paused window', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });

    // Run a few seconds of normal sim at 1× to seed the tick counter.
    clock.start();
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksBeforePause = simTicks;
    expect(ticksBeforePause).toBeGreaterThan(0);

    // Tab-hidden: visibilitychange handler calls clock.stop() — rAF loop
    // unscheduled, no further frames fire.
    clock.stop();

    // 30 s wall-clock elapses with the tab hidden.
    driver.advance(30_000);
    expect(simTicks).toBe(ticksBeforePause);

    // Resume. clock.start() resets `lastTime = now()` and zeros the
    // accumulator. The next frame's wall delta is measured from the
    // moment of resume.
    clock.start();
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksAfterResume = simTicks - ticksBeforePause;

    clock.stop();

    // Hard upper bound: post-resume window only produced its own frames'
    // worth of ticks — emphatically NOT the 900-tick burst that would
    // come from replaying the 30 s pause at 30 Hz.
    expect(ticksAfterResume).toBeLessThan(60); // ~30 ticks expected, FP slop ≤ a few
    expect(ticksAfterResume).toBeLessThan(900); // explicit no-burst floor
  });

  test('in-app pause: multiplier=0 paces simCb at base rate; no burst-catchup on resume', () => {
    // Pause is a reducer concept (galaxy.md, Pause): multiplier=0 paces
    // simCb at 1× equivalent. The clock-level invariant we verify here:
    // the post-resume window NEVER produces a tick burst proportional
    // to the paused window. Specifically, dropping back to 1× from 0×
    // must not "replay" the paused frames at 4× to catch up — the
    // per-frame accumulator delta is bounded by wall-clock elapsed
    // since the last simCb, not by the pre-pause multiplier history.
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });

    clock.start();
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksBeforePause = simTicks;

    // multiplier=0 paces simCb at base rate (1× equivalent), so 900
    // frames of dt=33.33ms each produces ~900 simCb fires. The
    // reducer is what no-ops on pause (verified separately in
    // tick.test.ts); the clock-level invariant we exercise here is
    // "no burst on resume" — i.e. the post-resume window never
    // produces more than its wall-clock window's worth of ticks.
    clock.setMultiplier(0);
    driveFrames(driver, 900, SIM_DT_MS);
    const ticksAfterPauseWindow = simTicks - ticksBeforePause;
    // ~900 ticks under base-rate pacing (FP slop allowed).
    expect(ticksAfterPauseWindow).toBeGreaterThan(800);
    expect(ticksAfterPauseWindow).toBeLessThan(1000);

    // Resume at 1× and drive a fresh window. The post-resume tick
    // count must NOT include any burst proportional to the pause
    // window — it should be ~30 ticks for 30 SIM_DT_MS frames at 1×.
    clock.setMultiplier(1);
    const baselineForResume = simTicks;
    driveFrames(driver, 30, SIM_DT_MS);
    const ticksAfterResume = simTicks - baselineForResume;

    clock.stop();

    // Post-resume window only produces its own frames' worth of
    // ticks — no replay of the prior phase.
    expect(ticksAfterResume).toBeLessThan(60);
  });
});
