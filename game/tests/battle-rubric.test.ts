// @vitest-environment node
//
// Combat-rubric integration test. The rubric is the time a class needs to kill
// its own class at point-blank, e.g. "frigate kills frigate in ~5 s". This
// suite asserts that these **arithmetic identities** hold with the numbers in
// `core/balance.ts`, and that a frigate fight at point-blank ends decisively
// in the full battle sim.
//
// Why this exists: `core/balance.ts` is the single source of truth for every
// tunable number. If a future tuning pass changes (say) frigate damage from 8
// → 9, the rubric "frigate kills frigate in ~5 s" no longer holds and the test
// falls. Failing intentionally is the point — rebalancing is a one-file change
// *plus* a deliberate review of what the new numbers imply. The test does not
// enforce an exact tick count (the cooldown stagger `hash(shipInstanceId) %
// baseCooldownTicks` is data-dependent); it enforces *consistency with the
// rubric formula*.
//
// Cross-references:
//   - tests/battle-determinism.test.ts — owns determinism of the same scenario
//     across two runs; this test owns the *quantitative* relationship between
//     `core/balance.ts` and observed sim behavior.
//   - tests/balance-source-grep.test.ts — owns the structural rule that no
//     other file hardcodes a balance lever; this test owns the behavioral rule
//     that the levers in `core/balance.ts` produce the rubric.

import { describe, expect, test } from 'vitest';

import { addShipEntity } from '@battle/spawn';
import { createBattleScene, type BattleScene } from '@battle/scene';
import { combatSpeedMultiplier, hpForClass, weaponFor } from '@core/balance';
import { createClock, type Clock } from '@core/clock';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BattleConfig,
  BattleResult,
  FactionId,
  ShipClassId,
  ShipInstanceId,
} from '@core/types';

// --- Test clock harness (mirrors src/battle/__tests__/scene.test.ts) -----

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const flushMicrotasks = (): Promise<void> => Promise.resolve();

function createFakeDriver(): {
  deps: { now: () => number; schedule: (cb: () => void) => void };
  advance(ms: number): void;
  fire(): void;
} {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb) => {
        pending = cb;
      },
    },
    advance(ms) {
      now += ms;
    },
    fire() {
      const cb = pending;
      pending = null;
      cb?.();
    },
  };
}

async function tickFrames(
  clock: Clock,
  driver: ReturnType<typeof createFakeDriver>,
  n: number,
): Promise<void> {
  if (!clock.isRunning()) {
    clock.start();
    await flushMicrotasks();
  }
  for (let i = 0; i < n; i++) {
    driver.advance(TEST_DT_MS);
    driver.fire();
    await flushMicrotasks();
  }
}

function injectShip(
  scene: BattleScene,
  args: {
    factionId: FactionId;
    shipClass: ShipClassId;
    position: { x: number; y: number; z: number };
    heading: { x: number; y: number; z: number };
    hpCurrent?: number;
    shipInstanceId: ShipInstanceId;
    initialCooldownTicks?: number;
  },
): void {
  const max = hpForClass(args.shipClass);
  addShipEntity(scene.world, {
    factionId: args.factionId,
    shipClass: args.shipClass,
    position: args.position,
    heading: args.heading,
    velocity: { x: 0, y: 0, z: 0 },
    hp: { current: args.hpCurrent ?? max, max },
    shipInstanceId: args.shipInstanceId,
    shipInstanceXp: 0,
    initialCooldownTicks: args.initialCooldownTicks ?? 0,
  });
}

async function runUntilResult(
  config: BattleConfig,
  setup: (scene: BattleScene) => void,
  capTicks: number,
  encounterId: string,
): Promise<{ result: BattleResult | null; ticksToResult: number; scene: BattleScene }> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({
    config,
    clock,
    encounterId,
    startedAtTick: 0,
  });
  setup(scene);
  scene.start();
  await flushMicrotasks();
  let driven = 0;
  while (driven < capTicks) {
    await tickFrames(clock, driver, 1);
    driven += 1;
    if (scene.getResult() !== null) break;
  }
  return { result: scene.getResult(), ticksToResult: driven, scene };
}

