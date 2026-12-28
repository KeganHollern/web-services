// @vitest-environment node
//
// Battle integration scenario.
//
// Exercises the cross-system seam end-to-end: targeting + movement + the
// 1-peer LoopbackPeer Session that gates them. Complements the per-module
// suites (battle/__tests__/scene.test.ts, battle/systems/__tests__/...) by
// asserting the integration-level guarantees:
//
//   - 100 ships split into 2 factions (50 + 50), each entity carrying a Target.
//   - Drive 100 sim ticks via the BattleScene's Session — never a direct
//     `targetingSystem(...)` / `movementSystem(...)` call.
//   - Assert ships moved, every ship acquired a target, and at least one
//     ship's heading actually rotated during the run (proves the targeting
//     → rotation path is live, not just the initial-spawn heading echoing).
//   - Run the same scenario twice and assert bit-identical positions and
//     headings.

import { describe, expect, test } from 'vitest';

import { createBattleScene, type BattleScene } from '@battle/scene';
import { createClock, type Clock } from '@core/clock';
import type {
  BattleConfig,
  BattleConfigFaction,
  BattleResult,
  FactionId,
  ShipClassId,
  ShipInstance,
} from '@core/types';

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const SHIPS_PER_FACTION = 50;
const TICK_COUNT = 100;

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

const HP_BY_CLASS: Record<ShipClassId, number> = {
  frigate: 80,
  cruiser: 240,
  destroyer: 800,
};

function ship(id: string, shipClass: ShipClassId): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: HP_BY_CLASS[shipClass], max: HP_BY_CLASS[shipClass] },
    xp: 0,
  };
}

function makeFaction(id: FactionId, prefix: string): BattleConfigFaction {
  const ships: ShipInstance[] = [];
  for (let i = 0; i < SHIPS_PER_FACTION; i++) {
    const cls: ShipClassId = i % 3 === 0 ? 'frigate' : i % 3 === 1 ? 'cruiser' : 'destroyer';
    const idStr = `${prefix}-${i.toString().padStart(3, '0')}`;
    ships.push(ship(idStr, cls));
  }
  return { id, ships };
}

const integrationConfig: BattleConfig = {
  seed: 0xc0ffee,
  factions: [makeFaction('charter', 'e'), makeFaction('marshalate', 'r')],
  systemContext: {
    hazards: [],
    bounds: {
      min: { x: -500, y: -500, z: -500 },
      max: { x: 500, y: 500, z: 500 },
    },
  },
};

type EntitySnapshot = {
  // Miniplex entity id — stable across snapshots of the same scene, so the
  // post-tick `final` snapshot can be matched back to the pre-tick
  // `initial` snapshot by id (combat may remove ships, so `final[i]` and
  // `initial[i]` need not be the same ship).
  entityId: number;
  factionId: FactionId;
  position: { x: number; y: number; z: number };
  heading: { x: number; y: number; z: number };
  targetEntityId: number | null;
};

function snapshotEntities(scene: BattleScene): EntitySnapshot[] {
  return scene.world
    .with('position', 'heading', 'target', 'faction')
    .entities.slice()
    .sort((a, b) => {
      const idA = scene.world.id(a) ?? 0;
      const idB = scene.world.id(b) ?? 0;
      return idA - idB;
    })
    .map((e) => ({
      entityId: scene.world.id(e) ?? -1,
      factionId: e.faction.id,
      position: { ...e.position },
      heading: { ...e.heading },
      targetEntityId: e.target.entityId,
    }));
}

async function runScenario(
  config: BattleConfig,
  ticks: number,
): Promise<{ initial: EntitySnapshot[]; final: EntitySnapshot[] }> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({ config, clock });
  const initial = snapshotEntities(scene);
  scene.start();
  await flushMicrotasks();
  await tickFrames(clock, driver, ticks);
  const final = snapshotEntities(scene);
  scene.dispose();
  return { initial, final };
}

