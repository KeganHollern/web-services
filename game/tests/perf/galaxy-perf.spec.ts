// @vitest-environment node
//
// Galaxy-tick perf smoke.
//
// Two scenarios driven through the same `galaxy-perf-harness.html`:
//   1. **4× sustained tick rate (30 s wall-clock).** Sets the clock
//      multiplier to 4× and verifies the galaxy reducer keeps up with
//      the wall-clock tick budget — i.e. `observedTicks >=
//      expectedTicks * (1 - TOLERANCE_FRAC)` where
//      `expectedTicks = wallSec * 30 Hz * multiplier`. Render FPS is
//      checked alongside (mean ≥ 50, p1 ≥ 50 - TOLERANCE_PCT) so a slow
//      sim that the renderer recovered from doesn't slip through.
//   2. **1× no-debt long run (5 min wall-clock).** Verifies the clock's
//      accumulator + the galaxy reducer don't fall behind over a long
//      window. The final tick count has to match to within 1 tick. The
//      `MAX_FRAME_MS` cap inside `core/clock.ts` would *cause* sim debt
//      if a frame stretched past 250 ms; this test surfaces that as a bug
//      rather than letting it silently mask.
//
// Output: `tests/perf/galaxy-results.json` — both scenarios' reports
// + thresholds + decision booleans.
//
// Hardware-tier note: same caveat as `battle-perf.spec.ts` — stock GitHub
// Actions runners use SwiftShader for WebGL, which can drop render FPS
// below the 50 fps floor even on a 20-planet scene. The Node-driven
// `tryAdvance` cadence in `core/clock.ts` does not depend on GPU
// throughput, but if the runner CPU is contended the rAF cadence stalls
// and the no-debt assertion fires. `PERF_RECORD_ONLY=1` skips the
// assertions.
//
// Excluded from the default `pnpm test` run; runs via `pnpm test:perf`.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type BrowserContext } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import type { GalaxyPerfReport } from './galaxy-perf-harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const HARNESS_PATH = '/tests/perf/galaxy-perf-harness.html';
const RESULTS_PATH = path.join(HERE, 'galaxy-results.json');

// FPS floor for the 4× scenario. p1 (1st-percentile) is the more honest
// "throughout" measurement than `min`, which is dominated by single-frame
// GC stalls; so both `mean` and `p1` are compared to 50, with a 5%
// downside band on `p1` (matching the tick tolerance).
const FPS_FLOOR_4X = 50;
const FPS_TOLERANCE_FRAC = 0.05;

// Tick-budget tolerance for the 4× scenario. 5% of expected. A
// systematic 5% slip is well below the threshold where a player would
// notice (the time-control bar would still feel "fast enough"); below
// this, the scheduler is keeping up.
const TICK_TOLERANCE_FRAC_4X = 0.05;

// Long-run knobs. Default 5 min; overridable via env so a dev iterating
// on the harness can shrink the loop without editing the spec. Don't
// widen the 1-tick budget.
const LONG_RUN_DEFAULT_SECONDS = 300;
const LONG_RUN_SECONDS = (() => {
  const raw = process.env['GALAXY_PERF_LONG_RUN_SECONDS'];
  if (raw === undefined) return LONG_RUN_DEFAULT_SECONDS;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`GALAXY_PERF_LONG_RUN_SECONDS must be a positive number, got ${raw}`);
  }
  return v;
})();
const LONG_RUN_TICK_TOLERANCE = 1;

const SHORT_RUN_SECONDS = 30;
const SHORT_RUN_MULTIPLIER = 4;

const HEADLESS = process.env['PERF_HEADLESS'] !== '0';
const RECORD_ONLY = process.env['PERF_RECORD_ONLY'] === '1';

// Per-scenario timeout. Vite startup + Chromium launch + harness boot +
// scenario duration + finalize, with generous slack for a contended CI
// runner. The long run is `LONG_RUN_SECONDS + 120s` slack so a 5-minute
// run waits up to 7 minutes total.
function harnessTimeoutMs(scenarioSeconds: number): number {
  return scenarioSeconds * 1000 + 120_000;
}

let viteServer: ViteDevServer;
let browser: Browser;
let context: BrowserContext;
let baseUrl: string;
const resultsAccumulator: Record<string, unknown> = {};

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

  // Backend pinning matches `battle-perf.spec.ts` so the two perf specs
  // are calibrated against the same Chromium/GPU configuration. The
  // galaxy scene is GPU-light (20 planets + a starfield), so pinning is
  // less load-bearing than for the 400-ship battle case, but consistency
  // helps when comparing trend artifacts between the two.
  const launchArgs: string[] = ['--ignore-gpu-blocklist'];
  if (process.platform === 'darwin') {
    launchArgs.push('--use-angle=metal', '--enable-gpu-rasterization');
  }

  browser = await chromium.launch({
    headless: HEADLESS,
    args: launchArgs,
  });
  context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });

  // Truncate the results file at the start of the run so a partial run
  // (only the short scenario completed) doesn't leave a misleadingly
  // complete file from a previous invocation. Each scenario's beforeAll
  // appends its slice and rewrites.
  if (fs.existsSync(RESULTS_PATH)) fs.rmSync(RESULTS_PATH);
}, 120_000);

