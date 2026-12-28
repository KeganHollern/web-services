// Browser-side replay-canary harness. Loaded by `canary-harness.html` inside
// a Playwright-driven browser; the Node-side test
// (tests/replay/canary.browser.test.ts) waits for `window.__replay__` /
// `window.__replay_error__` and compares the harness's hash list against the
// Node-side hash list it computed locally.
//
// Why this exists separately from `tests/determinism/harness.ts`:
//   - That harness fingerprints individual math ops (Vector3, Math.sqrt,
//     Math.cos, etc.) over fixed inputs — it's a *primitive* divergence
//     probe.
//   - This harness drives the FULL sim (BattleScene + Session + Scheduler)
//     over a recorded fixture and emits the same per-tick hashes the
//     Node-side runner emits — it's an *end-to-end* canary.
//   - Both will keep running. The primitive harness catches a libm
//     divergence at exactly the offending op; this canary catches a
//     divergence in the composite sim regardless of which primitive
//     caused it.

import { runReplay, type ReplayFixture, type TickHash } from '@core/replay';
import { createBattleReplayHost } from '@battle/replay';

declare global {
  interface Window {
    __replay__?: BrowserCanaryReport;
    __replay_error__?: string;
  }
}

export type BrowserCanaryReport = {
  readonly schemaVersion: 1;
  readonly userAgent: string;
  readonly fixtureName: string;
  readonly hashes: readonly TickHash[];
};

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

async function loadFixture(): Promise<ReplayFixture> {
  // Vite serves the repo root, so the fixture is reachable at
  // /tests/fixtures/replay/v0-battle-only.json. The Node-side test
  // sets up the same Vite server.
  const res = await fetch('/tests/fixtures/replay/v0-battle-only.json', {
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`loadFixture: HTTP ${res.status} ${res.statusText} fetching fixture`);
  }
  return (await res.json()) as ReplayFixture;
}

async function main(): Promise<void> {
  setStatus('loading fixture…');
  const fixture = await loadFixture();
  setStatus(`running ${fixture.ticks} ticks…`);
  const hashes = await runReplay(fixture, createBattleReplayHost);
  const report: BrowserCanaryReport = {
    schemaVersion: 1,
    userAgent: navigator.userAgent,
    fixtureName: fixture.name,
    hashes,
  };
  window.__replay__ = report;
  setStatus(`done (${hashes.length} ticks)`);
}

void main().catch((e: unknown) => {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  window.__replay_error__ = msg;
  setStatus(`error: ${msg}`);
});
