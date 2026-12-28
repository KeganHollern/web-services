// Browser-side perf harness for the galaxy tick loop. Mirror of
// `perf-harness.ts` but for the GalaxyScene instead of BattleScene: boots
// the armistice seed, drives `galaxyTick` from `core/clock.ts` at the
// configured speed multiplier, and samples render-frame deltas. The
// Node-side spec (`galaxy-perf.spec.ts`) navigates Playwright Chromium to
// this harness twice — once at 4× for 30 s wall-clock, once at 1× for the
// long-run debt check — and reads the resulting `window.__galaxy_perf__`.
//
// Why a dedicated harness (rather than reusing `?scene=galaxy`):
//   - The Solid time-control bar / FPS HUD / `mountHud` mounts in the real
//     scene mount aren't part of the perf-budget contract and would add
//     measurement noise (DOM mutation cost, signal-driven re-renders).
//   - The harness needs URL-driven `multiplier` + `durationSec` parameters
//     so a single static HTML file covers both scenarios. The dev mount
//     hard-codes `1×` initial.
//   - Sampling is wall-clock (`performance.now`) — that is *fine* here
//     because render is excluded from the determinism contract per
//     determinism.md, but it would be a lint violation if the same code
//     lived under src/core, src/galaxy or src/battle.
//
// What is measured:
//   - `samples[]`: per-render-frame ms-per-frame, captured from the clock's
//     render callback. The first WARMUP_TICKS sim ticks are skipped (GL
//     shader compile, JIT warmup, scene-graph upload).
//   - `meanFps` / `minFps` / `p1Fps`: derived from `samples[]`. p1 is the
//     1st-percentile frame (the slowest 1% boundary) — a more stable
//     lower-bound than `min` which is dominated by single-frame stalls.
//   - `observedTicks` vs `expectedTicks`: `expectedTicks = (wallClockMs /
//     1000) * SIM_TICK_HZ * multiplier`. `observedTicks` is the
//     `galaxy.tick` delta from the warmup boundary to finalize. The 4×
//     scenario asserts the lower bound (the sim "kept up"); the 1×
//     long-run asserts |observed - expected| <= 1 (no debt accumulated).
//
// URL parameters:
//   - `multiplier` ∈ {0.2, 1, 2, 4} — passed to `clock.setMultiplier`.
//     Restricted set so we don't widen `SpeedMultiplier`.
//   - `durationSec` (number) — wall-clock seconds to sample after warmup.
//   - `warmupTicks` (integer) — sim ticks to discard at the head of the
//     run before sampling begins. Default 30 (1 sim second).
//
// Status text is updated every ~5 seconds during the long run so a human
// debugging the spec can see progress without pulling the report.

import { registerAllAssets } from '@assets/index';
import { createClock, SIM_TICK_HZ, type SpeedMultiplier } from '@core/clock';
import { seedArmistice } from '@core/scenarios/armistice';
import { createGalaxyScene, createGalaxyStore, galaxyTick } from '@galaxy/index';
import { attachResizeHandler, createRenderer } from '@render/renderer';
import { createScene } from '@render/scene';

declare global {
  interface Window {
    __galaxy_perf__?: GalaxyPerfReport;
    __galaxy_perf_error__?: string;
  }
}

export type GalaxyPerfReport = {
  readonly schemaVersion: 1;
  readonly userAgent: string;
  readonly scenario: {
    readonly seed: number;
    readonly multiplier: number;
    readonly durationSec: number;
    readonly warmupTicks: number;
    readonly tickRateHz: number;
    readonly planetCount: number;
    readonly fleetCount: number;
    readonly hyperlaneCount: number;
  };
  readonly samples: readonly number[]; // ms per render frame, post-warmup
  readonly meanFps: number;
  readonly minFps: number;
  readonly p1Fps: number;
  readonly p99FrameMs: number;
  readonly maxFrameMs: number;
  readonly wallClockMs: number;
  readonly startedAtTick: number; // tick at the warmup boundary
  readonly endedAtTick: number; // tick at finalize
  readonly observedTicks: number; // endedAtTick - startedAtTick
  readonly expectedTicks: number; // wallClockMs/1000 * SIM_TICK_HZ * multiplier
};

const GALAXY_PERF_SEED = 0xa15ed;

const ALLOWED_MULTIPLIERS: readonly SpeedMultiplier[] = [0.2, 1, 2, 4];

function readMultiplier(raw: string | null): SpeedMultiplier {
  const v = raw === null ? 1 : Number(raw);
  for (const allowed of ALLOWED_MULTIPLIERS) {
    if (allowed === v) return allowed;
  }
  throw new Error(
    `galaxy-perf-harness: multiplier=${raw} not one of ${ALLOWED_MULTIPLIERS.join(', ')}`,
  );
}

function readPositiveNumber(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`galaxy-perf-harness: expected positive number, got ${raw}`);
  }
  return v;
}

function readPositiveInt(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`galaxy-perf-harness: expected non-negative integer, got ${raw}`);
  }
  return v;
}

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[i] as number;
}

