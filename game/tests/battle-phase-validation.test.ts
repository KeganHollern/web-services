// @vitest-environment node
//
// Broader checks and a stress test on top of
// `tests/battle-determinism.test.ts`:
//
//   1. Headless: `BattleConfig` with 2 factions × 5 ships → run to
//      `BattleResult` → assert side-wiped, `durationTicks > 0`, every
//      survivor entry's `factionId` is a participant, every survivor
//      ship's `hp` is consistent (`0 < current <= max`).
//   2. Stress: `BattleConfig` with 2 factions × 50 ships → completes
//      within bounded ticks (no infinite loop), determinism is preserved
//      across two runs (deep-equal `BattleResult`).
//   3. Per-tick state hash equality across two runs of the same config.
//   4. Dispose path: `BattleScene` with `attachRender: true` materialises
//      InstancedMeshes on first `renderUpdate`, then `scene.dispose()`
//      drops every InstancedMesh from the scene graph and fires their
//      `dispose` events (the seam WebGLRenderer's WebGLAttributes layer
//      hooks to free the GPU instance buffer). Loader-cached source
//      geometries / materials are NOT touched by `BattleScene.dispose` —
//      that is the loader's job.
//   5. `BattleConfig.seed` doesn't move the starting positions: two
//      scenes yield bit-identical positions at materialise time.
//   6. The v1 `BattleOutcome` emit set is exactly
//      `{'side-wiped', 'mutual-destruction'}`. `'retreat'` is plumbed in
//      the union (`core/types.ts`) but never set in v1 (battle.md).
//
// Coverage relationship to `tests/battle-determinism.test.ts`:
//   - That suite covers determinism of headless 5v5 / 50v50 / 6v6
//     scenarios with hand-positioned ships at engagement range. This one
//     adds: end-to-end shape assertions on the `BattleResult` (hp
//     consistency, survivor faction membership, winning-side check), the
//     canonical `materializeBattle` arc spawn (which that suite
//     bypasses), and the BattleScene-level dispose check.
//   - The end-to-end run scenarios continue to use the empty-participants
//     `factions: [{ id, ships: [] }, ...]` pattern paired with hand
//     `addShipEntity` injection at engagement range, so the battle ends
//     soon. The BattleConfig-drives-spawn check for the canonical arc is
//     exercised in its own block (no end-condition coupling).

import { describe, expect, test } from 'vitest';
import { Group, InstancedMesh, PerspectiveCamera } from 'three';

