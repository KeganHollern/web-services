// @vitest-environment node
//
// Battle scene perf smoke. Drives `perf-harness.html` in Playwright
// Chromium with 200 ships per faction (400 total), runs 10 sim seconds
// (300 ticks at 30 Hz), samples render FPS, and asserts the run stays
// inside the budget: mean ≥ 55 fps (5 fps headroom under the 60 fps
// target), min ≥ 30 fps.
//
// If FPS is below budget, do NOT mask it by lowering the threshold here
// — fix the underlying perf issue (frustum culling, instance cap,
// dispose paths). The target is 60 fps with 200–500 ships on a dGPU or
// Apple Silicon.
//
// Hardware-tier assumption:
//   - Local dev: Apple Silicon Mac. Playwright's bundled Chromium runs
//     with the system's Metal-backed GPU even in headless mode (since
//     headless='new' is the Playwright default, GPU acceleration is on).
//   - CI: stock GH Actions runners use SwiftShader for WebGL, which will
//     not meet the budget. Use a computer with a real GPU.
//   - PERF_HEADLESS=0 forces non-headless Chromium for local debugging
//     of perf regressions.
//   - PERF_RECORD_ONLY=1 writes results.json but skips the threshold
//     assertion. Useful for capturing a baseline on a new machine
//     without bouncing CI red.
//
// Output:
//   - tests/perf/results.json — full PerfReport plus thresholds and
//     pass/fail decision. Stays in the working tree, .gitignored.
//
// Excluded from the default `pnpm test` run (which is a fast Node
// Vitest loop and must not download browser binaries). Runs via
// `pnpm test:perf` against `vitest.perf.config.ts`.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import type { PerfReport } from './perf-harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const HARNESS_PATH = '/tests/perf/perf-harness.html';
const RESULTS_PATH = path.join(HERE, 'results.json');

// Mean fps floor — 5 fps headroom under the 60 fps render target.
// Headroom accounts for V8 GC pauses, Three.js instance-buffer regrowth
// on the first capacity bump, and OS scheduling jitter.
const MEAN_FPS_FLOOR = 55;
// Hard minimum — single-frame outliers up to 33 ms are tolerated (one
// dropped V-sync frame from a GC stall). Anything worse than 30 fps
// is a stutter the player will feel.
const MIN_FPS_FLOOR = 30;

const HEADLESS = process.env['PERF_HEADLESS'] !== '0';
const RECORD_ONLY = process.env['PERF_RECORD_ONLY'] === '1';

let viteServer: ViteDevServer;
let baseUrl: string;
let report: PerfReport;
let browser: Browser;

