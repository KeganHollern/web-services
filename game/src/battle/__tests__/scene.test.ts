// @vitest-environment node
//
// `BattleScene` headless determinism + Session-seam exercise. Spawns 50
// ships per faction, ticks the world 100 times through a Session, and
// asserts the same positions across two runs.
//
// The test wraps the BattleScene in its 1-peer LoopbackPeer Session, drives
// 100 sim ticks via a fake-driven Clock (no real wall-clock; same harness
// pattern as src/session/__tests__/session.test.ts so the seam is not just
// "constructed" but actually flowing packets through Scheduler.tryAdvance),
// snapshots every ship's final position, and re-runs the same scenario from
// scratch to assert bit-identical output.
//
// What this test does NOT cover:
//   - Combat / damage / projectile motion (systems/__tests__).
//   - Spectator camera / render path (it has its own suite).
//   - Reinforcement spawn (battle.md).
//   - The lil-gui debug-spawn button under sim load — that path is covered
//     by the dedicated `spawnRandomShips determinism` block below.

import { describe, expect, test } from 'vitest';

import { createClock, type Clock, SIM_TICK_HZ } from '@core/clock';
import type {
  BattleConfig,
  BattleConfigFaction,
  FactionId,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { createBattleScene, type BattleScene } from '../scene';

// 100 Hz test clock → dt = 10 ms exactly representable in IEEE 754. Keeps
// short-N tests free of cumulative-rounding flakes per the comment in
// src/session/__tests__/session.test.ts.
const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const SHIP_COUNT_PER_FACTION = 50;
// Role-based steering (capital firing line + frigate strafing runs) opens
// engagements at weapon range rather than charging to point-blank, so the
// first kill in a 50-v-50 lands ~200+ ticks in. 400 ticks gives
// comfortable margin for the "a ship has died AND survivors moved"
// assertion below.
const TICK_COUNT = 400;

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
  // Engage the rAF loop on first call so the captured `pending` is the
  // Clock's `frame`.
  if (!clock.isRunning()) {
    clock.start();
    await flushMicrotasks();
  }
  for (let i = 0; i < n; i++) {
    driver.advance(TEST_DT_MS);
    driver.fire();
    // Drain microtasks so loopback `send` deliveries land in the
    // Scheduler's buffer before the next simCb runs.
    await flushMicrotasks();
  }
}

function ship(id: string, shipClass: ShipClassId): ShipInstance {
  const hpByClass: Record<ShipClassId, number> = {
    frigate: 80,
    cruiser: 240,
    destroyer: 800,
  };
  return {
    id,
    shipClass,
    hp: { current: hpByClass[shipClass], max: hpByClass[shipClass] },
    xp: 0,
  };
}

// 50 ships per faction = 100 ships total; mix of classes so both the
// per-class clamp branches in `movementSystem` and the
// nearest-enemy-by-class scan in `targetingSystem` get exercised.
function makeFaction(id: FactionId, prefix: string): BattleConfigFaction {
  const ships: ShipInstance[] = [];
  for (let i = 0; i < SHIP_COUNT_PER_FACTION; i++) {
    // ID prefix locks the sort order across runs and keeps ids unique.
    // The class rotation (frigate / cruiser / destroyer) walks the
    // 50-ship arc through every per-class kinematics value.
    const cls: ShipClassId = i % 3 === 0 ? 'frigate' : i % 3 === 1 ? 'cruiser' : 'destroyer';
    const idStr = `${prefix}-${i.toString().padStart(3, '0')}`;
    ships.push(ship(idStr, cls));
  }
  return { id, ships };
}

const sampleConfig: BattleConfig = {
  seed: 0xdeadbeef,
  factions: [makeFaction('charter', 'e'), makeFaction('marshalate', 'r')],
  systemContext: {
    hazards: [],
    bounds: {
      min: { x: -500, y: -500, z: -500 },
      max: { x: 500, y: 500, z: 500 },
    },
  },
};

type PositionSnapshot = ReadonlyArray<{
  factionId: FactionId;
  position: { x: number; y: number; z: number };
  heading: { x: number; y: number; z: number };
}>;

function snapshotPositions(scene: BattleScene): PositionSnapshot {
  const ships = scene.world
    .with('position', 'faction', 'heading')
    .entities.slice()
    .sort((a, b) => {
      const idA = scene.world.id(a) ?? 0;
      const idB = scene.world.id(b) ?? 0;
      return idA - idB;
    });
  return ships.map((s) => ({
    factionId: s.faction.id,
    position: { ...s.position },
    heading: { ...s.heading },
  }));
}

async function runScenario(config: BattleConfig, ticks: number): Promise<PositionSnapshot> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({ config, clock });
  scene.start();
  await flushMicrotasks();
  await tickFrames(clock, driver, ticks);
  const snap = snapshotPositions(scene);
  scene.dispose();
  return snap;
}

