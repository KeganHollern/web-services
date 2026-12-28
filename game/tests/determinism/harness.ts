// Cross-browser determinism harness — loaded by tests/determinism/harness.html
// in headless Chromium and headless Firefox via Playwright. The Node-side test
// (tests/determinism/determinism.test.ts) compares the two browsers' results
// byte-for-byte and writes a verdict report.
//
// It proves the assumption that determinism.md and lockstep depend on. If
// divergence is detected, the test fails and the perf/safety report names the
// offending operation.
//
// What this harness exercises:
//   1. Math primitives the sim actually calls — `sqrt`, `cos`, `sin` — over
//      inputs the live code paths feed them. `sqrt` is IEEE-754-specified
//      (correctly rounded), so the contract permits it on the hot path; `cos`
//      / `sin` are NOT specified to ULP across browsers, which is exactly the
//      assumption to verify.
//   2. Three.js Vector3 ops — add / sub / dot / cross / normalize / lerp —
//      over a fixed input set. These are ubiquitous in render-side code and
//      may eventually appear in sim helpers (e.g. the `safeSqrt` /
//      `safeNormalize` wrappers).
//   3. Module-load TURN_TRIG values from src/battle/systems/targeting.ts —
//      `Math.cos(maxTurnRate)` / `Math.sin(maxTurnRate)` per ship class.
//      These run ONCE per module load; if browsers' libm disagree, every
//      subsequent rotation step diverges. The harness re-derives the same
//      values directly so we can compare them in isolation.
//   4. The actual `targetingSystem` + `movementSystem` + `materializeBattle`
//      run end-to-end over a fixed BattleConfig for 100 ticks. Per-tick
//      state hashes are returned so the test can identify the first diverging
//      tick when divergence happens.
//
// What's NOT exercised here:
//   - Projectiles, weapons and damage: the battle canary
//     (`tests/replay/canary.browser.test.ts`) runs the whole battle.
//   - `safeSqrt` (`src/core/safeSqrt.ts`) — the lookup table is precomputed at
//     module load via `Math.sqrt`, which the harness already verifies
//     byte-equal across browsers; extending `runMathPrimitives` to enumerate
//     the [0, capturePowerClamp] range would re-prove the same property. Add
//     it (and any future wrapped helpers in `core/`) when a divergence
//     motivates the extra coverage.
//
// Output schema is `DeterminismReport` (below). The harness exposes the
// finished report on `window.__determinism__` and an error string on
// `window.__determinism_error__`; the Node-side test polls for whichever
// arrives first.

import { Vector3 } from 'three';

import { maxTurnRateFor } from '@core/balance';
import type { BattleConfig, ShipClassId, ShipInstance } from '@core/types';

import { materializeBattle } from '@battle/spawn';
import { movementSystem } from '@battle/systems/movement';
import { targetingSystem } from '@battle/systems/targeting';
import { createBattleWorld, type BattleWorld } from '@battle/world';

declare global {
  interface Window {
    __determinism__?: DeterminismReport;
    __determinism_error__?: string;
  }
}

export type DeterminismReport = {
  readonly schemaVersion: 1;
  readonly userAgent: string;
  // Vector3 ops, keyed by op name. Each value is the concatenated hex bytes
  // of every result float64 produced by exercising the op over the fixture.
  readonly vector3Ops: Readonly<Record<string, string>>;
  // Bare Math primitives over a representative input set.
  readonly mathPrimitives: Readonly<{
    sqrt: string;
    cos: string;
    sin: string;
  }>;
  // Per-class TURN_TRIG values (mirrors the const-expression in
  // targeting.ts that runs at module load).
  readonly moduleLoadTrig: Readonly<Record<string, Readonly<{ cos: string; sin: string }>>>;
  // Materialised entity state right after `materializeBattle` (no ticks
  // applied yet). Sensitive to `Math.cos`/`Math.sin` of fixed angles in
  // `spawn.ts`.
  readonly spawnState: string;
  // FNV-1a 32-bit hash of the world snapshot after each of the 100 ticks.
  // Lets the test pinpoint the first diverging tick.
  readonly simTickHashes: readonly string[];
  // Raw hex bytes of the world snapshot after the last tick. Used as a
  // standalone equality check (cheaper to diff than walking 100 hashes).
  readonly finalSimState: string;
};

// -----------------------------------------------------------------------------
// Helpers — float bit serialization + cheap hash.
// -----------------------------------------------------------------------------