beforeAll(async () => {
  viteServer = await createServer({
    configFile: path.join(REPO_ROOT, 'vite.config.ts'),
    root: REPO_ROOT,
    server: { port: 0 },
    logLevel: 'warn',
  });
  await viteServer.listen();
  const addr = viteServer.httpServer?.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Vite dev server did not expose an address');
  }
  baseUrl = `http://localhost:${addr.port}`;

  // Backend pinning. Headless Chromium on macOS otherwise falls back to
  // a deprecated OpenGL path that runs in software (≈14 fps for the
  // 200v200 scenario, vs 60 fps with hardware Metal). On Linux without
  // a display server, ANGLE-Metal isn't available; let Chromium pick
  // (SwiftShader). Pinning per-platform gets us hardware accel on the
  // local dev box without breaking CI's ubuntu-latest fallback.
  const launchArgs: string[] = ['--ignore-gpu-blocklist'];
  if (process.platform === 'darwin') {
    launchArgs.push('--use-angle=metal', '--enable-gpu-rasterization');
  }

  browser = await chromium.launch({
    headless: HEADLESS,
    args: launchArgs,
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  const consoleAll: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (e) => {
    const line = `[pageerror] ${e.message}`;
    consoleErrors.push(line);
    console.error(line);
  });
  page.on('console', (msg) => {
    const line = `[console.${msg.type()}] ${msg.text()}`;
    consoleAll.push(line);
    if (msg.type() === 'error' || msg.type() === 'warning') {
      console.error(line);
    }
  });

  await page.goto(`${baseUrl}${HARNESS_PATH}`, { waitUntil: 'load' });
  // Long timeout: at our target FPS the 10-sim-second run takes 10
  // wall-seconds, but a software rasteriser can drop to 5–10 fps which
  // pushes the run out to ~30 s. The 120s cap exists so a hung GL
  // context doesn't wedge CI.
  await page.waitForFunction(
    () =>
      Boolean((window as unknown as { __perf__?: unknown }).__perf__) ||
      Boolean((window as unknown as { __perf_error__?: unknown }).__perf_error__),
    null,
    { timeout: 120_000 },
  );

  const harnessError = await page.evaluate(
    () => (window as unknown as { __perf_error__?: string }).__perf_error__ ?? null,
  );
  if (harnessError !== null) {
    throw new Error(
      `perf harness errored: ${harnessError}\n` +
        (consoleErrors.length > 0 ? `Console output:\n${consoleErrors.join('\n')}` : ''),
    );
  }

  const captured = (await page.evaluate(
    () => (window as unknown as { __perf__?: PerfReport }).__perf__,
  )) as PerfReport | undefined;
  if (!captured) throw new Error('perf harness produced no report');
  report = captured;

  // Persist the full report for trend tracking. Drops the raw `samples`
  // array when len > 1024 to keep the file under a few hundred KB —
  // mean / min / p1 / p99 / max are sufficient for trend analysis.
  const serialised = {
    ...report,
    samples:
      report.samples.length > 1024
        ? `[truncated ${report.samples.length} samples]`
        : report.samples,
    thresholds: {
      meanFpsFloor: MEAN_FPS_FLOOR,
      minFpsFloor: MIN_FPS_FLOOR,
    },
    decision: {
      meanPasses: report.meanFps >= MEAN_FPS_FLOOR,
      minPasses: report.minFps >= MIN_FPS_FLOOR,
      recordOnly: RECORD_ONLY,
    },
    capturedAtIso: new Date().toISOString(),
  };
  fs.writeFileSync(RESULTS_PATH, JSON.stringify(serialised, null, 2));

  await context.close();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await viteServer?.close();
});

describe('battle-scene perf smoke (200v200, 10 sim seconds)', () => {
  test('mean render FPS meets the budget', () => {
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping mean assertion (mean=${report.meanFps.toFixed(2)} fps, floor=${MEAN_FPS_FLOOR})`,
      );
      return;
    }
    expect(
      report.meanFps,
      `mean=${report.meanFps.toFixed(2)} fps over ${report.samples.length} frames; floor=${MEAN_FPS_FLOOR} fps. ` +
        `Do NOT mask this by lowering the threshold — fix the underlying perf issue ` +
        `(frustum culling, instance cap, dispose paths).`,
    ).toBeGreaterThanOrEqual(MEAN_FPS_FLOOR);
  });

  test('worst-frame render FPS stays above the stutter floor', () => {
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping min assertion (min=${report.minFps.toFixed(2)} fps, floor=${MIN_FPS_FLOOR})`,
      );
      return;
    }
    expect(
      report.minFps,
      `min=${report.minFps.toFixed(2)} fps (worst single-frame in the run); floor=${MIN_FPS_FLOOR} fps. ` +
        `worst-frame stalls below 30 fps are user-visible stutters and a perf regression.`,
    ).toBeGreaterThanOrEqual(MIN_FPS_FLOOR);
  });

  test('the harness ran the full sample window', () => {
    expect(
      report.endedAtTick,
      `harness ended at tick ${report.endedAtTick}, expected ≥ ${report.scenario.simTicks}`,
    ).toBeGreaterThanOrEqual(report.scenario.simTicks);
    expect(
      report.samples.length,
      `samples=${report.samples.length}; with a ${report.scenario.simSeconds}s window at 60 fps we expect ~${(report.scenario.simSeconds - 1) * 60} frames. ` +
        `Too few samples means the harness exited early (likely a sim-side end-condition firing despite the bumped HP).`,
    ).toBeGreaterThanOrEqual(60); // at minimum 1 sec @ 60 fps post-warmup
  });
});
