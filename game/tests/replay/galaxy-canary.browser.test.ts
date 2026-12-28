// @vitest-environment node
//
// Galaxy replay-hash determinism canary (cross-browser via Playwright).
//
// This proves the galaxy sim is BIT-IDENTICAL across browsers by running one
// recorded command-stream fixture (tests/fixtures/replays/v1-mp-galaxy-ai.json)
// in headless Chromium AND Firefox, capturing per-tick state hashes on each
// engine, and asserting they are byte-identical — and identical to the Node-side
// hash list too.
//
// Two session topologies run per engine:
//   - loopbackAi : single-player [LocalHumanPeer, AiPeer]. Carries AI peer
//                  commands, so this assertion is the ai.md state-hash invariant
//                  "across browsers, not just within one runtime".
//   - webrtcHost : multiplayer host of a 2-client [LocalHumanPeer, WebRtcPeer]
//                  session over a fake-DataChannel loopback. (host ≡ guest is
//                  also checked per engine.)
//
// On divergence, `formatDivergence` (@core/replay) points at the FIRST diverging
// tick and dumps the canonical GalaxyState on both sides — enough to find the
// cause.
//
// Excluded from the default `pnpm test` run (which must not download browser
// binaries). Runs via `pnpm test:determinism` — the determinism Vitest config
// already globs tests/replay/** — and in the `determinism` CI job, which
// installs both Chromium and Firefox.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium, firefox, type Browser, type BrowserType } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { findFirstDivergence, formatDivergence, type TickHash } from '@core/replay';
import { validateGalaxyReplayFixture, type GalaxyReplayFixture } from '@galaxy/replay';

import { runAllVehicles, type AllVehicleHashes } from './galaxyReplayVehicles';
import type { GalaxyBrowserReport } from './galaxy-canary-harness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests/fixtures/replays/v1-mp-galaxy-ai.json');
const HARNESS_PATH = '/tests/replay/galaxy-canary-harness.html';

let viteServer: ViteDevServer;
let baseUrl: string;
let nodeHashes: AllVehicleHashes;
let chromiumReport: GalaxyBrowserReport;
let firefoxReport: GalaxyBrowserReport;

function loadFixture(): GalaxyReplayFixture {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as GalaxyReplayFixture;
  validateGalaxyReplayFixture(fixture);
  return fixture;
}

async function captureFromBrowser(
  browserType: BrowserType,
  label: string,
): Promise<GalaxyBrowserReport> {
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
        Boolean((window as unknown as { __galaxyReplay__?: unknown }).__galaxyReplay__) ||
        Boolean((window as unknown as { __galaxyReplay_error__?: unknown }).__galaxyReplay_error__),
      { timeout: 60_000 },
    );

    const harnessError = await page.evaluate(
      () =>
        (window as unknown as { __galaxyReplay_error__?: string }).__galaxyReplay_error__ ?? null,
    );
    if (harnessError !== null) {
      throw new Error(
        `${label} harness errored: ${harnessError}\n` +
          (errors.length > 0 ? `Console output:\n${errors.join('\n')}` : ''),
      );
    }

    const report = (await page.evaluate(
      () => (window as unknown as { __galaxyReplay__?: GalaxyBrowserReport }).__galaxyReplay__,
    )) as GalaxyBrowserReport | undefined;
    if (!report) {
      throw new Error(`${label} produced no report`);
    }
    return report;
  } finally {
    await browser.close();
  }
}

beforeAll(async () => {
  const fixture = loadFixture();
  // Compute the Node-side hash lists locally so the cross-engine comparison
  // runs even when the determinism job's only artifact is this test's verdict.
  nodeHashes = await runAllVehicles(fixture);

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

  // Capture both engines up front; the per-test assertions below stay atomic.
  [chromiumReport, firefoxReport] = await Promise.all([
    captureFromBrowser(chromium, 'chromium'),
    captureFromBrowser(firefox, 'firefox'),
  ]);
}, 180_000);

afterAll(async () => {
  await viteServer?.close();
});

// Assert two hash lists are identical tick-for-tick, with a first-divergence
// diff on mismatch.
function expectIdentical(
  a: readonly TickHash[],
  b: readonly TickHash[],
  labels: { a: string; b: string },
): void {
  expect(b, `${labels.a} vs ${labels.b}: hash-list length`).toHaveLength(a.length);
  const diverge = findFirstDivergence(a, b);
  if (diverge !== null) {
    throw new Error(formatDivergence(a, b, diverge, labels));
  }
  expect(diverge).toBeNull();
}

describe('galaxy replay-hash canary (cross-browser bit-identity)', () => {
  describe('loopback+AI vehicle (ai.md state-hash invariant across browsers)', () => {
    test('Chromium ≡ Node', () => {
      expectIdentical(nodeHashes.loopbackAi, chromiumReport.loopbackAi, {
        a: 'node',
        b: 'chromium',
      });
    });
    test('Firefox ≡ Node', () => {
      expectIdentical(nodeHashes.loopbackAi, firefoxReport.loopbackAi, {
        a: 'node',
        b: 'firefox',
      });
    });
    test('Chromium ≡ Firefox', () => {
      expectIdentical(chromiumReport.loopbackAi, firefoxReport.loopbackAi, {
        a: 'chromium',
        b: 'firefox',
      });
    });
  });

  describe('WebRtcPeer-driven vehicle (loopback-localhost flavor) across browsers', () => {
    test('Chromium ≡ Node (host)', () => {
      expectIdentical(nodeHashes.webrtcHost, chromiumReport.webrtcHost, {
        a: 'node',
        b: 'chromium',
      });
    });
    test('Firefox ≡ Node (host)', () => {
      expectIdentical(nodeHashes.webrtcHost, firefoxReport.webrtcHost, {
        a: 'node',
        b: 'firefox',
      });
    });
    test('Chromium ≡ Firefox (host)', () => {
      expectIdentical(chromiumReport.webrtcHost, firefoxReport.webrtcHost, {
        a: 'chromium',
        b: 'firefox',
      });
    });
    test('host ≡ guest within each engine (cross-client lockstep)', () => {
      expectIdentical(chromiumReport.webrtcHost, chromiumReport.webrtcGuest, {
        a: 'chromium-host',
        b: 'chromium-guest',
      });
      expectIdentical(firefoxReport.webrtcHost, firefoxReport.webrtcGuest, {
        a: 'firefox-host',
        b: 'firefox-guest',
      });
    });
  });
});