import { registerAllAssets } from '@assets/index';
import { clearAssetRegistry } from '@assets/registry';
import { createBattleScene, type BattleScene } from '@battle/scene';
import { addShipEntity } from '@battle/spawn';
import { createClock, type Clock } from '@core/clock';
import type {
  BattleConfig,
  BattleResult,
  FactionId,
  ShipClassId,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';
import { disposeAll as loaderDisposeAll, getLoaderCacheSize } from '@render/loader';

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

// --- Scenario builders ---------------------------------------------------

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

function emptyParticipantsConfig(seed: number, participants: readonly FactionId[]): BattleConfig {
  return {
    seed,
    factions: participants.map((id) => ({ id, ships: [] })),
    systemContext: {
      hazards: [],
      bounds: {
        min: { x: -500, y: -500, z: -500 },
        max: { x: 500, y: 500, z: 500 },
      },
    },
  };
}

function canonicalConfig(opts: { seed: number; shipsPerSide: number }): BattleConfig {
  const charter: ShipInstance[] = [];
  const marshalate: ShipInstance[] = [];
  for (let i = 0; i < opts.shipsPerSide; i++) {
    charter.push(ship(`e-${i.toString().padStart(3, '0')}`, 'frigate'));
    marshalate.push(ship(`r-${i.toString().padStart(3, '0')}`, 'frigate'));
  }
  return {
    seed: opts.seed,
    factions: [
      { id: 'charter', ships: charter },
      { id: 'marshalate', ships: marshalate },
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

function injectShip(
  scene: BattleScene,
  args: {
    factionId: FactionId;
    shipClass: ShipClassId;
    position: { x: number; y: number; z: number };
    heading: { x: number; y: number; z: number };
    hpCurrent?: number;
    shipInstanceId: ShipInstanceId;
    shipInstanceXp?: number;
    initialCooldownTicks?: number;
  },
): void {
  const max = HP_BY_CLASS[args.shipClass];
  addShipEntity(scene.world, {
    factionId: args.factionId,
    shipClass: args.shipClass,
    position: args.position,
    heading: args.heading,
    velocity: { x: 0, y: 0, z: 0 },
    hp: { current: args.hpCurrent ?? max, max },
    shipInstanceId: args.shipInstanceId,
    shipInstanceXp: args.shipInstanceXp ?? 0,
    initialCooldownTicks: args.initialCooldownTicks ?? 0,
  });
}

// 5-vs-5 frigates at point-blank in two facing rows. Charter on the -x
// side at full HP; marshalate on the +x side at 70 HP each — the asymmetry
// guarantees a `'side-wiped'` outcome with charter as the surviving
// faction, which is more diagnostic than `'mutual-destruction'` for the
// "survivors are all from the winning faction" assertion below. Mirrors
// the setup `tests/battle-determinism.test.ts` uses for its 5v5
// determinism block.
function setupFiveVsFive(scene: BattleScene): void {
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
      hpCurrent: 70,
      shipInstanceId: `r-${i}`,
    });
  }
}

// 50-vs-50 frigates in two facing columns — the same pattern as the
// stress check in battle-determinism.test.ts.
function setupFiftyVsFifty(scene: BattleScene): void {
  for (let i = 0; i < 50; i++) {
    const z = i * 5;
    injectShip(scene, {
      factionId: 'charter',
      shipClass: 'frigate',
      position: { x: -50, y: 0, z },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: `e-${i.toString().padStart(3, '0')}`,
    });
    injectShip(scene, {
      factionId: 'marshalate',
      shipClass: 'frigate',
      position: { x: 50, y: 0, z },
      heading: { x: -1, y: 0, z: 0 },
      shipInstanceId: `r-${i.toString().padStart(3, '0')}`,
    });
  }
}

type RunOutcome = {
  result: BattleResult | null;
  finalTick: number;
  // The in-scene tick value (`scene.getCurrentTick()`) at the moment the
  // BattleResult was first observed, or `-1` if it never fired. This is
  // the value `BattleResult.durationTicks` is computed from inside the
  // scene (`tick - startedAtTick`, scene.ts:350).
  resultTick: number;
  scene: BattleScene;
};

async function runScenario(
  config: BattleConfig,
  setup: (scene: BattleScene) => void,
  capTicks: number,
  encounterId: string,
): Promise<RunOutcome> {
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
  let resultTick = -1;
  let driven = 0;
  while (driven < capTicks) {
    await tickFrames(clock, driver, 1);
    driven += 1;
    if (resultTick < 0 && scene.getResult() !== null) {
      // `getCurrentTick()` returns the last `tick` value `onTick` saw —
      // the same value `durationTicks = tick - startedAtTick` was
      // computed against (scene.ts:350).
      resultTick = scene.getCurrentTick();
      break;
    }
  }
  const result = scene.getResult();
  const finalTick = scene.getCurrentTick();
  return { result, finalTick, resultTick, scene };
}

// --- 1. End-to-end 2 × 5 frigates → BattleResult ------------------------

describe('2 × 5 frigates run to a deterministic BattleResult', () => {
  test('outcome is side-wiped, durationTicks > 0, survivors all from winning faction with consistent HP', async () => {
    const cfg = emptyParticipantsConfig(0xa5a505, ['charter', 'marshalate']);
    const a = await runScenario(cfg, setupFiveVsFive, 1500, 'phase-5v5-a');
    expect(a.result).not.toBeNull();
    const result = a.result!;

    expect(result.outcome).toBe('side-wiped');
    expect(result.encounterId).toBe('phase-5v5-a');
    expect(result.durationTicks).toBeGreaterThan(0);
    expect(result.durationTicks).toBe(a.resultTick);

    // Both participant factions appear in survivors (battle.md).
    const factionIds = result.survivors.map((s) => s.factionId).sort();
    expect(factionIds).toEqual(['charter', 'marshalate']);

    // Charter was injected at full HP, marshalate at 70 HP — charter is the
    // engineered winner. Validate that exactly one side has survivors and
    // it's charter.
    const winners = result.survivors.filter((s) => s.ships.length > 0);
    const losers = result.survivors.filter((s) => s.ships.length === 0);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.factionId).toBe('charter');
    expect(losers[0]!.factionId).toBe('marshalate');

    // Every survivor ship is well-formed: id stable across the round-trip
    // (fleets.md), shipClass preserved, hp current ∈ (0, max], xp
    // incremented by exactly 1 (battle.md).
    for (const survivor of winners[0]!.ships) {
      expect(survivor.id).toMatch(/^e-\d$/);
      expect(survivor.shipClass).toBe('frigate');
      expect(survivor.hp.max).toBe(HP_BY_CLASS.frigate);
      expect(survivor.hp.current).toBeGreaterThan(0);
      expect(survivor.hp.current).toBeLessThanOrEqual(survivor.hp.max);
      expect(survivor.xp).toBe(1);
    }
    a.scene.dispose();
  });

  test('two independent runs of the same scenario produce deep-equal BattleResults', async () => {
    const cfg = emptyParticipantsConfig(0xa5a505, ['charter', 'marshalate']);
    const a = await runScenario(cfg, setupFiveVsFive, 1500, 'phase-5v5-a');
    const b = await runScenario(cfg, setupFiveVsFive, 1500, 'phase-5v5-a');
    expect(a.result).not.toBeNull();
    expect(b.result).not.toBeNull();
    expect(a.result).toEqual(b.result);
    expect(a.resultTick).toBe(b.resultTick);
    a.scene.dispose();
    b.scene.dispose();
  });
});

