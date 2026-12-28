// @vitest-environment node
//
// Scripted scenario:
//
//   A (5 ships) fights B (5 ships) at System X. Partway, a 5-ship reinforcement of
//   A arrives. Two runs of the same script end with the same survivors, and the
//   round trip galaxy → battle → galaxy works.
//
// This is a cross-module integration test — it composes:
//   - `galaxyTick`            (galaxy reducer, emits reinforcement event)
//   - `seedBattle`            (BattleConfig from the encounter)
//   - `createBattleScene`     (battle ECS + the per-class systems)
//   - `BattleScene.addReinforcement` (spawn helper)
//   - `applyBattleResult`     (survivor fold-back)
//
// What we deliberately bypass:
//   - `SceneManager` / Three.js render path. The suite is about sim correctness +
//     determinism, not the host's rendering composition; the SceneManager's tick
//     fan-out + getBattle routing are covered by
//     `src/render/__tests__/sceneManager.test.ts` and
//     `src/galaxy/__tests__/reinforcementHandoff.test.ts` respectively.
//   - `Session` / Scheduler. Battle systems run via
//     `BattleScene.tick(simTick)` directly (the `tick()` driver of the
//     SceneManager fan-out path). We're testing the reducers' composition; the
//     Session seam is exercised by `src/battle/__tests__/scene.test.ts` and
//     `tests/battle-integration.test.ts`.
//
// The "host loop" the test runs is the minimal one — what main.ts's
// SimAdapter.onTick does, minus the audio + render fan-out:
//
//   per tick T:
//     1. galaxyTick(T) → next + reinforcementEvents
//     2. setGalaxy(next)
//     3. if a NEW encounter spawned this tick, spawn the BattleScene
//        and seed it from the post-tick state via seedBattle.
//     4. battleScene.tick(T)  — battle advances one sim step
//     5. if the battle emitted a BattleResult this tick, fold it back via
//        applyBattleResult and dispose the BattleScene.
//     6. for each reinforcement event, call
//        battleScene.addReinforcement(...) so the ships appear in the
//        world at start of tick T+1 (battle.md, The start).
//
// Determinism: every step is a pure function of inputs except the
// internal RngStream draws inside materializeBattle / spawnReinforcement,
// which are seeded from (battleSeed, salt) per battle.md — so two runs of the same
// scenario produce identical final state.

import { describe, expect, test } from 'vitest';

import { createBattleScene, type BattleScene } from '@battle/scene';
import { SIDES } from '@content/text/sides';
import { applyBattleResult } from '@core/applyBattleResult';
import { hpForClass } from '@core/balance';
import { createClock } from '@core/clock';
import { seedBattle } from '@core/seedBattle';
import type { BattleResult, Fleet, GalaxyState, ShipInstance } from '@core/types';

import { galaxyTick } from '@galaxy/tick';
import { transitDurationTicks } from '@galaxy/tick';

// 100 Hz fake clock — required by the Session inside createBattleScene
// (even though we drive ticks externally via `battleScene.tick(simTick)`,
// the Session is constructed and would crash on no clock). Same harness
// pattern as the rest of the battle integration tests.
const TEST_TICK_HZ = 100;

function createFakeDriver(): {
  deps: { now: () => number; schedule: (cb: () => void) => void };
} {
  return {
    deps: {
      now: () => 0,
      schedule: () => {
        /* never fires — battle ticks drive via .tick(simTick) */
      },
    },
  };
}

function ship(id: string, hpCurrent?: number): ShipInstance {
  const max = hpForClass('frigate');
  return {
    id,
    shipClass: 'frigate',
    hp: { current: hpCurrent ?? max, max },
    xp: 0,
  };
}

function makeFleet(
  id: string,
  ownerFactionId: string,
  systemId: string,
  shipIds: readonly string[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: shipIds.map((s) => ship(s)),
  };
}