// Convert a float64 to its 16-char hex representation in fixed
// (big-endian) byte order. Using DataView + setFloat64(..., false) means the
// hex doesn't depend on the host's native endianness — Chromium and
// Firefox on x64/ARM64 are both little-endian today, but pinning the
// serialization makes the comparison robust if that ever changes.
function f64ToHex(n: number): string {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, n, false);
  const u8 = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < 8; i++) {
    const v = u8[i] ?? 0;
    out += v.toString(16).padStart(2, '0');
  }
  return out;
}

function f64ArrayToHex(arr: readonly number[]): string {
  let out = '';
  for (const n of arr) out += f64ToHex(n);
  return out;
}

// FNV-1a 32-bit. Same constants used by core/seedBattle.ts. Implemented
// here in the harness module to avoid pulling the seedBattle reducer into
// the bundle (which would drag in the GalaxyState type surface for no
// benefit — the harness only needs a content hash).
function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// -----------------------------------------------------------------------------
// 1. Math primitives the sim actually calls.
// -----------------------------------------------------------------------------

// Inputs cover: zero, small, large, irrational constants, the actual
// per-class turn-rate inputs targeting.ts passes to Math.cos / Math.sin at
// module load, and squared-distance magnitudes the targeting system feeds
// to Math.sqrt at runtime (battle.md bounds = [-500, 500]³).
const MATH_INPUTS: readonly number[] = [
  0,
  0.5,
  1,
  2,
  Math.PI,
  Math.E,
  100,
  1e10,
  1e-10,
  // Per-class turn rates from src/core/balance.ts — these are the
  // arguments targeting.ts feeds Math.cos / Math.sin at module load.
  0.1,
  0.06,
  0.03,
  // Small angles + spawn-arc angles materializeBattle iterates over.
  0.01,
  0.001,
  Math.PI / 2,
  Math.PI / 3,
  (2 * Math.PI) / 2,
  (2 * Math.PI) / 3,
  // Squared distances representative of a v1 battle bounds (battle.md
  // bounds = [-500, 500]³, so |Δ|² is bounded by 3·(1000)² ≈ 3e6).
  300 * 300,
  500 * 500,
  3 * 1000 * 1000,
];

function runMathPrimitives(): { sqrt: string; cos: string; sin: string } {
  return {
    sqrt: f64ArrayToHex(MATH_INPUTS.map(Math.sqrt)),
    cos: f64ArrayToHex(MATH_INPUTS.map(Math.cos)),
    sin: f64ArrayToHex(MATH_INPUTS.map(Math.sin)),
  };
}

// -----------------------------------------------------------------------------
// 2. Three.js Vector3 op suite over a fixed input set.
// -----------------------------------------------------------------------------

// 8 input vectors with non-axis-aligned, mostly irrational components.
// The op suite scans every (i, j) pair so divergence in either operand
// position surfaces.
const INPUT_VECS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 2, 3],
  [-4.5, 7.1, 0.001],
  [100, -200, 50],
  [0, 0, 1],
  [0.1, 0.2, 0.3],
  [-1e-10, 1e10, 3.14159],
  [Math.SQRT2, Math.PI, Math.E],
  [-0.7, 0.3, 0.5],
];

const LERP_TS: readonly number[] = [0, 0.25, 0.5, 0.75, 1];

function runVector3Ops(): Record<string, string> {
  const vs = INPUT_VECS.map(([x, y, z]) => new Vector3(x, y, z));
  const N = vs.length;
  const out: Record<string, string> = {};

  const addNums: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const r = (vs[i] as Vector3).clone().add(vs[j] as Vector3);
      addNums.push(r.x, r.y, r.z);
    }
  }
  out.add = f64ArrayToHex(addNums);

  const subNums: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const r = (vs[i] as Vector3).clone().sub(vs[j] as Vector3);
      subNums.push(r.x, r.y, r.z);
    }
  }
  out.sub = f64ArrayToHex(subNums);

  const dotNums: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      dotNums.push((vs[i] as Vector3).dot(vs[j] as Vector3));
    }
  }
  out.dot = f64ArrayToHex(dotNums);

  const crossNums: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const r = (vs[i] as Vector3).clone().cross(vs[j] as Vector3);
      crossNums.push(r.x, r.y, r.z);
    }
  }
  out.cross = f64ArrayToHex(crossNums);

  const normalizeNums: number[] = [];
  for (const v of vs) {
    const r = v.clone().normalize();
    normalizeNums.push(r.x, r.y, r.z);
  }
  out.normalize = f64ArrayToHex(normalizeNums);

  const lerpNums: number[] = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      for (const t of LERP_TS) {
        const r = (vs[i] as Vector3).clone().lerp(vs[j] as Vector3, t);
        lerpNums.push(r.x, r.y, r.z);
      }
    }
  }
  out.lerp = f64ArrayToHex(lerpNums);

  return out;
}