describe('battle/scene — Session-driven sim', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('materialises every ship in the BattleConfig at construction', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({ config: sampleConfig, clock });
    expect(scene.world.size).toBe(SHIP_COUNT_PER_FACTION * 2);
    scene.dispose();
  });

  test('100-tick run produces bit-identical positions across two runs', async () => {
    const a = await runScenario(sampleConfig, TICK_COUNT);
    const b = await runScenario(sampleConfig, TICK_COUNT);
    expect(a).toEqual(b);
    // Combat is active: front-line frigates close to range and start
    // trading damage well before tick 100, so the snapshot is the
    // *survivors*, not the full materialise count: at least one ship is
    // still standing, but some attrition is expected. Determinism is the
    // load-bearing claim — the `expect(a).toEqual(b)` above already
    // proves bit-identical survivors across runs.
    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThanOrEqual(SHIP_COUNT_PER_FACTION * 2);
    expect(a[0]?.position.x).not.toBe(0);
  });

  test('materialised positions are seed-independent at spawn time', async () => {
    // Combat is locked to y=0 so the vertical-jitter RNG draw is gone.
    // With (x, z) pinned by ShipInstance.id + faction-arc order and y
    // pinned to 0, two seeds produce identical spawn positions. The seed
    // still drives the cooldown-stagger hash and runtime RNG streams
    // (reinforcement jitter on the spawn face); this test pins the
    // *spawn-position* surface only.
    const a = await runScenario({ ...sampleConfig, seed: 1 }, 0);
    const b = await runScenario({ ...sampleConfig, seed: 2 }, 0);
    const posA = a.map((s) => s.position);
    const posB = b.map((s) => s.position);
    expect(posA).toEqual(posB);
  });

  test('factions are placed on opposite sides of a 300-unit-radius circle', async () => {
    // battle.md — for v1's N=2, faction 0 sits at (300, 0, 0) (modulo
    // vertical jitter), faction 1 at (-300, 0, 0). A frigate at (300,
    // ~0, 0) is ~600 units from a frigate at (-300, ~0, 0).
    const snap = await runScenario(sampleConfig, 0);
    const charterFront = snap.find((s) => s.factionId === 'charter');
    const marshalateFront = snap.find((s) => s.factionId === 'marshalate');
    expect(charterFront).toBeDefined();
    expect(marshalateFront).toBeDefined();
    // Anchor angles: faction-id ascending → 'charter' at 0°, 'marshalate' at 180°.
    // The first-by-entityId ship of each faction is the middle of the arc.
    const em = charterFront!.position;
    const re = marshalateFront!.position;
    // Distance between any charter and any marshalate ship is ≥ ~600 - 2·300·sin(60°) ~= ~80
    // and ≤ ~600 (anchor-to-anchor). Tighter bound: charter xs are
    // positive on average, marshalate xs negative.
    const charterXs = snap.filter((s) => s.factionId === 'charter').map((s) => s.position.x);
    const marshalateXs = snap.filter((s) => s.factionId === 'marshalate').map((s) => s.position.x);
    const charterXMean = charterXs.reduce((acc, x) => acc + x, 0) / charterXs.length;
    const marshalateXMean = marshalateXs.reduce((acc, x) => acc + x, 0) / marshalateXs.length;
    expect(charterXMean).toBeGreaterThan(0);
    expect(marshalateXMean).toBeLessThan(0);
    // y stays within a frigate's hull radius. Otherwise two frigates
    // could fly past each other forever without a hit.
    expect(em.y).toBeGreaterThanOrEqual(-3);
    expect(em.y).toBeLessThanOrEqual(3);
    expect(re.y).toBeGreaterThanOrEqual(-3);
    expect(re.y).toBeLessThanOrEqual(3);
  });

  test('initial heading is xz-plane and points at battle origin (within 1e-9)', async () => {
    const snap = await runScenario(sampleConfig, 0);
    for (const s of snap) {
      // Per battle.md, heading is the xz-plane direction toward origin:
      // `heading.y = 0` always and the xz projection equals
      // `normalize(-position.xz)`. Yaw-only rotation preserves
      // `heading.y`, so a non-zero `heading.y` at spawn would drift
      // `velocity.y` out of plane forever.
      const px = s.position.x;
      const pz = s.position.z;
      const hx = s.heading.x;
      const hy = s.heading.y;
      const hz = s.heading.z;
      // Heading.y is exactly zero (set by spawn.ts), not approximately.
      expect(hy).toBe(0);
      // Heading is unit length across xz.
      const headingMag = Math.sqrt(hx * hx + hz * hz);
      expect(headingMag).toBeCloseTo(1, 9);
      // dot(heading.xz, normalize(-position.xz)) = 1 → heading faces
      // origin's xz projection.
      const posXzMag = Math.sqrt(px * px + pz * pz);
      const dot = (hx * -px + hz * -pz) / posXzMag;
      expect(dot).toBeCloseTo(1, 9);
    }
  });

  test('sim advances under the Session gate (positions change after N ticks)', async () => {
    const snap0 = await runScenario(sampleConfig, 0);
    const snap100 = await runScenario(sampleConfig, TICK_COUNT);
    // Combat is on, so two outcomes prove the sim advanced:
    //   (a) at least one ship died (snap100.length < snap0.length), OR
    //   (b) every survivor's position differs from any materialise
    //       position in snap0 (movement integrated forward).
    // We assert BOTH: deaths prove ProjectileSystem ran end-to-end,
    // movement of survivors proves MovementSystem ran on every tick.
    expect(snap100.length).toBeLessThan(snap0.length);
    const positionsAtMaterialise = new Set(
      snap0.map((s) => `${s.position.x},${s.position.y},${s.position.z}`),
    );
    const movedSurvivors = snap100.filter(
      (s) => !positionsAtMaterialise.has(`${s.position.x},${s.position.y},${s.position.z}`),
    );
    expect(movedSurvivors.length).toBe(snap100.length);
  });
});