// --- 2. Stress: 2 × 50 frigates → bounded + deterministic ---------------

describe('2 × 50 frigates stress', () => {
  // Cap is well above the engineered ~150-tick wipe; if the cap is hit
  // the battle has not actually terminated and we'd be hiding an
  // infinite-loop regression. The cap is 2_000 because we only need to
  // assert the wipe happens; battle-determinism.test.ts stresses the
  // post-end no-op path at 5050 ticks.
  const CAP_TICKS = 2_000;

  test('50v50 completes within the bounded tick cap, no infinite loop', async () => {
    const cfg = emptyParticipantsConfig(0xfeed50, ['charter', 'marshalate']);
    const a = await runScenario(cfg, setupFiftyVsFifty, CAP_TICKS, 'phase-50v50-a');
    expect(a.result).not.toBeNull();
    expect(a.resultTick).toBeGreaterThan(0);
    // Strictly less than the cap — ensures the cap was not the thing
    // that ended the run.
    expect(a.resultTick).toBeLessThan(CAP_TICKS);
    expect(a.result!.durationTicks).toBe(a.resultTick);
    a.scene.dispose();
  }, 180_000);

  test('50v50 produces deep-equal BattleResult across two independent runs', async () => {
    const cfg = emptyParticipantsConfig(0xfeed50, ['charter', 'marshalate']);
    const a = await runScenario(cfg, setupFiftyVsFifty, CAP_TICKS, 'phase-50v50-a');
    const b = await runScenario(cfg, setupFiftyVsFifty, CAP_TICKS, 'phase-50v50-a');
    expect(a.result).not.toBeNull();
    expect(b.result).not.toBeNull();
    expect(a.result).toEqual(b.result);
    expect(a.resultTick).toBe(b.resultTick);
    a.scene.dispose();
    b.scene.dispose();
  }, 300_000);
});

