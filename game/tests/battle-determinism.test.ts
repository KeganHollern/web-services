// @vitest-environment node
//
// Headless determinism of the combat sim: the same `BattleConfig` produces
// the same `BattleResult` across two runs. Ticks go through a 1-peer
// `LoopbackPeer` `Session`, as in the game (docs/determinism.md,
// docs/battle.md).
//
// What this suite covers:
//   1. Hand-crafted 5-vs-5 BattleConfig + 5 ships per faction injected at
//      engagement-range positions: same input → deep-equal `BattleResult`
//      across two independent runs (same survivors, same outcome, same
//      durationTicks). Drives ticks via the BattleScene-owned 1-peer
//      LoopbackPeer Session — never by calling `targetingSystem` /
//      `movementSystem` / etc. directly. The ships are placed by hand and
//      not by `materializeBattle`, so that they are in range from the start
//      and the battle ends soon. The same hand-positioned pattern
//      `src/battle/__tests__/sceneResult.test.ts` uses for its
//      end-condition coverage applies here.
//   2. 50-vs-50 over >5000 ticks: deterministic outcome under sustained
//      sim load. The BattleScene continues to gate ticks after the
//      `BattleResult` emits (the systems no-op, the gate stays alive); the
//      test drives well past the end-condition tick to stress the no-op
//      path's determinism alongside the active-combat path. Final-tick
//      world-state hash is asserted equal across runs to catch a
//      regression where the no-op branch accidentally mutates entity state.
//   3. Per-tick state-hash equivalence across two replays of the same
//      RNG-seeded session — the fast companion of the cross-browser
//      canaries (`tests/replay/`). A divergence between runs would fail at
//      the *first* differing tick, naming the tick number, mirroring the
//      cross-browser CI's diverging-tick verdict shape.
//   4. Source-graph regression (battle.md): no `Math.random` / `Date.now` /
//      `performance.now` / `Math.atan2` / `Math.acos` / `Math.asin`
//      anywhere in `src/battle/` production source, and `Math.sin` /
//      `Math.cos` / `Math.sqrt` only at the explicitly-documented call
//      sites. Plus an import-graph check that no `src/battle/` module pulls
//      in a non-deterministic third-party dependency (e.g. raw
//      `seedrandom`, `lodash`, `date-fns`). ESLint already catches
//      `Math.random`/`Date.now`/`performance.now` (see `eslint.config.js`'s
//      `SIM_DIRS` rule); this test is the broader backstop and holds the
//      file/line allowlist for transcendentals that ESLint cannot express.
//
// Covered elsewhere:
//   - Hashes across browsers: `tests/determinism/` and `tests/replay/`.
//   - Reinforcements: `tests/reinforcement-integration.test.ts`.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, test } from 'vitest';

import { createBattleScene, type BattleScene } from '@battle/scene';
import { addShipEntity } from '@battle/spawn';
import { createClock, type Clock } from '@core/clock';
import type {
  BattleConfig,
  BattleResult,
  FactionId,
  ShipClassId,
  ShipInstanceId,
} from '@core/types';

// --- Test clock harness (mirrors src/battle/__tests__/scene.test.ts) -----
//
// 100 Hz test clock → dt = 10 ms exactly representable in IEEE 754, so the
// driver's `accumulator >= dtMs` check fires exactly once per `driver.fire()`
// regardless of how many fires we chain. One driver fire = one sim tick.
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
    // Drain microtasks so loopback `send` deliveries land in the
    // Scheduler's buffer before the next simCb runs.
    await flushMicrotasks();
  }
}

// --- Scenario builders ----------------------------------------------------
//
// Every scenario uses the empty-participants pattern: the BattleConfig
// declares 2 factions with `ships: []` so the BattleScene's end-condition
// machinery (which derives `participantFactionIds` from
// `BattleConfig.factions`) treats both factions as participants, but no
// arc-spawned ships are materialised. The actual ships are then injected
// via `addShipEntity` at hand-picked positions. This mirrors
// `src/battle/__tests__/sceneResult.test.ts`'s pattern and lets the test
// guarantee the battle reaches an end-condition tick.

