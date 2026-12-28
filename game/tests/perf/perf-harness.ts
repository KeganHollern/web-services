// Browser-side perf harness. Loaded by `perf-harness.html` inside a
// Playwright-driven Chromium. Boots a BattleScene with 200 ships per
// faction (400 total), runs 10 sim seconds (300 ticks at 30 Hz), samples
// render frame times, and exposes the result on `window.__perf__` for the
// Node-side spec to read and assert against.
//
// Why a dedicated harness (rather than reusing `?scene=battle`):
//   - The demo BattleConfig has 12 ships total; this harness needs 400
//     shaped for a deterministic, reproducible perf test.
//   - The demo wires lil-gui, the Solid HUD, the camera controller, and
//     hotkey listeners — none of which are in the perf-budget contract
//     and all of which add noise to FPS samples.
//   - Sampling is wall-clock (`performance.now`) — that is *fine* here
//     because render is excluded from the determinism contract per
//     determinism.md, but it would be a lint violation if the same code
//     lived under src/core, src/galaxy or src/battle.
//
// What is measured:
//   - `samples[]`: per-render-frame ms-per-frame, captured from the
//     clock's render callback. The first WARMUP_TICKS sim ticks of the
//     run are skipped (GL shader compile, JIT warmup, instance-buffer
//     growth from the InstancedShipRenderer's GROWTH_FACTOR doubling).
//   - `meanFps` / `minFps` / `p1Fps`: derived from `samples[]`. p1 is the
//     1st-percentile frame (i.e. the slowest 1% boundary) — a more
//     stable lower-bound than `min` which is dominated by single-frame
//     stalls (GC, browser repaint).
//
// Running until 300 sim ticks, not 10 wall-seconds: keeps the budget
// proportional to sim-work-completed even if the render frame slows. If
// rendering tanks to 5 FPS, the rAF-driven clock will still drain the
// accumulator faster than ticks emit (multiple sim ticks per render
// frame) until it hits the MAX_FRAME_MS clamp; the test takes longer in
// wall-clock but still measures the same simulated workload.

import { registerAllAssets } from '@assets/index';
import { createBattleScene, type BattleScene } from '@battle/index';
import { createClock } from '@core/clock';
import type { BattleConfig, BattleConfigFaction, ShipClassId, ShipInstance } from '@core/types';
import { createDemoLighting } from '@render/demoScene';
import { attachResizeHandler, createRenderer } from '@render/renderer';
import { createCamera, createScene } from '@render/scene';

declare global {
  interface Window {
    __perf__?: PerfReport;
    __perf_error__?: string;
  }
}

export type PerfReport = {
  readonly schemaVersion: 1;
  readonly userAgent: string;
  readonly scenario: {
    readonly seed: number;
    readonly shipsPerFaction: number;
    readonly factionCount: number;
    readonly totalShips: number;
    readonly simSeconds: number;
    readonly simTicks: number;
    readonly warmupTicks: number;
  };
  readonly samples: readonly number[]; // ms per render frame, post-warmup
  readonly meanFps: number;
  readonly minFps: number;
  readonly p1Fps: number;
  readonly p99FrameMs: number;
  readonly maxFrameMs: number;
  readonly wallClockMs: number;
  readonly endedAtTick: number;
};

const SHIPS_PER_FACTION = 200;
const SIM_TICK_HZ = 30;
const SIM_SECONDS = 10;
const SIM_TICKS = SIM_TICK_HZ * SIM_SECONDS; // 300
const WARMUP_TICKS = 30; // 1 sim second

// HP large enough that no faction is wiped during the 10-second sample
// window — keeps the entity count flat at ~400 so the perf budget tests
// the worst-case render workload, not the easier "everyone's dead" tail.
const SAMPLE_HP = 1_000_000;

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