// --- 3. Per-tick state hash equality (end-to-end) -----

describe('per-tick state hash identical across two runs of same config', () => {
  // `tests/battle-determinism.test.ts` has the full per-tick hash suite
  // (6v6 + 250 ticks + first-diverging-tick reporter). This block adds a
  // complementary check on the 5v5 side so the audit's "per-tick state
  // hash IDENTICAL across two runs" line is satisfied by an assertion in
  // this file too.
  test('snapshots of every entity on every tick are bit-identical between two runs', async () => {
    const TICKS = 200;
    const cfg = emptyParticipantsConfig(0xfade05, ['charter', 'marshalate']);

    async function captureHashes(): Promise<string[]> {
      const driver = createFakeDriver();
      const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
      const scene = createBattleScene({
        config: cfg,
        clock,
        encounterId: 'hash-5v5',
      });
      setupFiveVsFive(scene);
      scene.start();
      await flushMicrotasks();
      const hashes: string[] = [];
      for (let i = 0; i < TICKS; i++) {
        await tickFrames(clock, driver, 1);
        hashes.push(hashWorld(scene));
      }
      scene.dispose();
      return hashes;
    }

    const a = await captureHashes();
    const b = await captureHashes();
    expect(a).toHaveLength(TICKS);
    expect(b).toHaveLength(TICKS);

    // Find the first diverging tick if any — so a failure points at the
    // tick number rather than dumping a 200-string array.
    let diverged: number | null = null;
    for (let i = 0; i < TICKS; i++) {
      if (a[i] !== b[i]) {
        diverged = i;
        break;
      }
    }
    if (diverged !== null) {
      expect({ tick: diverged, runA: a[diverged] }).toEqual({
        tick: diverged,
        runA: b[diverged],
      });
    }
    expect(diverged).toBeNull();
  });
});

// Walks every entity (ships + projectiles) sorted by miniplex `world.id`
// and emits a single string covering every component field that
// participates in lockstep state. Mirrors `hashWorldState` in
// `tests/battle-determinism.test.ts`.
function hashWorld(scene: BattleScene): string {
  const world = scene.world;
  const all = world
    .with('position')
    .entities.slice()
    .sort((a, b) => {
      const idA = world.id(a) ?? 0;
      const idB = world.id(b) ?? 0;
      return idA - idB;
    });
  const parts: string[] = [];
  for (const e of all) {
    const id = world.id(e) ?? -1;
    parts.push(`#${id}`);
    parts.push(`p:${e.position!.x},${e.position!.y},${e.position!.z}`);
    if (e.velocity !== undefined) parts.push(`v:${e.velocity.x},${e.velocity.y},${e.velocity.z}`);
    if (e.heading !== undefined) parts.push(`h:${e.heading.x},${e.heading.y},${e.heading.z}`);
    if (e.hp !== undefined) parts.push(`hp:${e.hp.current}/${e.hp.max}`);
    if (e.faction !== undefined) parts.push(`f:${e.faction.id}`);
    if (e.target !== undefined) parts.push(`t:${e.target.entityId ?? 'null'}`);
    if (e.cooldown !== undefined) parts.push(`c:${e.cooldown.ticksRemaining}`);
    if (e.projectile !== undefined) {
      parts.push(
        `pr:${e.projectile.damage},${e.projectile.expiresAtTick},${e.projectile.targetEntityId},${e.projectile.ownerFaction}`,
      );
    }
    if (e.shipInstanceLink !== undefined) {
      parts.push(`sl:${e.shipInstanceLink.id},${e.shipInstanceLink.xp}`);
    }
  }
  return parts.join('|');
}