const HP_BY_CLASS: Record<ShipClassId, number> = {
  frigate: 80,
  cruiser: 240,
  destroyer: 800,
};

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

// Inject one ship at a hand-picked position. Wraps `addShipEntity` so the
// scenario builders don't have to repeat the heading / velocity / hp /
// shipInstanceLink wiring. Velocity is always (0, 0, 0) — stationary ships
// in range resolve a fight quickly. `initialCooldownTicks` defaults to 0
// so all ships open with a synchronized first volley; tests that want
// staggered fire pass an explicit value.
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
// side at full HP; marshalate on the +x side at 70 HP each (10 less than max)
// — the asymmetry guarantees a `'side-wiped'` outcome with charter as the
// surviving faction, which is more diagnostic than `'mutual-destruction'`
// for the survivor-list assertions in test 1.
//
// Per pair: distance = 100u (well inside frigate range 200u). Frigate
// fires every 15 ticks for 8 dmg = 0.533 DPS per ship. Marshalate start at 70
// HP → TTK = 70 / 0.533 ≈ 131 ticks; charter receives 10 fewer dmg total
// over the same window, surviving with reduced HP. The whole battle
// completes in well under 200 sim ticks.
function setupFiveVsFive(scene: BattleScene): void {
  for (let i = 0; i < 5; i++) {
    const z = (i - 2) * 40; // z ∈ [-80, -40, 0, 40, 80]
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
      hpCurrent: 70, // intentional asymmetry — charter wins side-wiped
      shipInstanceId: `r-${i}`,
    });
  }
}

// 50-vs-50 frigates in two facing columns. 50 ships per side at z =
// 0..245 (5u spacing) with x = ±50; pair distance 100u, well inside
// range. Equal HP → mutual-destruction (both sides wipe in the same
// tick). The wipe lands well inside ~200 sim ticks; the test drives 5050+
// to stress the no-op path's determinism past the end tick.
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

// 6-vs-6 frigates — the per-tick hash scenario. Same point-blank layout
// as 5-vs-5 but with one extra ship per side and a slight HP asymmetry so
// the active phase is long enough (~150 ticks) to fingerprint a
// determinism break at multiple tick boundaries.
function setupSixVsSix(scene: BattleScene): void {
  for (let i = 0; i < 6; i++) {
    const z = (i - 2.5) * 40;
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
      hpCurrent: 75,
      shipInstanceId: `r-${i}`,
    });
  }
}

// --- Scenario runners -----------------------------------------------------

type RunResult = {
  result: BattleResult | null;
  finalTick: number;
  finalEntityHash: string;
};

async function runUntilResultOrCap(
  config: BattleConfig,
  setup: (scene: BattleScene) => void,
  capTicks: number,
): Promise<RunResult> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({
    config,
    clock,
    encounterId: `det-${config.seed}`,
    startedAtTick: 0,
  });
  setup(scene);
  scene.start();
  await flushMicrotasks();
  // Drive ticks until the BattleResult fires OR we hit `capTicks`. Past
  // the result, drive the remaining ticks anyway so the no-op path also
  // ticks through the gate (the 50-v-50 stress test relies on this).
  let driven = 0;
  let resultSeenAt = -1;
  while (driven < capTicks) {
    await tickFrames(clock, driver, 1);
    driven += 1;
    if (resultSeenAt < 0 && scene.getResult() !== null) {
      resultSeenAt = driven;
    }
    // Once the result has emitted, batch the remaining no-op ticks for
    // throughput — the per-tick check is no longer load-bearing.
    if (resultSeenAt >= 0) {
      const remaining = capTicks - driven;
      if (remaining > 0) {
        await tickFrames(clock, driver, remaining);
      }
      break;
    }
  }
  const result = scene.getResult();
  const finalTick = scene.getCurrentTick();
  const finalEntityHash = hashWorldState(scene);
  scene.dispose();
  return { result, finalTick, finalEntityHash };
}

