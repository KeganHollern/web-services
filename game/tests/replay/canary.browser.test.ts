// @vitest-environment node
// Replay the production tactical battle scene in Node, Chromium and Firefox.
// The existing fixture stays unchanged; this guards the tactical director,
// movement, targeting and damage together across browser engines.
// Run with pnpm test:determinism (also required in CI).

import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium, firefox, type Browser, type BrowserType } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import {
  findFirstDivergence,
  formatDivergence,
  runReplay,
  type ReplayFixture,
  type TickHash,
} from '@core/replay';
import { createBattleReplayHost } from '@battle/replay';

import type { BrowserCanaryReport } from './canary-harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests/fixtures/replay/v0-battle-only.json');
const HARNESS_PATH = '/tests/replay/canary-harness.html';

let viteServer: ViteDevServer;
let baseUrl: string;
let nodeHashes: readonly TickHash[];
let chromiumReport: BrowserCanaryReport;
let firefoxReport: BrowserCanaryReport;

async function captureFromBrowser(
  browserType: BrowserType,
  label: string,
): Promise<BrowserCanaryReport> {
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
        Boolean((window as unknown as { __replay__?: unknown }).__replay__) ||
        Boolean((window as unknown as { __replay_error__?: unknown }).__replay_error__),
      { timeout: 60_000 },
    );

    const harnessError = await page.evaluate(
      () => (window as unknown as { __replay_error__?: string }).__replay_error__ ?? null,
    );
    if (harnessError !== null) {
      throw new Error(
        `${label} harness errored: ${harnessError}\n` +
          (errors.length > 0 ? `Console output:\n${errors.join('\n')}` : ''),
      );
    }

    const report = (await page.evaluate(
      () => (window as unknown as { __replay__?: BrowserCanaryReport }).__replay__,
    )) as BrowserCanaryReport | undefined;
    if (!report) {
      throw new Error(`${label} produced no report`);
    }
    return report;
  } finally {
    await browser.close();
  }
}

function loadFixture(): ReplayFixture {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as ReplayFixture;
}

beforeAll(async () => {
  // Compute the Node-side hash list locally so the cross-engine
  // comparison runs even when the determinism CI job's only artifact is
  // this test's verdict. Doing this in `beforeAll` (not as a separate
  // `test`) keeps the assertion blocks below atomic.
  const fixture = loadFixture();
  nodeHashes = await runReplay(fixture, createBattleReplayHost);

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

  [chromiumReport, firefoxReport] = await Promise.all([
    captureFromBrowser(chromium, 'chromium'),
    captureFromBrowser(firefox, 'firefox'),
  ]);
}, 180_000);

afterAll(async () => {
  await viteServer?.close();
});

describe('replay-hash canary (browser ↔ Node parity)', () => {
  test('Chromium hash list matches Node hash list tick-for-tick', () => {
    const browserHashes = chromiumReport.hashes;
    expect(browserHashes).toHaveLength(nodeHashes.length);

    const diverge = findFirstDivergence(nodeHashes, browserHashes);
    if (diverge !== null) {
      throw new Error(
        formatDivergence(nodeHashes, browserHashes, diverge, {
          a: 'node',
          b: 'chromium',
        }),
      );
    }
    expect(diverge).toBeNull();
  });

  test('Firefox tactical battle replay matches Node tick-for-tick', () => {
    expect(firefoxReport.hashes).toHaveLength(nodeHashes.length);
    const diverge = findFirstDivergence(nodeHashes, firefoxReport.hashes);
    if (diverge !== null) {
      throw new Error(
        formatDivergence(nodeHashes, firefoxReport.hashes, diverge, {
          a: 'node',
          b: 'firefox',
        }),
      );
    }
    expect(diverge).toBeNull();
  });
});