// --- 4. BattleConfig.seed drives canonical materialise RNG sub-streams --

describe('BattleConfig.seed and the starting positions', () => {
  // `materializeBattle` (battle/spawn.ts) places ships by faction, class
  // and `ShipInstance.id` alone, with no random numbers.

  test('same BattleConfig.seed produces bit-identical canonical spawn positions', () => {
    const driverA = createFakeDriver();
    const clockA = createClock({ ...driverA.deps, tickHz: TEST_TICK_HZ });
    const sceneA = createBattleScene({
      config: canonicalConfig({ seed: 0xab12cd, shipsPerSide: 5 }),
      clock: clockA,
    });
    const driverB = createFakeDriver();
    const clockB = createClock({ ...driverB.deps, tickHz: TEST_TICK_HZ });
    const sceneB = createBattleScene({
      config: canonicalConfig({ seed: 0xab12cd, shipsPerSide: 5 }),
      clock: clockB,
    });
    const positionsA = sceneA.world.with('position', 'faction').entities.map((e) => ({
      factionId: e.faction.id,
      x: e.position.x,
      y: e.position.y,
      z: e.position.z,
    }));
    const positionsB = sceneB.world.with('position', 'faction').entities.map((e) => ({
      factionId: e.faction.id,
      x: e.position.x,
      y: e.position.y,
      z: e.position.z,
    }));
    expect(positionsA).toEqual(positionsB);
    // Sanity: the materialise path actually ran — there are 5 ships per
    // faction, with the canonical 600u-anchor x-axis split.
    expect(positionsA.filter((p) => p.factionId === 'charter')).toHaveLength(5);
    expect(positionsA.filter((p) => p.factionId === 'marshalate')).toHaveLength(5);
    sceneA.dispose();
    sceneB.dispose();
  });

  test('different BattleConfig.seed produces the same spawn positions', () => {
    const driverA = createFakeDriver();
    const clockA = createClock({ ...driverA.deps, tickHz: TEST_TICK_HZ });
    const sceneA = createBattleScene({
      config: canonicalConfig({ seed: 1, shipsPerSide: 5 }),
      clock: clockA,
    });
    const driverB = createFakeDriver();
    const clockB = createClock({ ...driverB.deps, tickHz: TEST_TICK_HZ });
    const sceneB = createBattleScene({
      config: canonicalConfig({ seed: 2, shipsPerSide: 5 }),
      clock: clockB,
    });
    // Two seeds produce identical spawn positions. The seed only
    // decides where reinforcements appear on their edge.
    const posA = sceneA.world.with('position').entities.map((e) => ({ ...e.position }));
    const posB = sceneB.world.with('position').entities.map((e) => ({ ...e.position }));
    expect(posA).toEqual(posB);
    sceneA.dispose();
    sceneB.dispose();
  });

  test('canonical materialise wires Weapon, Cooldown, hullRadius onto every ship entity', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: canonicalConfig({ seed: 0x1234, shipsPerSide: 3 }),
      clock,
    });
    const ships = scene.world.with(
      'position',
      'faction',
      'hp',
      'weapon',
      'cooldown',
      'hullRadius',
      'renderable',
      'target',
    ).entities;
    // 2 factions × 3 ships per side = 6 ship entities.
    expect(ships).toHaveLength(6);
    for (const e of ships) {
      // Weapon stats land from core/balance.ts via spawn.ts.
      expect(e.weapon.damage).toBeGreaterThan(0);
      expect(e.weapon.range).toBeGreaterThan(0);
      expect(e.weapon.baseCooldownTicks).toBeGreaterThan(0);
      expect(e.weapon.projectileSpeed).toBeGreaterThan(0);
      expect(e.weapon.projectileLifetimeTicks).toBeGreaterThan(0);
      // Cooldown stagger from FNV-1a hash (battle.md) lands in [0,
      // baseCooldownTicks).
      expect(e.cooldown.ticksRemaining).toBeGreaterThanOrEqual(0);
      expect(e.cooldown.ticksRemaining).toBeLessThan(e.weapon.baseCooldownTicks);
      // HullRadius from core/balance.ts (sphere-vs-sphere hit detection).
      expect(e.hullRadius).toBeGreaterThan(0);
      // Initial target is null — TargetingSystem populates it on tick 1.
      expect(e.target.entityId).toBeNull();
    }
    scene.dispose();
  });
});

