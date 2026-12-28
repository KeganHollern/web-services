// @vitest-environment node
//
// Cross-browser determinism test — drives the harness in headless Chromium
// and headless Firefox via Playwright, asserts byte-identical results, writes
// a verdict report under coverage/determinism/.
//
// This is the foundation of lockstep: if Three.js Vector3 ops, our sim
// systems, or the libm primitives they depend on diverge across browsers,
// lockstep cannot work. After a divergence here, wrap the offending op behind
// a deterministic helper or revisit the determinism contract.
//
// Excluded from the default `pnpm test` run (which is fast Node Vitest and
// must not download browser binaries). Runs via `pnpm test:determinism` and
// in its own CI job.

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { chromium, firefox, type Browser, type BrowserType } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import type { DeterminismReport } from './harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const REPORT_DIR = path.join(REPO_ROOT, 'coverage', 'determinism');
const HARNESS_PATH = '/tests/determinism/harness.html';

let viteServer: ViteDevServer;
let baseUrl: string;
let chromiumReport: DeterminismReport;
let firefoxReport: DeterminismReport;

async function captureFromBrowser(
  browserType: BrowserType,
  label: string,
): Promise<DeterminismReport> {
  const browser: Browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`[pageerror:${label}] ${e.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`[console.error:${label}] ${msg.text()}`);
      }
    });

    await page.goto(`${baseUrl}${HARNESS_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(
      () =>
        Boolean((window as unknown as { __determinism__?: unknown }).__determinism__) ||
        Boolean((window as unknown as { __determinism_error__?: unknown }).__determinism_error__),
      { timeout: 60_000 },
    );

    const harnessError = await page.evaluate(
      () => (window as unknown as { __determinism_error__?: string }).__determinism_error__ ?? null,
    );
    if (harnessError !== null) {
      throw new Error(
        `${label} harness errored: ${harnessError}\n` +
          (errors.length > 0 ? `Console output:\n${errors.join('\n')}` : ''),
      );
    }

    const report = (await page.evaluate(
      () => (window as unknown as { __determinism__?: DeterminismReport }).__determinism__,
    )) as DeterminismReport | undefined;
    if (!report) {
      throw new Error(`${label} produced no report`);
    }
    return report;
  } finally {
    await browser.close();
  }
}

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

  // Run the two browsers in parallel — they're independent, and the sim
  // is small enough that overlap is a clean win.
  [chromiumReport, firefoxReport] = await Promise.all([
    captureFromBrowser(chromium, 'chromium'),
    captureFromBrowser(firefox, 'firefox'),
  ]);

  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(path.join(REPORT_DIR, 'chromium.json'), JSON.stringify(chromiumReport, null, 2));
  await writeFile(path.join(REPORT_DIR, 'firefox.json'), JSON.stringify(firefoxReport, null, 2));
}, 180_000);

afterAll(async () => {
  await viteServer?.close();
});