// Empty-participants config — every test below injects ships by hand, the
// canonical materialise step is a no-op on empty `factions[].ships` arrays.
function emptyParticipantsConfig(seed: number): BattleConfig {
  return {
    seed,
    factions: [
      { id: 'charter', ships: [] },
      { id: 'marshalate', ships: [] },
    ],
    systemContext: {
      hazards: [],
      bounds: {
        min: { x: -500, y: -500, z: -500 },
        max: { x: 500, y: 500, z: 500 },
      },
    },
  };
}

// =============================================================================
// 1. Math identities hold against current balance numbers.
// =============================================================================

describe('arithmetic identities of the rubric', () => {
  // `combatSpeedMultiplier` scales the base table: `weaponFor` returns
  // `baseCooldownTicks / mult`, so effective DPS scales by `mult` (frigate
  // base 16/s → effective 8/s at mult=0.5). The rubric is the target
  // *before pacing*; the tests below assert the effective DPS as actually
  // observed by the sim, with the pacing multiplier folded in. Ratios
  // across classes stay constant.

  test('frigate effective DPS and TTK (scaled by combatSpeedMultiplier)', () => {
    const w = weaponFor('frigate');
    const hp = hpForClass('frigate');
    const dpsPerSecond = (w.damage * SIM_TICK_HZ) / w.baseCooldownTicks;
    const ttkSeconds = hp / dpsPerSecond;
    expect(dpsPerSecond).toBeCloseTo(16 * combatSpeedMultiplier, 5);
    expect(ttkSeconds).toBeCloseTo(5.0 / combatSpeedMultiplier, 5);
  });

  test('cruiser effective DPS and TTK (scaled by combatSpeedMultiplier)', () => {
    const w = weaponFor('cruiser');
    const hp = hpForClass('cruiser');
    const dpsPerSecond = (w.damage * SIM_TICK_HZ) / w.baseCooldownTicks;
    const ttkSeconds = hp / dpsPerSecond;
    expect(dpsPerSecond).toBeCloseTo(20 * combatSpeedMultiplier, 5);
    expect(ttkSeconds).toBeCloseTo(12.0 / combatSpeedMultiplier, 5);
  });

  test('destroyer effective DPS and TTK (scaled by combatSpeedMultiplier)', () => {
    const w = weaponFor('destroyer');
    const hp = hpForClass('destroyer');
    const dpsPerSecond = (w.damage * SIM_TICK_HZ) / w.baseCooldownTicks;
    const ttkSeconds = hp / dpsPerSecond;
    // Base 80 * 30 / 90 = 26.6666...; base TTK 800 / 26.666... = 30.0.
    // Both scale linearly with combatSpeedMultiplier.
    expect(dpsPerSecond).toBeCloseTo((80 / 3) * combatSpeedMultiplier, 5);
    expect(ttkSeconds).toBeCloseTo(30.0 / combatSpeedMultiplier, 5);
  });

  test('range hierarchy: destroyer > cruiser > frigate', () => {
    const fr = weaponFor('frigate');
    const cr = weaponFor('cruiser');
    const dr = weaponFor('destroyer');
    expect(dr.range).toBeGreaterThan(cr.range);
    expect(cr.range).toBeGreaterThan(fr.range);
  });
});

// =============================================================================
// 2. End-to-end rubric — 5v5 frigate-vs-frigate at point-blank resolves
//    decisively, with the rubric numbers in `core/balance.ts`.
//
// Why a 5v5 (instead of literally 1v1): ships don't avoid each other. A 1v1 at
// point-blank — both ships heading toward each other — uses MovementSystem's
// "snap velocity to heading × maxForwardSpeed" rule
// (battle/systems/movement.ts), so the two ships approach, **pass through each
// other**, and then have to spend ~30 ticks turning around (frigate maxTurnRate
// 0.10 rad/tick → ~31 ticks for 180°) before re-engaging. The
// pass-by/turn-around dance dominates over the rubric DPS, producing observed
// durations far longer than the rubric. Ships *en masse* avoid this because
// every ship has many targets, so the nearest enemy stays roughly in front;
// this is the pattern `tests/battle-determinism.test.ts` and
// `tests/battle-phase-validation.test.ts` use for their 5v5 / 6v6 / 50v50
// scenarios.
//
// What this end-to-end check enforces: the balance numbers in
// `core/balance.ts` (a) actually let a fight terminate within a tractable
// tick budget, (b) produce the engineered side-wiped outcome under the
// HP-asymmetry rubric (marshalate hp -10), and (c) are reproducible across two
// runs (determinism cross-check). The *quantitative* rubric — DPS / TTK —
// is owned by the math-identity block above.
// =============================================================================