// -----------------------------------------------------------------------------
// 3. Module-load TURN_TRIG (mirror of the const in targeting.ts).
// -----------------------------------------------------------------------------

const SHIP_CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];

function runModuleLoadTrig(): Record<string, { cos: string; sin: string }> {
  const out: Record<string, { cos: string; sin: string }> = {};
  for (const cls of SHIP_CLASSES) {
    const r = maxTurnRateFor(cls);
    out[cls] = { cos: f64ToHex(Math.cos(r)), sin: f64ToHex(Math.sin(r)) };
  }
  return out;
}

// -----------------------------------------------------------------------------
// 4. End-to-end sim run (materializeBattle → 100 ticks of targeting + movement).
// -----------------------------------------------------------------------------

function buildScenario(): BattleConfig {
  // Three ships per faction × 2 factions = 6 entities. Mixed ship classes
  // exercise every per-class TURN_TRIG entry. Ship ids are chosen so the
  // sort order is stable and obvious.
  const charter: readonly ShipInstance[] = [
    { id: 'e-1-frigate', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
    { id: 'e-2-cruiser', shipClass: 'cruiser', hp: { current: 240, max: 240 }, xp: 0 },
    { id: 'e-3-destroyer', shipClass: 'destroyer', hp: { current: 800, max: 800 }, xp: 0 },
  ];
  const marshalate: readonly ShipInstance[] = [
    { id: 'r-1-frigate', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
    { id: 'r-2-cruiser', shipClass: 'cruiser', hp: { current: 240, max: 240 }, xp: 0 },
    { id: 'r-3-destroyer', shipClass: 'destroyer', hp: { current: 800, max: 800 }, xp: 0 },
  ];
  return {
    seed: 0xcafebabe,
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

// Snapshot all (position, heading, velocity) components in **insertion
// order**. Returns a flat float64 array.
//
// Insertion order, not `world.id` order — miniplex 2.0's `world.id(entity)`
// is LAZY (dist/miniplex.esm.js line 527: id is assigned on the first call,
// from a monotonically incrementing counter). If the snapshot's sort
// comparator triggers id assignment, the assignment order is whatever
// `Array.prototype.sort` visits pairs in — and that's
// implementation-defined per browser. Chromium and Firefox both use TimSort
// but visit pairs in measurably different orders for small arrays, so the
// snapshot would report fake "divergence" that's really just two entities
// swapping serialization positions.
//
// `world.with(...).entities` returns entities in insertion order
// (@miniplex/bucket Bucket._entities is a plain push-only array), and
// `materializeBattle` inserts them in faction-id-sorted, ship-id-sorted
// order. So insertion order is stable across browsers and is the right
// thing to walk.
function snapshotWorld(world: BattleWorld): number[] {
  const out: number[] = [];
  for (const e of world.with('position', 'heading', 'velocity').entities) {
    out.push(e.position.x, e.position.y, e.position.z);
    out.push(e.heading.x, e.heading.y, e.heading.z);
    out.push(e.velocity.x, e.velocity.y, e.velocity.z);
  }
  return out;
}

const SIM_TICKS = 100;
const SIM_DT = 1; // battle.md — Velocity is units/tick; sim dt is 1.

function runSimScenario(): {
  spawnState: string;
  tickHashes: string[];
  finalState: string;
} {
  const world = createBattleWorld();
  materializeBattle(world, buildScenario());

  const spawnState = f64ArrayToHex(snapshotWorld(world));

  const tickHashes: string[] = [];
  for (let t = 0; t < SIM_TICKS; t++) {
    // Same order BattleScene.onTick uses: targeting first, then movement.
    targetingSystem(world, SIM_DT);
    movementSystem(world, SIM_DT);
    tickHashes.push(fnv1aHex(f64ArrayToHex(snapshotWorld(world))));
  }

  return {
    spawnState,
    tickHashes,
    finalState: f64ArrayToHex(snapshotWorld(world)),
  };
}

// -----------------------------------------------------------------------------
// Main — assemble the report and expose it on `window`.
// -----------------------------------------------------------------------------

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

try {
  const sim = runSimScenario();
  const report: DeterminismReport = {
    schemaVersion: 1,
    userAgent: navigator.userAgent,
    vector3Ops: runVector3Ops(),
    mathPrimitives: runMathPrimitives(),
    moduleLoadTrig: runModuleLoadTrig(),
    spawnState: sim.spawnState,
    simTickHashes: sim.tickHashes,
    finalSimState: sim.finalState,
  };
  window.__determinism__ = report;
  setStatus(`done (${report.simTickHashes.length} ticks)`);
} catch (e) {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  window.__determinism_error__ = msg;
  setStatus(`error: ${msg}`);
}