describe('cross-browser determinism', () => {
  // Each `test` here narrows the comparison to a specific operation family,
  // so a failure points at exactly which primitive diverged. The verdict
  // report at the end lists every operation regardless of pass/fail so the
  // safety-vs-suspect picture is complete even if multiple ops diverge.

  test('Vector3 ops are bit-identical (add / sub / dot / cross / normalize / lerp)', () => {
    expect(chromiumReport.vector3Ops).toEqual(firefoxReport.vector3Ops);
  });

  test('Math.sqrt / Math.cos / Math.sin produce identical bytes for the sim input set', () => {
    expect(chromiumReport.mathPrimitives).toEqual(firefoxReport.mathPrimitives);
  });

  test('targeting.ts module-load TURN_TRIG is identical per ship class', () => {
    expect(chromiumReport.moduleLoadTrig).toEqual(firefoxReport.moduleLoadTrig);
  });

  test('materializeBattle spawn state is bit-identical', () => {
    expect(chromiumReport.spawnState).toBe(firefoxReport.spawnState);
  });

  test('100 ticks of targeting + movement are bit-identical at every tick', () => {
    const a = chromiumReport.simTickHashes;
    const b = firefoxReport.simTickHashes;
    expect(a.length).toBe(b.length);
    let firstDiverge = -1;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        firstDiverge = i;
        break;
      }
    }
    if (firstDiverge >= 0) {
      throw new Error(
        `Sim diverged at tick ${firstDiverge}. ` +
          `Chromium hash=${a[firstDiverge]}, Firefox hash=${b[firstDiverge]}. ` +
          `See coverage/determinism/{chromium,firefox}.json for the full state.`,
      );
    }
    expect(chromiumReport.finalSimState).toBe(firefoxReport.finalSimState);
  });

  test('writes coverage/determinism/verdict.json with per-op safe/suspect verdicts', async () => {
    type Verdict = 'safe' | { suspect: string };
    const verdicts: Record<string, Verdict> = {};

    const eq = (a: string, b: string, label: string): Verdict =>
      a === b ? 'safe' : { suspect: `bytes differ (${label})` };

    for (const op of Object.keys(chromiumReport.vector3Ops)) {
      verdicts[`Vector3.${op}`] = eq(
        chromiumReport.vector3Ops[op] ?? '',
        firefoxReport.vector3Ops[op] ?? '',
        op,
      );
    }
    verdicts['Math.sqrt'] = eq(
      chromiumReport.mathPrimitives.sqrt,
      firefoxReport.mathPrimitives.sqrt,
      'sqrt',
    );
    verdicts['Math.cos'] = eq(
      chromiumReport.mathPrimitives.cos,
      firefoxReport.mathPrimitives.cos,
      'cos',
    );
    verdicts['Math.sin'] = eq(
      chromiumReport.mathPrimitives.sin,
      firefoxReport.mathPrimitives.sin,
      'sin',
    );
    for (const cls of Object.keys(chromiumReport.moduleLoadTrig)) {
      const a = chromiumReport.moduleLoadTrig[cls];
      const b = firefoxReport.moduleLoadTrig[cls];
      if (!a || !b) continue;
      verdicts[`targeting.TURN_TRIG.${cls}.cos`] = eq(a.cos, b.cos, `${cls}.cos`);
      verdicts[`targeting.TURN_TRIG.${cls}.sin`] = eq(a.sin, b.sin, `${cls}.sin`);
    }
    verdicts['materializeBattle.spawnState'] = eq(
      chromiumReport.spawnState,
      firefoxReport.spawnState,
      'spawn',
    );
    verdicts['sim.finalState (100 ticks)'] = eq(
      chromiumReport.finalSimState,
      firefoxReport.finalSimState,
      'final',
    );

    let firstDiverge = -1;
    for (let i = 0; i < chromiumReport.simTickHashes.length; i++) {
      if (chromiumReport.simTickHashes[i] !== firefoxReport.simTickHashes[i]) {
        firstDiverge = i;
        break;
      }
    }
    verdicts['sim.perTickHashes'] =
      firstDiverge < 0 ? 'safe' : { suspect: `first diverging tick: ${firstDiverge}` };

    const allSafe = Object.values(verdicts).every((v) => v === 'safe');
    const summary = {
      generatedAt: new Date().toISOString(),
      allSafe,
      browsers: {
        chromium: chromiumReport.userAgent,
        firefox: firefoxReport.userAgent,
      },
      verdicts,
      notes: [
        'safe = bit-identical between Chromium and Firefox over the harness inputs.',
        'suspect = bytes diverged; the named op needs a wrapped helper or a doc carve-out.',
        'Math.sqrt is IEEE-754-specified (correctly rounded), so divergence here would be a browser-libm bug.',
        'Math.cos / Math.sin are NOT specified to ULP across browsers; safety here is empirical, not by spec.',
        'Projectiles, weapons and damage are covered by tests/replay/canary.browser.test.ts, which runs the whole battle.',
      ],
    };

    await writeFile(path.join(REPORT_DIR, 'verdict.json'), JSON.stringify(summary, null, 2));

    // Mirror the assertion to the verdict so a divergence both fails CI
    // AND is durably recorded. The earlier per-op `test` blocks already
    // surface the specific op; this is the rolled-up signal.
    expect(allSafe, JSON.stringify(verdicts, null, 2)).toBe(true);
  });
});