describe('100 ships ↔ targeting ↔ movement ↔ Session', () => {
  test('two factions of 50 ships each materialise with the full v1 component set', async () => {
    const { initial } = await runScenario(integrationConfig, 0);
    expect(initial).toHaveLength(SHIPS_PER_FACTION * 2);
    const charterShips = initial.filter((s) => s.factionId === 'charter');
    const marshalate = initial.filter((s) => s.factionId === 'marshalate');
    expect(charterShips).toHaveLength(SHIPS_PER_FACTION);
    expect(marshalate).toHaveLength(SHIPS_PER_FACTION);
    // Every ship carries a Target component (entityId starts null per spawn).
    for (const s of initial) {
      expect(s.targetEntityId).toBeNull();
    }
  });

  test('after 100 ticks every ship has acquired a live enemy target', async () => {
    const { final } = await runScenario(integrationConfig, TICK_COUNT);
    for (const s of final) {
      expect(s.targetEntityId).not.toBeNull();
    }
  });

  test('every ship has moved over 100 ticks (movementSystem ran through the gate)', async () => {
    // Combat may remove some ships before the final snapshot is taken.
    // Match by entityId so dead ships drop out cleanly and we only
    // compare survivors against their own materialise state.
    const { initial, final } = await runScenario(integrationConfig, TICK_COUNT);
    expect(final.length).toBeGreaterThan(0);
    expect(final.length).toBeLessThanOrEqual(initial.length);
    const initialById = new Map(initial.map((s) => [s.entityId, s]));
    for (const b of final) {
      const a = initialById.get(b.entityId);
      expect(a).toBeDefined();
      const dx = b.position.x - a!.position.x;
      const dy = b.position.y - a!.position.y;
      const dz = b.position.z - a!.position.z;
      const moved = dx * dx + dy * dy + dz * dz;
      expect(moved).toBeGreaterThan(0);
    }
  });

  test('at least one ship rotated its heading toward a tracked target', async () => {
    // Spawn places charter on +x side facing -x and marshalate on -x side facing
    // +x — initial headings already point roughly at the opposing arc, so
    // most rotations are small. Once ships pass each other (no collision in
    // v1, battle.md), the nearest enemy flips behind them and the targeting →
    // rotation path produces a measurable delta. Asserting at least one survivor
    // rotated by more than a few ULPs proves the cross-system path is live, not
    // that every ship rotates a lot.
    //
    // Survivors-only matching by entityId (ships removed mid-run by the damage
    // step won't appear in `final`).
    const { initial, final } = await runScenario(integrationConfig, TICK_COUNT);
    const initialById = new Map(initial.map((s) => [s.entityId, s.heading]));
    let maxDelta = 0;
    for (const b of final) {
      const a = initialById.get(b.entityId);
      if (a === undefined) continue;
      // 1 - dot of two unit vectors is in [0, 2]; > ~1e-6 means a rotation
      // beyond rounding noise.
      const dot = a.x * b.heading.x + a.y * b.heading.y + a.z * b.heading.z;
      const delta = 1 - dot;
      if (delta > maxDelta) maxDelta = delta;
    }
    expect(maxDelta).toBeGreaterThan(1e-6);
  });

  test('two runs of the same scenario produce bit-identical final positions and headings', async () => {
    const a = await runScenario(integrationConfig, TICK_COUNT);
    const b = await runScenario(integrationConfig, TICK_COUNT);
    expect(a.final).toEqual(b.final);
  });

  test('runs in Node with no DOM globals (sim is headless-capable)', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });
});

// All-frigate variant — exercises the worst-case engagement pairing. Every
// frigate pair spawns at y=0 and can close to projectile range, so the
// battle reaches `side-wiped` (or `mutual-destruction`) within the budget.
function makeFrigateFaction(id: FactionId, prefix: string, count: number): BattleConfigFaction {
  const ships: ShipInstance[] = [];
  for (let i = 0; i < count; i++) {
    const idStr = `${prefix}-${i.toString().padStart(3, '0')}`;
    ships.push(ship(idStr, 'frigate'));
  }
  return { id, ships };
}

const allFrigateConfig: BattleConfig = {
  seed: 0xf16a7e,
  factions: [makeFrigateFaction('charter', 'ef', 8), makeFrigateFaction('marshalate', 'rf', 8)],
  systemContext: {
    hazards: [],
    bounds: {
      min: { x: -500, y: -500, z: -500 },
      max: { x: 500, y: 500, z: 500 },
    },
  },
};

// Frigate kinematics (with combatSpeedMultiplier = 0.5): effective
// maxSpeed 1.35 u/tick, range 200, effective baseCooldown 30. Anchor
// separation 600u; ships close ~2.7 u/tick combined → in range after ~150
// ticks. Damage races + occasional fly-past-and-turn-around sequences can
// stretch the active phase. The dogfight bank (`dogfightOrbitBias` in
// `core/balance.ts`) further lengthens close-range engagements as ships
// swoop past one another rather than firing point-blank, so the budget is
// sized to 5000 ticks. A regression below this floor usually means the
// speed multiplier, weapon cooldown, or orbit-bias values in
// `core/balance.ts` changed in a way that breaks closure.
const ALL_FRIGATE_TICK_BUDGET = 5000;

async function runUntilResolution(
  config: BattleConfig,
  capTicks: number,
): Promise<{ result: BattleResult | null; tick: number }> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({
    config,
    clock,
    encounterId: 'all-frigate-integration',
    startedAtTick: 0,
  });
  scene.start();
  await flushMicrotasks();
  for (let i = 0; i < capTicks; i++) {
    await tickFrames(clock, driver, 1);
    if (scene.getResult() !== null) {
      const out = { result: scene.getResult(), tick: scene.getCurrentTick() };
      scene.dispose();
      return out;
    }
  }
  const out = { result: scene.getResult(), tick: scene.getCurrentTick() };
  scene.dispose();
  return out;
}

describe('all-frigate engagement floor', () => {
  test('all-frigate config resolves within tick budget', async () => {
    const { result, tick } = await runUntilResolution(allFrigateConfig, ALL_FRIGATE_TICK_BUDGET);
    expect(
      result,
      `all-frigate battle did not emit BattleResult within ${ALL_FRIGATE_TICK_BUDGET} ticks (last tick ${tick}). ` +
        `Combat is planar at y=0, so frigate pairs cannot be y-separated; ` +
        `a regression here usually means the effective speed multiplier or weapon ` +
        `cooldown derivation in core/balance.ts has changed in a way that breaks closure.`,
    ).not.toBeNull();
    expect(['side-wiped', 'mutual-destruction']).toContain(result!.outcome);
  }, 30_000);
});