afterAll(async () => {
  await context?.close();
  await browser?.close();
  await viteServer?.close();
});

async function runHarness(opts: {
  readonly multiplier: number;
  readonly durationSec: number;
  readonly warmupTicks?: number;
}): Promise<GalaxyPerfReport> {
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on('pageerror', (e) => {
    const line = `[pageerror] ${e.message}`;
    consoleErrors.push(line);
    console.error(line);
  });
  page.on('console', (msg) => {
    const line = `[console.${msg.type()}] ${msg.text()}`;
    if (msg.type() === 'error' || msg.type() === 'warning') {
      console.error(line);
    }
  });

  const url = new URL(`${baseUrl}${HARNESS_PATH}`);
  url.searchParams.set('multiplier', String(opts.multiplier));
  url.searchParams.set('durationSec', String(opts.durationSec));
  if (opts.warmupTicks !== undefined) {
    url.searchParams.set('warmupTicks', String(opts.warmupTicks));
  }

  await page.goto(url.toString(), { waitUntil: 'load' });

  // The harness signals completion by setting `__galaxy_perf__` (or
  // `__galaxy_perf_error__` on failure). Wait window covers warmup +
  // sample window + a generous tail for finalize / GC.
  const waitTimeoutMs = harnessTimeoutMs(opts.durationSec);
  await page.waitForFunction(
    () =>
      Boolean((window as unknown as { __galaxy_perf__?: unknown }).__galaxy_perf__) ||
      Boolean((window as unknown as { __galaxy_perf_error__?: unknown }).__galaxy_perf_error__),
    null,
    { timeout: waitTimeoutMs },
  );

  const harnessError = await page.evaluate(
    () => (window as unknown as { __galaxy_perf_error__?: string }).__galaxy_perf_error__ ?? null,
  );
  if (harnessError !== null) {
    await page.close();
    throw new Error(
      `galaxy perf harness errored: ${harnessError}\n` +
        (consoleErrors.length > 0 ? `Console output:\n${consoleErrors.join('\n')}` : ''),
    );
  }

  const captured = (await page.evaluate(
    () => (window as unknown as { __galaxy_perf__?: GalaxyPerfReport }).__galaxy_perf__,
  )) as GalaxyPerfReport | undefined;
  if (!captured) {
    await page.close();
    throw new Error('galaxy perf harness produced no report');
  }
  await page.close();
  return captured;
}

function persistResults(): void {
  fs.writeFileSync(RESULTS_PATH, JSON.stringify(resultsAccumulator, null, 2));
}

function summariseSamples(report: GalaxyPerfReport): unknown {
  return {
    ...report,
    samples:
      report.samples.length > 1024
        ? `[truncated ${report.samples.length} samples]`
        : report.samples,
  };
}

// ---------------------------------------------------------------------------
// Scenario 1 — 4× sustained tick rate over 30 s wall-clock.
// ---------------------------------------------------------------------------