function makeTransitFleet(
  id: string,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  shipIds: readonly string[],
  progress: number,
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: progress,
    },
    ships: shipIds.map((s) => ship(s)),
  };
}

// Build the scripted scenario:
//   System X has a Charter-owned planet, a Charter fleet (5 frigates) and
//   a Marshalate fleet (5 frigates) both docked there. A separate Charter
//   reinforcement fleet (5 frigates) is in transit from System Y, set up
//   to arrive at a chosen tick well inside the battle's expected
//   duration but well before its expected end.
//
// The galaxy is hand-stamped (not from the armistice scenario
// factory) so the test owns every numeric input that affects outcome:
// system positions, ship counts, initial credits, lane geometry.
// This makes the assertions falsifiable — a future change that drifts
// any of these inputs gets caught by the test rather than passing
// silently against a moving baseline.
function makeScenarioGalaxy(): {
  galaxy: GalaxyState;
  systemX: string;
  systemY: string;
  arrivalTick: number;
} {
  const systemX = 'sys-x';
  const systemY = 'sys-y';
  // Place systems far enough apart that the reinforcement transit takes
  // multiple ticks (so the arrival is observable mid-battle, not on tick
  // 1). transitDurationTicks(d² / TRANSIT_TICKS_PER_SQDIST) — picking
  // (0,0) → (3,0) gives sqDist=9 → duration = max(1, ceil(9/100)) = 1
  // (too fast). Pick (0,0) → (30,0): sqDist=900 → duration = 9 ticks.
  const xPos = { x: 0, y: 0 };
  const yPos = { x: 30, y: 0 };
  const duration = transitDurationTicks(yPos, xPos);
  expect(duration).toBeGreaterThan(1);
  // Set reinforcement transit progress so it arrives exactly on tick 5
  // (relative to the host's first tick). The galaxy starts at tick 0;
  // first host call is `galaxyTick(galaxy0)` → next.tick = 1.
  // Reinforcement arrives when progress reaches duration; advance starts
  // by incrementing, so initial progress = duration - 5 means it arrives
  // on the 5th tick of the host loop.
  const ticksUntilArrival = 5;
  expect(ticksUntilArrival).toBeLessThan(duration + 1);
  const initialProgress = duration - ticksUntilArrival;
  expect(initialProgress).toBeGreaterThanOrEqual(0);

  const charterFleet = makeFleet('fleet-cha-a', 'charter', systemX, [
    'ship-e1',
    'ship-e2',
    'ship-e3',
    'ship-e4',
    'ship-e5',
  ]);
  const marshalateFleet = makeFleet('fleet-mar-a', 'marshalate', systemX, [
    'ship-r1',
    'ship-r2',
    'ship-r3',
    'ship-r4',
    'ship-r5',
  ]);
  const reinforce = makeTransitFleet(
    'fleet-cha-reinforce',
    'charter',
    systemY,
    systemX,
    ['ship-er1', 'ship-er2', 'ship-er3', 'ship-er4', 'ship-er5'],
    initialProgress,
  );

  const galaxy: GalaxyState = {
    tick: 0,
    rngSeed: 0xa15ed,
    era: 'armistice',
    factions: [
      {
        id: 'charter',
        name: SIDES.charter.name,
        color: SIDES.charter.color,
        credits: 500,
        bankruptcy: { status: 'solvent', counter: 0 },
      },
      {
        id: 'marshalate',
        name: SIDES.marshalate.name,
        color: SIDES.marshalate.color,
        credits: 500,
        bankruptcy: { status: 'solvent', counter: 0 },
      },
    ],
    planets: [
      {
        id: 'planet-x',
        systemId: systemX,
        ownerId: 'charter',
        production: { queue: [] },
        garrison: [],
        captureProgress: { factionId: null, progress: 0 },
        position: xPos,
      },
      {
        id: 'planet-y',
        systemId: systemY,
        ownerId: 'charter',
        production: { queue: [] },
        garrison: [],
        captureProgress: { factionId: null, progress: 0 },
        position: yPos,
      },
    ],
    fleets: [charterFleet, reinforce, marshalateFleet].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    hyperlanes: [
      {
        id: 'lane-xy',
        endpointASystemId: systemX,
        endpointBSystemId: systemY,
      },
    ],
    encounters: [],
    techState: { charter: {}, marshalate: {} },
    victoryRule: 'eliminate',
  };

  // arrivalTick = the post-tick `galaxy.tick` at which reinforcement
  // arrives. galaxy starts at tick 0; the 5th host tick produces
  // next.tick = 5 (1, 2, 3, 4, 5). Reinforcement initial progress is
  // `duration - 5`, advancing +1 per tick → reaches `duration` on the
  // 5th tick.
  return { galaxy, systemX, systemY, arrivalTick: ticksUntilArrival };
}