// --- 5. BattleScene-level dispose path (renderer.info-style assertion) --

describe('BattleScene dispose leaves zero leaked InstancedMeshes', () => {
  // The renderer's leak-guard test
  // (`src/render/__tests__/instancedShip.test.ts`) covers
  // `InstancedShipRenderer.dispose()` in isolation. This block covers
  // the **BattleScene's** ownership of the renderer's lifetime:
  // `BattleScene.dispose` must invoke `renderer.dispose()`, every
  // InstancedMesh under `renderRoot` must fire its 'dispose' event (the
  // seam WebGLRenderer's WebGLAttributes layer hooks to free the GPU
  // instance buffer), and `renderRoot.children` ends at length 0.
  //
  // Source geometries / materials are owned by the loader cache and are
  // explicitly out of scope for `BattleScene.dispose` (instancedShip.ts:
  // "Disposal of source geometry / material — those live in the loader
  // cache (loader.disposeAll() owns them)"). The tests here assert the
  // loader cache is unchanged across the dispose call.

  function withAssets<T>(fn: () => T): T {
    clearAssetRegistry();
    loaderDisposeAll();
    registerAllAssets();
    try {
      return fn();
    } finally {
      loaderDisposeAll();
      clearAssetRegistry();
    }
  }

  // Real PerspectiveCamera — runs cleanly in the Node Vitest env (see
  // `src/render/__tests__/instancedShip.test.ts`). The dispose-suite
  // renderers (ship, projectile, health bar) read different camera
  // surfaces (`matrixWorldInverse` / `projectionMatrix` / `matrixWorld`
  // and the `getWorld*` helpers), so a single concrete Camera is simpler
  // than maintaining a stub that has to grow with every new renderer.
  function fakeCamera(): unknown {
    const c = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    c.position.set(0, 0, 0);
    c.lookAt(0, 0, -1);
    c.updateMatrixWorld(true);
    return c;
  }

  // Recursive InstancedMesh collector — `renderRoot` is a wrapper Group
  // owning the per-renderer subtrees (ship + projectile per battle/scene.ts),
  // so the InstancedMesh leaves live one level deeper than the bare-renderer
  // case. The leak-guard contract is on those leaves, regardless of how
  // they're parented, so the test traverses.
  function collectInstancedMeshes(root: Group): InstancedMesh[] {
    const out: InstancedMesh[] = [];
    root.traverse((obj) => {
      if ((obj as InstancedMesh).isInstancedMesh === true) {
        out.push(obj as InstancedMesh);
      }
    });
    return out;
  }

  test('attached BattleScene materialises InstancedMeshes on first renderUpdate', () => {
    withAssets(() => {
      const driver = createFakeDriver();
      const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
      const scene = createBattleScene({
        config: canonicalConfig({ seed: 0xd15a050, shipsPerSide: 3 }),
        clock,
        attachRender: true,
      });
      const root = scene.renderRoot;
      expect(root).not.toBeNull();
      expect(root).toBeInstanceOf(Group);
      // Lazy materialisation — no InstancedMesh leaves before renderUpdate.
      // (The wrapper Group still has its two child renderer roots, which
      // are themselves empty Groups until their first update.)
      expect(collectInstancedMeshes(root!).length).toBe(0);
      scene.renderUpdate(fakeCamera() as never);
      expect(collectInstancedMeshes(root!).length).toBeGreaterThan(0);
      scene.dispose();
    });
  });

  test('dispose() removes every InstancedMesh and fires their dispose event', () => {
    withAssets(() => {
      const driver = createFakeDriver();
      const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
      const scene = createBattleScene({
        config: canonicalConfig({ seed: 0xd15a051, shipsPerSide: 4 }),
        clock,
        attachRender: true,
      });
      scene.renderUpdate(fakeCamera() as never);

      const root = scene.renderRoot!;
      const meshes = collectInstancedMeshes(root);
      expect(meshes.length).toBeGreaterThan(0);

      let disposeFired = 0;
      for (const m of meshes) {
        m.addEventListener('dispose', () => {
          disposeFired += 1;
        });
      }

      scene.dispose();

      // Every InstancedMesh fired its dispose event — WebGLRenderer
      // frees the GPU instance buffer for each. The BattleScene's
      // leak-guard contract is that NO InstancedMesh is left behind.
      expect(disposeFired).toBe(meshes.length);
      expect(collectInstancedMeshes(root).length).toBe(0);
      // After dispose the BattleScene drops its renderer reference.
      expect(scene.renderRoot).toBeNull();
    });
  });

  test('dispose() does NOT touch the loader cache (source geo/mat owned by loader)', () => {
    withAssets(() => {
      const driver = createFakeDriver();
      const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
      const scene = createBattleScene({
        config: canonicalConfig({ seed: 0xd15a052, shipsPerSide: 3 }),
        clock,
        attachRender: true,
      });
      scene.renderUpdate(fakeCamera() as never);
      const cacheSizeBefore = getLoaderCacheSize();
      // The renderUpdate above pulls each (shipClass × faction) variant
      // through the loader, so the cache is non-empty.
      expect(cacheSizeBefore).toBeGreaterThan(0);
      scene.dispose();
      // Cache is unchanged across dispose — `loaderDisposeAll()` (called
      // by `withAssets`'s cleanup) is what frees the cached resources.
      expect(getLoaderCacheSize()).toBe(cacheSizeBefore);
    });
  });

  test('headless BattleScene (attachRender omitted) leaves renderRoot null end-to-end', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: canonicalConfig({ seed: 0xd15a053, shipsPerSide: 2 }),
      clock,
    });
    expect(scene.renderRoot).toBeNull();
    // renderUpdate is a no-op when attachRender is false (scene.ts:392).
    expect(() => scene.renderUpdate({} as never)).not.toThrow();
    scene.dispose();
    expect(scene.renderRoot).toBeNull();
  });
});

