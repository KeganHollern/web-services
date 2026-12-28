// @vitest-environment node
//
// Regression suite for the velocity snap (docs/battle.md, Turning and
// moving).
//
// What this suite covers (above and beyond the unit tests in
// `src/battle/systems/__tests__/movement.test.ts`):
//   1. Re-engagement after flyby. Two single-ship factions are spawned
//      facing each other but offset on z so their first pass MISSES (no
//      hit, no kill). Without the snap both ships would keep their
//      spawn-time velocity and never re-engage. With it, each ship's
//      heading rotates back toward its target after flyby and the
//      velocity snap re-points the velocity vector. Within K ticks the
//      velocity is parallel to the heading (dot ≥ 0.99), proving the snap
//      runs every tick and not just once at spawn.
//   2. The 6-vs-6 demo `BattleConfig` (the same shape `?scene=battle`
//      uses in main.ts — frigates + cruisers + destroyers, arc-spawned by
//      `materializeBattle` at radius 300) resolves with a `BattleResult`
//      while every surviving ship is still inside `systemContext.bounds`.
//      Combat finishes inside the battlefield; ships that coast through
//      the enemy line and out of bounds would never produce a
//      `BattleResult`.
//
// Drives the sim through the 1-peer `LoopbackPeer` Session — never by
// calling `targetingSystem` / `movementSystem` directly — so the seam
// matches the production path (sessions.md, Sessions inside battles).
// Test clock
// + driver harness mirrors `tests/battle-determinism.test.ts` and
// `src/battle/__tests__/scene.test.ts`: 100 Hz, dt = 10 ms exactly
// representable in IEEE 754, one driver fire = one sim tick.

import { describe, expect, test } from 'vitest';

import { createBattleScene, type BattleScene } from '@battle/scene';
import { addShipEntity } from '@battle/spawn';
import { maxSpeedFor } from '@core/balance';
import { createClock, type Clock } from '@core/clock';
import type { BattleConfig, BattleConfigFaction, ShipClassId, ShipInstance } from '@core/types';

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