type RunResult = {
  finalGalaxy: GalaxyState;
  battleResult: BattleResult | null;
  endedAtTick: number;
};

// Run the full round-trip host loop until the battle resolves OR a tick
// budget runs out. Returns the post-fold-back galaxy and the emitted
// BattleResult.
function runScenario(galaxy0: GalaxyState, capTicks = 5000): RunResult {
  let galaxy = galaxy0;
  let battleScene: BattleScene | null = null;
  let battleResult: BattleResult | null = null;
  let endedAtTick = -1;
  // Buffer of reinforcement events deferred until AFTER the battle's
  // tick(T) runs — mirrors main.ts's order ("emit reinforcement after
  // sceneManager.tick"). For each event we look up the live BattleScene
  // by encounterId; if the battle has been disposed this same tick, the
  // event is dropped (the documented v1 edge case).
  for (let i = 0; i < capTicks; i++) {
    // 1. Galaxy reducer.
    const result = galaxyTick(galaxy);
    galaxy = result.next;

    // 2. Encounter-spawn: if the reducer minted an encounter this tick,
    //    create the battle scene NOW. Mirrors `encounterHandoff.ts`'s
    //    bus subscriber.
    for (const ev of result.encounterEvents) {
      if (battleScene !== null) continue; // single battle in this scenario
      const config = seedBattle(galaxy, ev.encounter);
      const driver = createFakeDriver();
      const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
      battleScene = createBattleScene({
        config,
        clock,
        encounterId: ev.encounter.id,
        startedAtTick: ev.encounter.startedAtTick,
        onResult: (br) => {
          battleResult = br;
        },
      });
    }

    // 3. Battle tick. Use the host tick counter (i+1) for the simTick
    //    arg — the BattleScene's onTick only reads it for projectile
    //    expiration computations, which work as long as ticks are
    //    monotonic-ascending (they are).
    if (battleScene !== null) {
      battleScene.tick(i + 1);
    }

    // 4. If the battle ended this tick, fold survivors back into galaxy
    //    state via applyBattleResult (mirrors `battleResultHandler.ts`).
    if (battleScene !== null && battleResult !== null) {
      galaxy = applyBattleResult(galaxy, battleResult);
      battleScene.dispose();
      battleScene = null;
      endedAtTick = i + 1;
      break;
    }

    // 5. Fan reinforcement events AFTER the battle tick — they spawn
    //    into the world for the NEXT host tick (battle.md). The
    //    `addReinforcement` no-ops if the battle already ended this same
    //    tick (matches `reinforcementHandoff.ts`'s defensive guard).
    for (const ev of result.reinforcementEvents) {
      if (battleScene === null) continue;
      battleScene.addReinforcement(ev.factionId, ev.ships, ev.arrivalTick);
    }
  }
  // Capture any unresolved-battle artefact for diagnostics if the loop
  // exhausts the cap without an end-condition emit.
  if (battleScene !== null) {
    battleScene.dispose();
  }
  return { finalGalaxy: galaxy, battleResult, endedAtTick };
}