// --- 6. BattleOutcome regression: 'retreat' plumbed but never set --------

describe('BattleOutcome regression', () => {
  test("v1 emit set is exactly {'side-wiped', 'mutual-destruction'}; 'retreat' never emitted", async () => {
    // Sample a handful of seeded engagement-range scenarios and verify
    // every emitted outcome is one of the two v1 wipe variants.
    // 'retreat' is in the BattleOutcome union (core/types.ts:174) so v2's
    // attended-mode retreat command can land without a type change, but
    // the v1 BattleScene reducer (scene.ts:307) only ever emits the two
    // wipe variants.
    const seeds = [0xa0, 0xb0, 0xc0, 0xd0];
    const outcomes = new Set<BattleResult['outcome']>();
    for (const seed of seeds) {
      const cfg = emptyParticipantsConfig(seed, ['charter', 'marshalate']);
      const a = await runScenario(cfg, setupFiveVsFive, 1500, `outcome-${seed}`);
      expect(a.result).not.toBeNull();
      outcomes.add(a.result!.outcome);
      a.scene.dispose();
    }
    for (const outcome of outcomes) {
      expect(['side-wiped', 'mutual-destruction']).toContain(outcome);
      expect(outcome).not.toBe('retreat');
    }
    // At least one outcome was sampled — the loop's assertions are
    // non-vacuous.
    expect(outcomes.size).toBeGreaterThan(0);
  });
});