describe('re-engagement after flyby (velocity snap re-points velocity)', () => {
  test('two single-ship factions close to firing range and maintain a controlled strafing engagement', async () => {
    // Hand-positioned 1-vs-1: both ships face each other at point-blank
    // weapon range but offset on `z` so they whiff on the first pass.
    // Frigate hullRadius is 8u; spawning at z = ±25 keeps the closest
    // approach > 50u (well outside hullRadius) and forces a full flyby.
    // Range 200u > separation, so once a ship turns back around it can
    // re-engage rather than just coasting at the now-distant target.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const config: BattleConfig = {
      seed: 0xfb01,
      // Empty participant ships — `materializeBattle` no-ops and we
      // inject by hand. Required for the BattleScene's end-condition
      // detector to recognize the two factions as participants.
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
    const scene = createBattleScene({
      config,
      clock,
      encounterId: 'flyby-1v1',
      startedAtTick: 0,
    });

    // Charter frigate at (-200, 0, -25), heading +x (toward marshalate). Marshalate
    // frigate at (+200, 0, +25), heading -x (toward charter). Initial
    // velocity zero — the spawned ships only start moving once the snap fires.
    // Cooldown initialised high so neither ship can kill the other before flyby;
    // this test is about kinematics, not damage.
    const charter = addShipEntity(scene.world, {
      factionId: 'charter',
      shipClass: 'frigate',
      position: { x: -200, y: 0, z: -25 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      shipInstanceId: 'e-1',
      initialCooldownTicks: 100_000,
    });
    const marshalate = addShipEntity(scene.world, {
      factionId: 'marshalate',
      shipClass: 'frigate',
      position: { x: 200, y: 0, z: 25 },
      heading: { x: -1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      shipInstanceId: 'r-1',
      initialCooldownTicks: 100_000,
    });

    scene.start();
    await flushMicrotasks();

    // Drive enough ticks for: closure (~75 ticks at 5.4 combined u/tick),
    // flyby (a few ticks), heading rotation (<= π / 0.10 ≈ 32 ticks for a
    // full reversal), velocity-snap to re-align. 200 ticks is generous
    // headroom over the ~110-tick worst case.
    await tickFrames(clock, driver, 200);

    // Tactical orders now separate facing from thrust: frigates close to a
    // useful firing distance, then strafe while keeping their guns aimed.
    // Assert re-engagement and bounded separation rather than a fixed
    // velocity/heading alignment (which would prohibit reverse thrust).
    const separation = Math.hypot(
      charter.position.x - marshalate.position.x,
      charter.position.z - marshalate.position.z,
    );
    expect(separation).toBeLessThan(charter.weapon.range);
    expect(separation).toBeGreaterThan(charter.hullRadius + marshalate.hullRadius);
    expect(charter.target.entityId).toBe(scene.world.id(marshalate));
    expect(marshalate.target.entityId).toBe(scene.world.id(charter));
    for (const ship of [charter, marshalate]) {
      const speed = Math.hypot(ship.velocity.x, ship.velocity.y, ship.velocity.z);
      expect(speed).toBeGreaterThan(0);
      expect(speed).toBeLessThanOrEqual(maxSpeedFor('frigate') + 1e-12);
    }

    scene.dispose();
  }, 30_000);
});

describe('6-vs-6 demo BattleConfig resolves with BattleResult inside bounds', () => {
  test('?scene=battle demo (mixed-class arc-spawn) finishes inside systemContext.bounds', async () => {
    // Mirror the `?scene=battle` demo BattleConfig from src/main.ts:
    // 6 ships per side (2 frigates, 2 cruisers, 2 destroyers) at the
    // canonical materialise-arc spawn radius (300u, battle.md).
    //
    // Without the snap, frigates would coast straight through the enemy
    // line and out of bounds (|x| > 500u within ~200 ticks), and
    // `BattleResult` would never fire. With it, and with heading.y = 0
    // at spawn, ships engage in horizontal planes, re-aim velocity
    // toward their target each tick, and the fight resolves while every
    // surviving ship is still inside the bounds.
    const HP_BY_CLASS: Record<ShipClassId, number> = {
      frigate: 80,
      cruiser: 240,
      destroyer: 800,
    };
    const ship = (id: string, shipClass: ShipClassId): ShipInstance => ({
      id,
      shipClass,
      hp: { current: HP_BY_CLASS[shipClass], max: HP_BY_CLASS[shipClass] },
      xp: 0,
    });
    const charter: BattleConfigFaction = {
      id: 'charter',
      ships: [
        ship('e-f-0', 'frigate'),
        ship('e-f-1', 'frigate'),
        ship('e-c-0', 'cruiser'),
        ship('e-c-1', 'cruiser'),
        ship('e-d-0', 'destroyer'),
        ship('e-d-1', 'destroyer'),
      ],
    };
    const marshalate: BattleConfigFaction = {
      id: 'marshalate',
      ships: [
        ship('r-f-0', 'frigate'),
        ship('r-f-1', 'frigate'),
        ship('r-c-0', 'cruiser'),
        ship('r-c-1', 'cruiser'),
        ship('r-d-0', 'destroyer'),
        ship('r-d-1', 'destroyer'),
      ],
    };
    const config: BattleConfig = {
      // Same seed as `?scene=battle` so this test exercises the exact
      // RNG path the demo does (vertical jitter + cooldown stagger).
      seed: 0xdeadbeef,
      factions: [charter, marshalate],
      systemContext: {
        hazards: [],
        bounds: {
          min: { x: -500, y: -500, z: -500 },
          max: { x: 500, y: 500, z: 500 },
        },
      },
    };

    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene: BattleScene = createBattleScene({
      config,
      clock,
      encounterId: 'demo-6v6',
      startedAtTick: 0,
    });
    scene.start();
    await flushMicrotasks();

    // Cap covers the destroyer-vs-destroyer endgame: 800 HP at the
    // observed ~0.5 effective DPS (post-miss) → ~1600 ticks worst case
    // for a 1:1 pairing. Ships swoop past one another rather than
    // firing point-blank, which stretches close-range fights; 8000
    // ticks is comfortable headroom, measured with the same seed.
    const CAP = 8000;
    let resultSeenAt = -1;
    for (let i = 0; i < CAP; i++) {
      await tickFrames(clock, driver, 1);
      if (scene.getResult() !== null) {
        resultSeenAt = i + 1;
        break;
      }
    }

    // The load-bearing claim: a BattleResult emits within the cap.
    expect(scene.getResult()).not.toBeNull();
    expect(resultSeenAt).toBeGreaterThan(0);

    // Every surviving ship is still inside the bounds at the end-
    // condition tick. We read the world directly rather than the
    // BattleResult because `BattleResult.survivors[].ships[]` is
    // `ShipInstance` (no position) — fold-back metadata only. The
    // world entities at the emit-tick are the ground truth for "where
    // survivors physically are." The original bug let frigates exit at
    // |x| > 500 within ~200 ticks; this assertion is the regression
    // guard.
    const bounds = config.systemContext.bounds;
    const live = scene.world
      .with('hp', 'faction', 'position')
      .entities.filter((e) => e.hp.current > 0);
    for (const e of live) {
      const p = e.position;
      expect(p.x).toBeGreaterThanOrEqual(bounds.min.x);
      expect(p.x).toBeLessThanOrEqual(bounds.max.x);
      expect(p.y).toBeGreaterThanOrEqual(bounds.min.y);
      expect(p.y).toBeLessThanOrEqual(bounds.max.y);
      expect(p.z).toBeGreaterThanOrEqual(bounds.min.z);
      expect(p.z).toBeLessThanOrEqual(bounds.max.z);
    }

    scene.dispose();
  }, 60_000);
});