describe('battle/scene — render attachment', () => {
  test('renderRoot is null in headless mode (default)', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({ config: sampleConfig, clock });
    expect(scene.renderRoot).toBeNull();
    scene.dispose();
  });

  test('renderUpdate is a no-op in headless mode', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({ config: sampleConfig, clock });
    // Calling renderUpdate without a camera mock should not throw — the
    // headless branch never touches the camera arg.
    expect(() => scene.renderUpdate({} as never)).not.toThrow();
    scene.dispose();
  });
});

describe('battle/scene — spawnRandomShips determinism', () => {
  test('two scenes with the same battleSeed spawn identical debug ships', () => {
    const driverA = createFakeDriver();
    const clockA = createClock({ ...driverA.deps, tickHz: TEST_TICK_HZ });
    const sceneA = createBattleScene({
      config: { ...sampleConfig, factions: [] },
      clock: clockA,
    });
    sceneA.spawnRandomShips(20);

    const driverB = createFakeDriver();
    const clockB = createClock({ ...driverB.deps, tickHz: TEST_TICK_HZ });
    const sceneB = createBattleScene({
      config: { ...sampleConfig, factions: [] },
      clock: clockB,
    });
    sceneB.spawnRandomShips(20);

    const positionsA = sceneA.world.with('position').entities.map((e) => ({ ...e.position }));
    const positionsB = sceneB.world.with('position').entities.map((e) => ({ ...e.position }));
    expect(positionsA).toEqual(positionsB);
    expect(positionsA.length).toBe(20);

    sceneA.dispose();
    sceneB.dispose();
  });

  test('ships spawn inside BattleConfig.systemContext.bounds (xz) and on the y=0 plane', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: { ...sampleConfig, factions: [] },
      clock,
    });
    scene.spawnRandomShips(50);
    const bounds = sampleConfig.systemContext.bounds;
    // Combat is locked to y=0; debug spawn shares that plane with the
    // canonical materialise path. xz scatter is unchanged (debug button
    // intentionally spreads across the arena).
    for (const e of scene.world.with('position').entities) {
      expect(e.position.x).toBeGreaterThanOrEqual(bounds.min.x);
      expect(e.position.x).toBeLessThanOrEqual(bounds.max.x);
      expect(e.position.y).toBe(0);
      expect(e.position.z).toBeGreaterThanOrEqual(bounds.min.z);
      expect(e.position.z).toBeLessThanOrEqual(bounds.max.z);
    }
    scene.dispose();
  });
});

describe('battle/scene — Session lifecycle', () => {
  test('start is idempotent', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({ config: sampleConfig, clock });
    expect(() => {
      scene.start();
      scene.start();
    }).not.toThrow();
    scene.dispose();
  });

  test('stop unsubscribes the simCallback from the clock', async () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({ config: sampleConfig, clock });
    scene.start();
    await flushMicrotasks();
    await tickFrames(clock, driver, 5);
    const tickAfterFive = scene.getCurrentTick();
    scene.stop();
    await tickFrames(clock, driver, 5);
    // After stop the simCb is detached; getCurrentTick should not advance.
    expect(scene.getCurrentTick()).toBe(tickAfterFive);
  });

  // SIM_TICK_HZ existing import is just to surface it — the canonical
  // 30 Hz configuration is exercised by clock.test.ts and session.test.ts;
  // BattleScene is generic over tick rate.
  test('SIM_TICK_HZ is the canonical 30 Hz', () => {
    expect(SIM_TICK_HZ).toBe(30);
  });
});