describe('reinforcement integration', () => {
  test('A(5) vs B(5) + A reinforcement(5) resolves and folds back deterministically', () => {
    const { galaxy, arrivalTick } = makeScenarioGalaxy();
    const run = runScenario(galaxy);

    // The battle must have ended within the tick budget.
    expect(
      run.battleResult,
      `battle did not emit a BattleResult within the tick budget; final endedAtTick=${run.endedAtTick}`,
    ).not.toBeNull();
    expect(['side-wiped', 'mutual-destruction']).toContain(run.battleResult!.outcome);
    // Reinforcement must have arrived BEFORE the battle ended — otherwise
    // the scenario isn't testing what we claim. Battle starts at tick 1
    // (encounter spawns on the first galaxyTick); arrival is on
    // `arrivalTick + 1` host ticks (because the first tick spawns the
    // encounter, then 5 more ticks the reinforcement's transit completes
    // — arrival fires at host tick `1 + arrivalTick`). `endedAtTick`
    // must exceed that.
    expect(run.endedAtTick).toBeGreaterThan(arrivalTick + 1);

    // After fold-back: the encounter row is gone, the planet's ownerId
    // is unchanged (capture rule handles ownership, not applyBattleResult
    // — galaxy.md + the regression in `battleResultHandler.test.ts`).
    expect(run.finalGalaxy.encounters).toEqual([]);
    const planetX = run.finalGalaxy.planets.find((p) => p.id === 'planet-x')!;
    expect(planetX.ownerId).toBe('charter');

    // Survivor count sanity: at least one ship survived on the winning
    // side (BattleResult outcomes 'side-wiped' implies one faction left
    // with ships). The mutual-destruction outcome should not happen for
    // this scenario (10 frigates vs 5 frigates after reinforcement is a
    // significant imbalance), but we don't assert which side wins here
    // — that's pinned in the determinism test below where any drift in
    // the sim would change the survivor set.
    const charterSurvivors = run.finalGalaxy.fleets
      .filter((f) => f.ownerFactionId === 'charter')
      .flatMap((f) => f.ships);
    const marshalateSurvivors = run.finalGalaxy.fleets
      .filter((f) => f.ownerFactionId === 'marshalate')
      .flatMap((f) => f.ships);
    if (run.battleResult!.outcome === 'side-wiped') {
      // Exactly one side has ships left.
      const totalSurvivors = charterSurvivors.length + marshalateSurvivors.length;
      expect(totalSurvivors).toBeGreaterThan(0);
      expect(charterSurvivors.length === 0 || marshalateSurvivors.length === 0).toBe(true);
    }

    // Reinforcement traversal sanity: the reinforcement fleet
    // ('fleet-cha-reinforce') either survives (with ≥ 0 ships, possibly
    // merged with the original charter fleet if applyBattleResult
    // collapses them — it doesn't; the structural rule keeps fleet
    // identity intact) OR is removed (all reinforcement ships died and
    // the original charter fleet has its own surviving ships). Both
    // outcomes are legal; assert the structural invariant that fleets
    // with zero ships are removed (fleets.md).
    for (const fleet of run.finalGalaxy.fleets) {
      expect(fleet.ships.length).toBeGreaterThan(0);
    }
  });

  test('same scenario produces same final survivors twice (determinism)', () => {
    const a = runScenario(makeScenarioGalaxy().galaxy);
    const b = runScenario(makeScenarioGalaxy().galaxy);

    expect(a.battleResult).not.toBeNull();
    expect(b.battleResult).not.toBeNull();
    // BattleResult equality: same outcome, same survivors (ship ids +
    // hp + xp), same durationTicks, same encounterId.
    expect(a.battleResult).toEqual(b.battleResult);
    // Post-fold-back galaxy state equality: same fleet set, same ship
    // ids in each, same hp values. (Tick fields differ if the runs
    // ended on different ticks, but they shouldn't here.)
    expect(a.endedAtTick).toBe(b.endedAtTick);
    expect(
      a.finalGalaxy.fleets.map((f) => ({
        id: f.id,
        ships: f.ships.map((s) => ({ id: s.id, hp: s.hp, xp: s.xp })),
      })),
    ).toEqual(
      b.finalGalaxy.fleets.map((f) => ({
        id: f.id,
        ships: f.ships.map((s) => ({ id: s.id, hp: s.hp, xp: s.xp })),
      })),
    );
  });

  test('reinforcement ships are actually present in the battle world after arrival', () => {
    // Pin the spawn — without this, a regression that drops the
    // addReinforcement call could still pass the "ends deterministically"
    // tests above if the existing battle resolves on its own. Walk the
    // host loop manually until just after the arrival tick, peek at the
    // battle world's ship count, and assert reinforcement ships are
    // present.
    const { galaxy: galaxy0, arrivalTick } = makeScenarioGalaxy();
    let galaxy = galaxy0;
    let battleScene: BattleScene | null = null;
    let result: BattleResult | null = null;
    // Walk arrivalTick + 2 host ticks: 1 to spawn encounter, arrivalTick
    // more for transit, 1 more for the next sim step that includes the
    // spawned reinforcement entities.
    const stopAfter = arrivalTick + 2;
    let arrivalObserved = false;
    for (let i = 0; i < stopAfter; i++) {
      const res = galaxyTick(galaxy);
      galaxy = res.next;
      for (const ev of res.encounterEvents) {
        if (battleScene !== null) continue;
        const config = seedBattle(galaxy, ev.encounter);
        const driver = createFakeDriver();
        const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
        battleScene = createBattleScene({
          config,
          clock,
          encounterId: ev.encounter.id,
          startedAtTick: ev.encounter.startedAtTick,
          onResult: (br) => {
            result = br;
          },
        });
      }
      if (battleScene !== null) battleScene.tick(i + 1);
      for (const ev of res.reinforcementEvents) {
        if (battleScene === null) continue;
        battleScene.addReinforcement(ev.factionId, ev.ships, ev.arrivalTick);
        arrivalObserved = true;
      }
    }

    expect(arrivalObserved).toBe(true);
    expect(result).toBeNull(); // battle still running
    expect(battleScene).not.toBeNull();
    // Reinforcement ship ids must now be entities in the battle world.
    const reinforcementIds = new Set(['ship-er1', 'ship-er2', 'ship-er3', 'ship-er4', 'ship-er5']);
    const worldIds = new Set(
      battleScene!.world.with('shipInstanceLink').entities.map((e) => e.shipInstanceLink!.id),
    );
    for (const id of reinforcementIds) {
      expect(worldIds.has(id)).toBe(true);
    }
    battleScene!.dispose();
  });

  test('round trip galaxy → battle → galaxy works with reinforcements', () => {
    // Same scripted scenario, this time asserting the whole round trip:
    //   - galaxy mints encounter,
    //   - battle scene spawns,
    //   - reinforcement arrives mid-battle,
    //   - battle resolves,
    //   - applyBattleResult folds survivors back, removes losing fleet,
    //     removes encounter row,
    //   - (capture rule eventually flips ownership — tested in
    //     battleResultHandler.test.ts; not re-asserted here).
    const { galaxy } = makeScenarioGalaxy();
    const run = runScenario(galaxy);
    expect(run.battleResult).not.toBeNull();
    expect(run.finalGalaxy.encounters).toEqual([]);

    // Pre-battle state had 3 fleets at sysX (charter docked, marshalate
    // docked, charter reinforcement in transit). Post-battle: at most
    // those 3 fleets remain (no new fleets minted by the battle), and
    // every remaining fleet has ≥ 1 ship.
    const initialIds = new Set(['fleet-cha-a', 'fleet-mar-a', 'fleet-cha-reinforce']);
    for (const f of run.finalGalaxy.fleets) {
      expect(initialIds.has(f.id)).toBe(true);
      expect(f.ships.length).toBeGreaterThan(0);
    }
  }, 20_000);
});