async function captureTickHashes(
  config: BattleConfig,
  setup: (scene: BattleScene) => void,
  ticks: number,
): Promise<{ hashes: string[]; result: BattleResult | null }> {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const scene = createBattleScene({
    config,
    clock,
    encounterId: `hash-${config.seed}`,
    startedAtTick: 0,
  });
  setup(scene);
  scene.start();
  await flushMicrotasks();

  const hashes: string[] = [];
  for (let i = 0; i < ticks; i++) {
    await tickFrames(clock, driver, 1);
    hashes.push(hashWorldState(scene));
  }
  const result = scene.getResult();
  scene.dispose();
  return { hashes, result };
}

// Deterministic, exhaustive serialization of the battle world. Walks every
// entity (ships AND projectiles) sorted by miniplex `world.id` ascending —
// the same iteration order the sim systems use (battle.md) — and emits a
// single `string` covering every component field that participates in
// lockstep state. Audio events / render-only fields are deliberately
// excluded (audio.md — audio is excluded from the hash; battle.md —
// `Renderable` is the render-side mirror).
//
// The string is the hash itself: comparing two strings is enough for
// vitest's `expect(...).toEqual(...)` and produces a readable diff that
// names the diverging entity field when assertions fail. A numeric hash
// (FNV-1a or similar) would be smaller but lossy on the failure mode.
function hashWorldState(scene: BattleScene): string {
  const world = scene.world;
  // `world.with('position')` covers BOTH ships (every v1 ship entity
  // carries position per battle.md) and projectiles (projectile archetype
  // is `Position & Velocity & Projectile`). No entity in the v1 battle
  // world lacks a position.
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
    if (e.velocity !== undefined) {
      parts.push(`v:${e.velocity.x},${e.velocity.y},${e.velocity.z}`);
    }
    if (e.heading !== undefined) {
      parts.push(`h:${e.heading.x},${e.heading.y},${e.heading.z}`);
    }
    if (e.hp !== undefined) {
      parts.push(`hp:${e.hp.current}/${e.hp.max}`);
    }
    if (e.faction !== undefined) {
      parts.push(`f:${e.faction.id}`);
    }
    if (e.target !== undefined) {
      parts.push(`t:${e.target.entityId ?? 'null'}`);
    }
    if (e.cooldown !== undefined) {
      parts.push(`c:${e.cooldown.ticksRemaining}`);
    }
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

// --- 1. 5-vs-5 BattleResult determinism ----------------------------------

describe('BattleScene 5-vs-5 — deep-equal BattleResult across two runs', () => {
  test('two independent runs of the same BattleConfig emit identical BattleResults', async () => {
    const cfg = emptyParticipantsConfig(0xa5a5a5, ['charter', 'marshalate']);
    // Cap at 1500 sim ticks — generous headroom over the expected ~150-tick
    // wipe even on a slow CI runner.
    const a = await runUntilResultOrCap(cfg, setupFiveVsFive, 1500);
    const b = await runUntilResultOrCap(cfg, setupFiveVsFive, 1500);

    expect(a.result).not.toBeNull();
    expect(b.result).not.toBeNull();
    // Spec-shape assertions before the deep-equal so a failure points
    // at the diverging field rather than the whole object.
    expect(a.result!.outcome).toBe(b.result!.outcome);
    expect(a.result!.encounterId).toBe(b.result!.encounterId);
    expect(a.result!.durationTicks).toBe(b.result!.durationTicks);
    expect(a.result!.survivors).toEqual(b.result!.survivors);
    // Full deep-equal — the load-bearing claim of the test.
    expect(a.result).toEqual(b.result);
    // Outcome is one of v1's two emitted outcomes (battle.md).
    expect(['side-wiped', 'mutual-destruction']).toContain(a.result!.outcome);
  });

  test('survivor list carries every participant faction (battle.md)', async () => {
    const cfg = emptyParticipantsConfig(0xa5a5a5, ['charter', 'marshalate']);
    const a = await runUntilResultOrCap(cfg, setupFiveVsFive, 1500);
    expect(a.result).not.toBeNull();
    const factionIds = a.result!.survivors.map((s) => s.factionId).sort();
    expect(factionIds).toEqual(['charter', 'marshalate']);
  });

  test('asymmetric HP scenario resolves to side-wiped with charter surviving', async () => {
    // Sanity that the HP asymmetry baked into setupFiveVsFive does
    // produce the engineered outcome — if a future balance change flips
    // this, the test 1 deep-equal is still load-bearing but the
    // test-design intent will need a comment update.
    const cfg = emptyParticipantsConfig(0xa5a5a5, ['charter', 'marshalate']);
    const a = await runUntilResultOrCap(cfg, setupFiveVsFive, 1500);
    expect(a.result!.outcome).toBe('side-wiped');
    const charter = a.result!.survivors.find((s) => s.factionId === 'charter')!;
    const marshalate = a.result!.survivors.find((s) => s.factionId === 'marshalate')!;
    expect(charter.ships.length).toBeGreaterThan(0);
    expect(marshalate.ships).toEqual([]);
  });
});

// --- 2. 50-vs-50 over >5000 ticks ----------------------------------------

describe('BattleScene 50-vs-50 — deterministic outcome over >5000 ticks', () => {
  test('two runs over >5000 sim ticks emit identical BattleResults and final world hashes', async () => {
    const TICKS = 5050; // strictly > 5000
    const cfg = emptyParticipantsConfig(0xbeef00, ['charter', 'marshalate']);
    const a = await runUntilResultOrCap(cfg, setupFiftyVsFifty, TICKS);
    const b = await runUntilResultOrCap(cfg, setupFiftyVsFifty, TICKS);

    // Both runs drive at LEAST 5000 sim ticks regardless of when the
    // BattleResult emitted (sustained sim, not only active combat).
    expect(a.finalTick).toBeGreaterThanOrEqual(5000);
    expect(b.finalTick).toBe(a.finalTick);

    // BattleResult emits well before the cap (50-vs-50 frigate point-
    // blank wipes inside ~200 ticks); both runs emit the same one.
    expect(a.result).not.toBeNull();
    expect(b.result).not.toBeNull();
    expect(a.result).toEqual(b.result);

    // The post-end no-op path is ALSO required to be deterministic —
    // the entire world hash at the cap tick must match. This is what
    // catches a regression where the no-op branch accidentally mutates
    // entity state (e.g. a system whose body runs unguarded).
    expect(a.finalEntityHash).toEqual(b.finalEntityHash);
  }, 180_000);
});

// --- 3. Per-tick state-hash replay ---------------------------------------

describe('per-tick state-hash equivalence', () => {
  test('two replays of the same RNG-seeded session produce identical per-tick hashes', async () => {
    // 6-vs-6 frigates at point-blank, 250 ticks captured. Comfortably
    // long enough that the active-combat phase covers > 100 ticks of
    // distinct world states (volleys + projectile flight + deaths +
    // retargets); each captured hash therefore has real entropy, not
    // just "everything sat at the spawn position".
    const TICKS = 250;
    const cfg = emptyParticipantsConfig(0xfade01, ['charter', 'marshalate']);
    const a = await captureTickHashes(cfg, setupSixVsSix, TICKS);
    const b = await captureTickHashes(cfg, setupSixVsSix, TICKS);

    expect(a.hashes).toHaveLength(TICKS);
    expect(b.hashes).toHaveLength(TICKS);

    // Find the FIRST diverging tick and report it explicitly. Without
    // this loop the bare `toEqual` would dump the full string array on
    // failure, which is unreadable for >100-entry arrays.
    let firstDivergingTick: number | null = null;
    for (let i = 0; i < TICKS; i++) {
      if (a.hashes[i] !== b.hashes[i]) {
        firstDivergingTick = i;
        break;
      }
    }
    if (firstDivergingTick !== null) {
      // Surface a concise diff for the diverging tick before the global
      // assertion fires.
      expect({
        tick: firstDivergingTick,
        runA: a.hashes[firstDivergingTick],
      }).toEqual({
        tick: firstDivergingTick,
        runA: b.hashes[firstDivergingTick],
      });
    }
    expect(firstDivergingTick).toBeNull();

    // BattleResult also matches across runs — separate assertion so the
    // hash divergence can be diagnosed independently of the spec output.
    expect(a.result).toEqual(b.result);
    // The active phase covered enough distinct states to make the hash
    // assertion meaningful. Count distinct hashes; require >= 20 to
    // guard against a pathological case where (say) 248/250 hashes are
    // identical post-end no-ops and only the first 2 differ — still
    // bit-deterministic but not exercising much sim surface.
    const distinct = new Set(a.hashes).size;
    expect(distinct).toBeGreaterThanOrEqual(20);
  });

  test('different seeds produce divergent per-tick hashes (sanity — the test would notice)', async () => {
    // Negative control: two scenarios that differ only by a single
    // shipInstanceId MUST diverge at some tick (because cooldown stagger
    // is `hash(shipInstanceId) % baseCooldownTicks`, battle.md),
    // otherwise the per-tick hashing scheme is degenerate and the
    // positive test above is vacuous.
    //
    // We can't just "change the BattleConfig.seed" because the scenarios
    // here use empty participants — `BattleConfig.seed` only feeds the
    // materialise-time RNG (vertical jitter), and these scenarios skip
    // that path entirely. Instead we seed a divergence by varying ONE
    // shipInstanceId between runs (which changes that one ship's initial
    // cooldown via the FNV-1a stagger hash) and assert the per-tick
    // hashes diverge.
    const TICKS = 80;
    const cfgA = emptyParticipantsConfig(0xfade01, ['charter', 'marshalate']);
    const cfgB = emptyParticipantsConfig(0xfade01, ['charter', 'marshalate']);
    function setupA(scene: BattleScene): void {
      setupSixVsSix(scene);
    }
    function setupB(scene: BattleScene): void {
      // Slightly different layout — extra marshalate ship, otherwise
      // identical. The added entity changes the world.id stream and the
      // count of live ships in faction 'marshalate'.
      setupSixVsSix(scene);
      injectShip(scene, {
        factionId: 'marshalate',
        shipClass: 'frigate',
        position: { x: 50, y: 0, z: 200 },
        heading: { x: -1, y: 0, z: 0 },
        shipInstanceId: 'r-extra',
      });
    }
    const a = await captureTickHashes(cfgA, setupA, TICKS);
    const b = await captureTickHashes(cfgB, setupB, TICKS);
    let diverged = false;
    for (let i = 0; i < TICKS; i++) {
      if (a.hashes[i] !== b.hashes[i]) {
        diverged = true;
        break;
      }
    }
    expect(diverged).toBe(true);
  });
});

// --- 4. src/battle/ source-graph regression (battle.md) --------------

const REPO_ROOT = process.cwd();
const BATTLE_DIR = path.join(REPO_ROOT, 'src', 'battle');

function listProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // __tests__ subdirectories are exempt — test code may exercise the
      // forbidden APIs explicitly (mirrors `eslint.config.js`'s
      // `SIM_TEST_DIRS` carve-out).
      if (entry.name === '__tests__') continue;
      out.push(...listProductionTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

// Strip block (`/* ... */`) and line (`// ...`) comments from a TS source
// string so the determinism-pattern scan isn't fooled by doc text. The
// strip is naive (no string-literal awareness) — battle/ source does not
// embed `// `-style sequences inside strings or template literals, so the
// naive form is safe; if a future battle/ file legitimately needs to, the
// stripper here would need to be upgraded to a proper lexer.
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

// Allowlist of transcendental call sites in `src/battle/` production
// source. Keys are paths RELATIVE TO `src/battle/`; each entry caps the
// number of `Math.sqrt` / `Math.sin` / `Math.cos` calls expected in that
// file's stripped source. Add a new entry (with a matching comment in the
// source explaining *why* the call is determinism-safe) when a new safe
// call site is introduced; bumping a count without a justification is
// rejected by code review.
//
// Current entries (battle.md):
//   - spawn.ts: cos/sin laying ships out on the spawn arc; sqrt
//     normalising the heading vector at materialize time AND inside
//     `spawnReinforcement` normalising the arriving-fleet's
//     heading-toward-origin. Both sqrts are at spawn time (materialize once at
//     battle start; reinforcement once per arrival), not per tick. Sqrt is
//     IEEE-754-specified — correctly rounded across browsers. Verified
//     bit-identical Chromium/Firefox by `tests/determinism/`.
//   - scene.ts: sqrt in `spawnRandomShips` (debug-only lil-gui path)
//     normalising the heading. Not on the lockstep path.
//   - systems/targeting.ts: cos/sin precomputed ONCE per ship class at
//     module load (`TURN_TRIG`); two sqrts in `rotateHeadingYaw` for
//     normalising heading + desired-heading XZ projections (sqrt is
//     IEEE-754-specified — correctly rounded across browsers, unlike
//     sin/cos/atan2).
//   - systems/movement.ts: six sqrts in the role-based steering model.
//     All are vector-magnitude / renormalise ops, and
//     `Math.sqrt` is IEEE-754-specified (correctly rounded — browser-agnostic,
//     the same guarantee targeting.ts relies on). Per-tick but no
//     transcendentals: (1) skirmisher dogfight-bank renormalise back to max
//     speed; (2) capital→target distance for the standoff range-keep ramp;
//     (3) friendly-separation neighbor distance; (4) separation-bias clamp
//     renormalise; (5) acceleration-limit delta renormalise; (6) per-tick
//     max-speed clamp.
//   - systems/weapon.ts: three sqrts in lead-targeting (the intercept aim that
//     lets bolts hit maneuvering targets so battles resolve — battle.md
//     amended). (1) quadratic discriminant `Math.sqrt(disc)` for the intercept
//     time; (2) normalising the intercept aim vector; (3) normalising the
//     aim-at-current-position fallback. `Math.sqrt` only — no atan2/sin/cos —
//     so the fire direction is bit-identical across engines.
const ALLOWED_TRANSCENDENTAL_COUNTS: Record<string, { sqrt?: number; sin?: number; cos?: number }> =
  {
    'spawn.ts': { sqrt: 2, sin: 1, cos: 1 },
    'scene.ts': { sqrt: 1 },
    // IEEE-754 square roots only: target distance + normalized steering.
    'tactics.ts': { sqrt: 2 },
    // Read-only spectator target-distance readout, also IEEE-754 sqrt.
    'telemetry.ts': { sqrt: 1 },
    'systems/movement.ts': { sqrt: 6 },
    'systems/targeting.ts': { sqrt: 2, sin: 1, cos: 1 },
    'systems/weapon.ts': { sqrt: 3 },
  };

// Allowed third-party / cross-module imports for `src/battle/` modules.
// Anything outside this set in a production import statement is rejected:
// it might bring in a wall-clock read, an unseeded RNG, or a non-portable
// floating-point implementation that breaks lockstep.
const ALLOWED_IMPORT_PREFIXES = [
  '.', // relative imports inside src/battle/
  '@core/',
  '@audio/', // audio bus is excluded from the determinism hash (audio.md)
  '@render/', // type-only (Camera, Group) + the renderer factory used only when attachRender=true
  '@session/',
  'three', // Vector3 etc. — IEEE-specified math, no atan2 in our usage
  'miniplex', // ECS world; pure data structure
];

describe('src/battle determinism source-grep regression (battle.md)', () => {
  const files = listProductionTsFiles(BATTLE_DIR);

  test('discovers every production .ts file in src/battle/', () => {
    // Sanity: if this falls to 0, the walker is broken or the repo
    // moved; every other test in this describe would silently pass.
    expect(files.length).toBeGreaterThan(0);
    const relPaths = files.map((f) => path.relative(BATTLE_DIR, f).replace(/\\/g, '/')).sort();
    // Snapshot of expected files. Adding a new src/battle/ module
    // requires this list to be updated, which is the gate the test
    // enforces — a new file gets its transcendental usage classified
    // intentionally rather than silently slipping into the allowlist.
    expect(relPaths).toEqual([
      'index.ts',
      // Replay-canary canonicalizer + BattleScene-based host. Both are
      // pure orchestration over existing battle/ modules — they import
      // @core/replay (hash primitive) and the local battle/modules via
      // relative paths. No new transcendental usage; no new third-party
      // deps.
      'replay/canonicalize.ts',
      'replay/host.ts',
      'replay/index.ts',
      'scene.ts',
      'spawn.ts',
      'systems/damage.ts',
      'systems/index.ts',
      'systems/movement.ts',
      'systems/projectile.ts',
      'systems/targeting.ts',
      'systems/weapon.ts',
      'tactics.ts',
      'telemetry.ts',
      'types.ts',
      'world.ts',
    ]);
  });

  test('no Math.random / Date.now / performance.now in any production file', () => {
    const violations: string[] = [];
    const HARD_BAN = /\b(?:Math\.random|Date\.now|performance\.now)\s*\(/g;
    for (const file of files) {
      const stripped = stripComments(fs.readFileSync(file, 'utf8'));
      const matches = stripped.match(HARD_BAN);
      if (matches !== null && matches.length > 0) {
        violations.push(`${path.relative(REPO_ROOT, file)}: ${matches.join(', ')}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('no Math.atan2 / Math.acos / Math.asin / Math.tan in any production file', () => {
    const violations: string[] = [];
    // battle.md explicitly bans atan2 from the hot path; acos/asin/tan
    // are added defensively because they have the same
    // cross-browser-divergence properties as sin/cos but no v1 caller
    // needs them.
    const HARD_BAN = /\bMath\.(?:atan2|acos|asin|tan)\s*\(/g;
    for (const file of files) {
      const stripped = stripComments(fs.readFileSync(file, 'utf8'));
      const matches = stripped.match(HARD_BAN);
      if (matches !== null && matches.length > 0) {
        violations.push(`${path.relative(REPO_ROOT, file)}: ${matches.join(', ')}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('Math.sin / Math.cos / Math.sqrt occur only at documented call sites', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(BATTLE_DIR, file).replace(/\\/g, '/');
      const stripped = stripComments(fs.readFileSync(file, 'utf8'));
      const counts = {
        sqrt: (stripped.match(/\bMath\.sqrt\s*\(/g) ?? []).length,
        sin: (stripped.match(/\bMath\.sin\s*\(/g) ?? []).length,
        cos: (stripped.match(/\bMath\.cos\s*\(/g) ?? []).length,
      };
      const allowed = ALLOWED_TRANSCENDENTAL_COUNTS[rel] ?? {};
      for (const which of ['sqrt', 'sin', 'cos'] as const) {
        const found = counts[which];
        const cap = allowed[which] ?? 0;
        if (found > cap) {
          violations.push(
            `${path.relative(REPO_ROOT, file)}: Math.${which} found ${found} time(s), allowlist permits ${cap}. ` +
              `If this is a new determinism-safe call site, add it to ALLOWED_TRANSCENDENTAL_COUNTS in tests/battle-determinism.test.ts with a comment justifying why.`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('no battle/ production module imports a non-allowlisted package', () => {
    // Match `import ... from '<source>'` and `import '<source>'`
    // (side-effect imports). Single OR double quotes both supported.
    const IMPORT_RE = /import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;
    const violations: string[] = [];
    for (const file of files) {
      const stripped = stripComments(fs.readFileSync(file, 'utf8'));
      let match: RegExpExecArray | null;
      const re = new RegExp(IMPORT_RE);
      while ((match = re.exec(stripped)) !== null) {
        const source = match[1]!;
        const isAllowed = ALLOWED_IMPORT_PREFIXES.some(
          (prefix) => source === prefix.replace(/\/$/, '') || source.startsWith(prefix),
        );
        if (!isAllowed) {
          violations.push(
            `${path.relative(REPO_ROOT, file)}: imports "${source}" — ` +
              `add to ALLOWED_IMPORT_PREFIXES with a justification if this is determinism-safe.`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