describe('5v5 frigate point-blank fight resolves decisively', () => {
  const FRIGATE_HP_MARSHALATE_HANDICAP = 70;
  // Generous tick cap chosen against the sibling scenarios in
  // `tests/battle-determinism.test.ts` (1500-tick cap on the 5v5 setup) and
  // `tests/battle-phase-validation.test.ts` (1500-tick cap, same pattern).
  // `combatSpeedMultiplier = 0.5` roughly doubles the length of a fight, so
  // 4000 keeps headroom. A balance change that pushes 5v5 past 4000 ticks
  // is a regression the rubric forbids — that's the failure signal we want.
  const RESOLUTION_CAP_TICKS = 4_000;

  function setupFiveVsFiveAsymmetric(scene: BattleScene): void {
    for (let i = 0; i < 5; i++) {
      const z = (i - 2) * 40;
      injectShip(scene, {
        factionId: 'charter',
        shipClass: 'frigate',
        position: { x: -50, y: 0, z },
        heading: { x: 1, y: 0, z: 0 },
        shipInstanceId: `e-${i}`,
      });
      injectShip(scene, {
        factionId: 'marshalate',
        shipClass: 'frigate',
        position: { x: 50, y: 0, z },
        heading: { x: -1, y: 0, z: 0 },
        // Engineered handicap → reliable side-wiped outcome (mirrors
        // setupFiveVsFive in tests/battle-determinism.test.ts).
        hpCurrent: FRIGATE_HP_MARSHALATE_HANDICAP,
        shipInstanceId: `r-${i}`,
      });
    }
  }

  test('battle resolves with charter surviving (rubric-asymmetric 5v5)', async () => {
    const cfg = emptyParticipantsConfig(0xfa1cca7e);
    const run = await runUntilResult(
      cfg,
      setupFiveVsFiveAsymmetric,
      RESOLUTION_CAP_TICKS,
      'rubric-5v5',
    );
    expect(run.result).not.toBeNull();
    expect(run.result!.outcome).toBe('side-wiped');
    const winners = run.result!.survivors.filter((s) => s.ships.length > 0);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.factionId).toBe('charter');
    run.scene.dispose();
  });

  test('battle terminates within the resolution cap (no soft-lock from balance numbers)', async () => {
    const cfg = emptyParticipantsConfig(0xfa1cca7e);
    const run = await runUntilResult(
      cfg,
      setupFiveVsFiveAsymmetric,
      RESOLUTION_CAP_TICKS,
      'rubric-5v5',
    );
    expect(run.result).not.toBeNull();
    expect(run.result!.durationTicks).toBeGreaterThan(0);
    expect(run.result!.durationTicks).toBeLessThan(RESOLUTION_CAP_TICKS);
    run.scene.dispose();
  });

  test('two runs of the same setup produce identical durationTicks (determinism cross-check)', async () => {
    // Cross-check against tests/battle-determinism.test.ts — the rubric
    // assertion is only meaningful if the duration is reproducible.
    const cfg = emptyParticipantsConfig(0xfa1cca7e);
    const a = await runUntilResult(
      cfg,
      setupFiveVsFiveAsymmetric,
      RESOLUTION_CAP_TICKS,
      'rubric-5v5',
    );
    const b = await runUntilResult(
      cfg,
      setupFiveVsFiveAsymmetric,
      RESOLUTION_CAP_TICKS,
      'rubric-5v5',
    );
    expect(a.result).not.toBeNull();
    expect(b.result).not.toBeNull();
    expect(a.result!.durationTicks).toBe(b.result!.durationTicks);
    a.scene.dispose();
    b.scene.dispose();
  });
});