function buildBattleConfig(seed: number): BattleConfig {
  // Class mix: 100 frigate / 60 cruiser / 40 destroyer per faction. The
  // ratio is roughly the v1 starting-fleet shape (frigate-heavy) and
  // exercises the per-(class × faction) variant fan-out in
  // InstancedShipRenderer — 6 variant pools covers the two-faction case
  // without skewing toward one geometry.
  const classes: readonly { shipClass: ShipClassId; count: number }[] = [
    { shipClass: 'frigate', count: 100 },
    { shipClass: 'cruiser', count: 60 },
    { shipClass: 'destroyer', count: 40 },
  ];

  const makeShips = (prefix: string): readonly ShipInstance[] => {
    const ships: ShipInstance[] = [];
    for (const { shipClass, count } of classes) {
      for (let i = 0; i < count; i++) {
        // Pad the index so id-ascending sort produces a stable layout
        // independent of count. Fixed-width ids also keep the FNV cooldown
        // hash spread reproducible.
        const idx = i.toString().padStart(4, '0');
        ships.push({
          id: `${prefix}-${shipClass}-${idx}`,
          shipClass,
          hp: { current: SAMPLE_HP, max: SAMPLE_HP },
          xp: 0,
        });
      }
    }
    return ships;
  };

  const charter: BattleConfigFaction = {
    id: 'charter',
    ships: makeShips('e'),
  };
  const marshalate: BattleConfigFaction = {
    id: 'marshalate',
    ships: makeShips('r'),
  };

  return {
    seed,
    factions: [charter, marshalate],
    systemContext: {
      hazards: [],
      // Wider bounds than the demo (±500) so 200-ship arcs spread across
      // the screen without collapsing to a single dot — gives the
      // frustum culler something realistic to do.
      bounds: {
        min: { x: -800, y: -200, z: -800 },
        max: { x: 800, y: 200, z: 800 },
      },
    },
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[i] as number;
}

async function main(): Promise<void> {
  setStatus('booting harness…');
  registerAllAssets();

  const root = document.getElementById('app');
  if (!root) throw new Error('#app mount point missing');

  const renderer = createRenderer();
  root.appendChild(renderer.domElement);

  const scene = createScene();
  const camera = createCamera(window.innerWidth / window.innerHeight);
  // Pull the camera back so the ±800 bounds fit; raise the far plane so
  // the back rank of ships isn't culled away from the perf-stress count.
  camera.position.set(0, 320, 1200);
  camera.lookAt(0, 0, 0);
  camera.far = 8000;
  camera.updateProjectionMatrix();
  attachResizeHandler(renderer, camera);

  const { ambient, directional } = createDemoLighting();
  scene.add(ambient);
  scene.add(directional);

  // Arbitrary but fixed seed — same opening every run, so a perf
  // regression isn't masked by spawn-position variance.
  const PERF_SEED = 0xfee15ca5;
  const config = buildBattleConfig(PERF_SEED);

  const clock = createClock();
  const battleScene: BattleScene = createBattleScene({
    config,
    clock,
    attachRender: true,
    startTick: 0,
  });
  if (battleScene.renderRoot) scene.add(battleScene.renderRoot);
  battleScene.start();

  setStatus(
    `running ${SIM_TICKS} ticks (${SIM_SECONDS}s) × ${config.factions.length} factions × ${SHIPS_PER_FACTION} ships…`,
  );

  // Wall-clock reads are render-side here (determinism.md scopes the
  // determinism contract to core/galaxy/battle/session) — no lint
  // override needed.
  const samples: number[] = [];
  let lastFrameT = performance.now();
  const startedAt = lastFrameT;
  let finalized = false;

  clock.setRenderCallback(() => {
    battleScene.renderUpdate(camera);
    renderer.render(scene, camera);

    const t = performance.now();
    const dt = t - lastFrameT;
    lastFrameT = t;

    const tick = battleScene.getCurrentTick();
    if (tick < WARMUP_TICKS) return; // GL warmup, JIT, instance growth
    if (tick >= SIM_TICKS) {
      if (!finalized) finalize(t);
      return;
    }
    samples.push(dt);
  });

  function finalize(endT: number): void {
    finalized = true;
    clock.stop();

    const sorted = [...samples].sort((a, b) => a - b);
    const meanMs = samples.reduce((a, b) => a + b, 0) / Math.max(samples.length, 1);
    const maxMs = sorted[sorted.length - 1] ?? 0;
    const p99Ms = percentile(sorted, 0.99);
    // 1st-percentile FPS = FPS at the 99th-percentile frame time (the
    // slow tail). More stable than `1000 / max` which is a single sample.
    const p1Fps = p99Ms > 0 ? 1000 / p99Ms : 0;
    const minFps = maxMs > 0 ? 1000 / maxMs : 0;
    const meanFps = meanMs > 0 ? 1000 / meanMs : 0;

    const report: PerfReport = {
      schemaVersion: 1,
      userAgent: navigator.userAgent,
      scenario: {
        seed: PERF_SEED,
        shipsPerFaction: SHIPS_PER_FACTION,
        factionCount: config.factions.length,
        totalShips: SHIPS_PER_FACTION * config.factions.length,
        simSeconds: SIM_SECONDS,
        simTicks: SIM_TICKS,
        warmupTicks: WARMUP_TICKS,
      },
      samples,
      meanFps,
      minFps,
      p1Fps,
      p99FrameMs: p99Ms,
      maxFrameMs: maxMs,
      wallClockMs: endT - startedAt,
      endedAtTick: battleScene.getCurrentTick(),
    };
    window.__perf__ = report;
    setStatus(
      `done — mean ${meanFps.toFixed(1)} fps / min ${minFps.toFixed(1)} fps / p1 ${p1Fps.toFixed(1)} fps`,
    );
  }

  // Drive the rAF loop. main.ts calls clock.start() last so the render
  // callback is wired before the first frame; mirroring that order
  // keeps the harness's startup identical to production.
  clock.start();
}

void main().catch((e: unknown) => {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  window.__perf_error__ = msg;
  setStatus(`error: ${msg}`);
});
