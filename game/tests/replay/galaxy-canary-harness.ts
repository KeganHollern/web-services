// Browser-side harness for the cross-browser galaxy determinism canary. Loaded
// by `galaxy-canary-harness.html` inside a Playwright-driven browser; the
// Node-side test (tests/replay/galaxy-canary.browser.test.ts) waits for
// `window.__galaxyReplay__` / `window.__galaxyReplay_error__` and compares each
// vehicle's per-tick hash list against the Node-side list it computed locally,
// in BOTH Chromium and Firefox.
//
// This file is deliberately thin: it fetches the committed fixture JSON (the
// SAME bytes Node reads) and runs `runAllVehicles` — the shared driving rig in
// `galaxyReplayVehicles.ts` that both Node and the browser execute, so a hash
// divergence can only come from the engine, never from two copies of the rig.
//
// Per sessions.md / ai.md: the loopback+AI vehicle proves the AI state-hash
// invariant holds across browsers, and the WebRtc vehicle proves the
// WebRtcPeer-driven lockstep path is engine-stable too.

import type { TickHash } from '@core/replay/hash';
import { validateGalaxyReplayFixture, type GalaxyReplayFixture } from '@galaxy/replay';

import { runAllVehicles } from './galaxyReplayVehicles';

declare global {
  interface Window {
    __galaxyReplay__?: GalaxyBrowserReport;
    __galaxyReplay_error__?: string;
  }
}

export type GalaxyBrowserReport = {
  readonly schemaVersion: 1;
  readonly userAgent: string;
  readonly fixtureName: string;
  readonly loopbackAi: readonly TickHash[];
  readonly webrtcHost: readonly TickHash[];
  readonly webrtcGuest: readonly TickHash[];
};

const FIXTURE_URL = '/tests/fixtures/replays/v1-mp-galaxy-ai.json';

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

async function loadFixture(): Promise<GalaxyReplayFixture> {
  // Vite serves the repo root, so the fixture is reachable at FIXTURE_URL. The
  // Node-side test sets up the same Vite server.
  const res = await fetch(FIXTURE_URL, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`loadFixture: HTTP ${res.status} ${res.statusText} fetching ${FIXTURE_URL}`);
  }
  const fixture = (await res.json()) as GalaxyReplayFixture;
  validateGalaxyReplayFixture(fixture);
  return fixture;
}

async function main(): Promise<void> {
  setStatus('loading fixture…');
  const fixture = await loadFixture();
  setStatus(`running ${fixture.frames} frames × 2 vehicles…`);
  const { loopbackAi, webrtcHost, webrtcGuest } = await runAllVehicles(fixture);
  const report: GalaxyBrowserReport = {
    schemaVersion: 1,
    userAgent: navigator.userAgent,
    fixtureName: fixture.name,
    loopbackAi,
    webrtcHost,
    webrtcGuest,
  };
  window.__galaxyReplay__ = report;
  setStatus(
    `done (loopbackAi=${loopbackAi.length}, webrtcHost=${webrtcHost.length}, webrtcGuest=${webrtcGuest.length})`,
  );
}

void main().catch((e: unknown) => {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
  window.__galaxyReplay_error__ = msg;
  setStatus(`error: ${msg}`);
});