describe('galaxy tick keeps up at 4× over 30 s wall-clock', () => {
  let report: GalaxyPerfReport;

  beforeAll(async () => {
    report = await runHarness({
      multiplier: SHORT_RUN_MULTIPLIER,
      durationSec: SHORT_RUN_SECONDS,
    });
    resultsAccumulator['shortRun4x'] = {
      ...(summariseSamples(report) as object),
      thresholds: {
        fpsFloor: FPS_FLOOR_4X,
        fpsToleranceFrac: FPS_TOLERANCE_FRAC,
        tickToleranceFrac: TICK_TOLERANCE_FRAC_4X,
      },
      decision: {
        ticksPasses: report.observedTicks >= report.expectedTicks * (1 - TICK_TOLERANCE_FRAC_4X),
        meanFpsPasses: report.meanFps >= FPS_FLOOR_4X,
        p1FpsPasses: report.p1Fps >= FPS_FLOOR_4X * (1 - FPS_TOLERANCE_FRAC),
        recordOnly: RECORD_ONLY,
      },
      capturedAtIso: new Date().toISOString(),
    };
    persistResults();
  }, harnessTimeoutMs(SHORT_RUN_SECONDS));

  test('observed ticks meet 4× wall-clock budget within tolerance', () => {
    const minTicks = report.expectedTicks * (1 - TICK_TOLERANCE_FRAC_4X);
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping ticks assertion (observed=${report.observedTicks}, expected=${report.expectedTicks.toFixed(1)}, floor=${minTicks.toFixed(1)})`,
      );
      return;
    }
    expect(
      report.observedTicks,
      `observed=${report.observedTicks} ticks; expected≈${report.expectedTicks.toFixed(1)} ` +
        `(wall=${(report.wallClockMs / 1000).toFixed(2)}s × ${report.scenario.tickRateHz}Hz × ${report.scenario.multiplier}×); ` +
        `floor=${minTicks.toFixed(1)} (${(TICK_TOLERANCE_FRAC_4X * 100).toFixed(0)}% tolerance). ` +
        `If this fails, the galaxy reducer + clock are not keeping up at 4× — fix the underlying cost ` +
        `before merging (do NOT relax the tolerance).`,
    ).toBeGreaterThanOrEqual(minTicks);
  });

  test('mean render FPS stays at or above the 4× scenario floor', () => {
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping mean FPS assertion (mean=${report.meanFps.toFixed(2)} fps, floor=${FPS_FLOOR_4X})`,
      );
      return;
    }
    expect(
      report.meanFps,
      `mean=${report.meanFps.toFixed(2)} fps over ${report.samples.length} frames; floor=${FPS_FLOOR_4X} fps. ` +
        `Galaxy at 4× should comfortably exceed this on a real GPU; investigate before relaxing.`,
    ).toBeGreaterThanOrEqual(FPS_FLOOR_4X);
  });

  test('1st-percentile render FPS stays within tolerance band', () => {
    const floor = FPS_FLOOR_4X * (1 - FPS_TOLERANCE_FRAC);
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping p1 FPS assertion (p1=${report.p1Fps.toFixed(2)} fps, floor=${floor.toFixed(2)})`,
      );
      return;
    }
    expect(
      report.p1Fps,
      `p1=${report.p1Fps.toFixed(2)} fps (slowest 1% boundary); floor=${floor.toFixed(2)} fps ` +
        `(${FPS_FLOOR_4X} − ${(FPS_TOLERANCE_FRAC * 100).toFixed(0)}%). ` +
        `Sustained dips below this floor mean the player is feeling jank — fix root cause.`,
    ).toBeGreaterThanOrEqual(floor);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 — 1× long-run no-debt check (default 5 min wall-clock).
// ---------------------------------------------------------------------------

describe('galaxy tick accumulates no sim debt at 1× over long run', () => {
  let report: GalaxyPerfReport;

  beforeAll(async () => {
    report = await runHarness({
      multiplier: 1,
      durationSec: LONG_RUN_SECONDS,
    });
    resultsAccumulator['longRun1x'] = {
      ...(summariseSamples(report) as object),
      thresholds: {
        tickTolerance: LONG_RUN_TICK_TOLERANCE,
      },
      decision: {
        debtPasses:
          Math.abs(report.observedTicks - Math.round(report.expectedTicks)) <=
          LONG_RUN_TICK_TOLERANCE,
        recordOnly: RECORD_ONLY,
      },
      capturedAtIso: new Date().toISOString(),
    };
    persistResults();
  }, harnessTimeoutMs(LONG_RUN_SECONDS));

  test('observed ticks match wall-clock expectation within 1 tick', () => {
    // Round expected because wall-clock measurement is fractional but
    // tick count is integer. The harness samples `performance.now` at
    // finalize, so observedTicks is the integer count that landed inside
    // the [start, finalize] window.
    const expectedRounded = Math.round(report.expectedTicks);
    const drift = report.observedTicks - expectedRounded;
    if (RECORD_ONLY) {
      console.log(
        `PERF_RECORD_ONLY=1 — skipping debt assertion (observed=${report.observedTicks}, expectedRounded=${expectedRounded}, drift=${drift}, tolerance=±${LONG_RUN_TICK_TOLERANCE})`,
      );
      return;
    }
    expect(
      Math.abs(drift),
      `observed=${report.observedTicks} ticks; expected≈${report.expectedTicks.toFixed(2)} (rounded=${expectedRounded}); ` +
        `drift=${drift} ticks; tolerance=±${LONG_RUN_TICK_TOLERANCE}. ` +
        `Debt > 1 tick at 1× means the clock fell behind wall-clock — likely a frame stretched past MAX_FRAME_MS (250ms) ` +
        `and the accumulator clamp dropped the overflow. Fix root cause; do NOT widen the tolerance.`,
    ).toBeLessThanOrEqual(LONG_RUN_TICK_TOLERANCE);
  });
});