async function main(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const MULTIPLIER = readMultiplier(params.get('multiplier'));
  const DURATION_SEC = readPositiveNumber(params.get('durationSec'), 30);
  const WARMUP_TICKS = readPositiveInt(params.get('warmupTicks'), 30);

  setStatus(
    `booting harness (multiplier=${MULTIPLIER}, durationSec=${DURATION_SEC}, warmupTicks=${WARMUP_TICKS})…`,
  );
  registerAllAssets();

  const root = document.getElementById('app');
  if (!root) throw new Error('#app mount point missing');

  const renderer = createRenderer();
  root.appendChild(renderer.domElement);

  const scene = createScene();
  const galaxy = seedArmistice(GALAXY_PERF_SEED, 'charter', 'marshalate');
  const store = createGalaxyStore({ galaxy });
  const galaxyScene = createGalaxyScene({
    store,
    aspect: window.innerWidth / window.innerHeight,
  });
  scene.add(galaxyScene.renderRoot);
  attachResizeHandler(renderer, galaxyScene.camera);

  const clock = createClock();
  // Set the multiplier *before* start() so the very first frame's
  // accumulator math runs at the configured speed.
  clock.setMultiplier(MULTIPLIER);

  // Sim callback drives only the galaxy reducer. The render-side
  // `fleets-met` bus emit is intentionally skipped here — it is observable
  // side effect, not part of the tick-rate budget.
  clock.setSimCallback(() => {
    const { next } = galaxyTick(store.getState().galaxy);
    store.getState().setGalaxy(next);
  });

  const samples: number[] = [];
  let lastFrameT = performance.now();
  let warmupDone = false;
  let startedAtTick = 0;
  let startWall = 0;
  let lastStatusUpdate = lastFrameT;
  let finalized = false;

  clock.setRenderCallback(() => {
    galaxyScene.renderUpdate();
    renderer.render(scene, galaxyScene.camera);

    const t = performance.now();
    const dt = t - lastFrameT;
    lastFrameT = t;

    const tick = store.getState().galaxy.tick;
    if (!warmupDone) {
      if (tick < WARMUP_TICKS) return;
      warmupDone = true;
      startedAtTick = tick;
      startWall = t;
      lastStatusUpdate = t;
      return;
    }

    samples.push(dt);

    // Periodic status update so the long-run scenario isn't a black box.
    if (t - lastStatusUpdate >= 5000) {
      lastStatusUpdate = t;
      const elapsedSec = ((t - startWall) / 1000).toFixed(1);
      setStatus(
        `multiplier=${MULTIPLIER} elapsed=${elapsedSec}s/${DURATION_SEC}s ticks=${tick - startedAtTick} samples=${samples.length}`,
      );
    }

    if (t - startWall >= DURATION_SEC * 1000) {
      if (!finalized) finalize(t, tick);
    }
  });

  function finalize(endT: number, endTick: number): void {
    finalized = true;
    clock.stop();

    const wallClockMs = endT - startWall;
    const observedTicks = endTick - startedAtTick;
    const expectedTicks = (wallClockMs / 1000) * SIM_TICK_HZ * MULTIPLIER;

    const sorted = [...samples].sort((a, b) => a - b);
    const meanMs = samples.reduce((a, b) => a + b, 0) / Math.max(samples.length, 1);
    const maxMs = sorted[sorted.length - 1] ?? 0;
    const p99Ms = percentile(sorted, 0.99);
    const meanFps = meanMs > 0 ? 1000 / meanMs : 0;
    const minFps = maxMs > 0 ? 1000 / maxMs : 0;
    const p1Fps = p99Ms > 0 ? 1000 / p99Ms : 0;

    const report: GalaxyPerfReport = {
      schemaVersion: 1,
      userAgent: navigator.userAgent,
      scenario: {
        seed: GALAXY_PERF_SEED,
        multiplier: MULTIPLIER,
        durationSec: DURATION_SEC,
        warmupTicks: WARMUP_TICKS,
        tickRateHz: SIM_TICK_HZ,
        planetCount: galaxy.planets.length,
        fleetCount: galaxy.fleets.length,
        hyperlaneCount: galaxy.hyperlanes.length,
      },
      samples,
      meanFps,
      minFps,
      p1Fps,
      p99FrameMs: p99Ms,
      maxFrameMs: maxMs,
      wallClockMs,
      startedAtTick,
      endedAtTick: endTick,
      observedTicks,
      expectedTicks,
    };
    window.__galaxy_perf__ = report;
    setStatus(
      `done — mean ${meanFps.toFixed(1)} fps / p1 ${p1Fps.toFixed(1)} fps / observed ${observedTicks} vs expected ${expectedTicks.toFixed(1)} ticks (wall ${(wallClockMs / 1000).toFixed(2)}s)`,
    );
  }

  clock.start();
}

void main().catch((e: unknown) => {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  window.__galaxy_perf_error__ = msg;
  setStatus(`error: ${msg}`);
});
