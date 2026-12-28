// @vitest-environment node
//
// Galaxy replay-hash determinism canary (Node-side / intra-process).
//
// The fast Node companion to the cross-browser test
// (tests/replay/galaxy-canary.browser.test.ts). This file runs in the default
// `pnpm test` lint-test job (it lives at the top of tests/, NOT under
// tests/replay/, so it is not in the determinism-config-only glob) and asserts
// the intra-process invariants that don't need a browser:
//
//   1. The committed fixture (tests/fixtures/replays/v1-mp-galaxy-ai.json) is
//      byte-for-byte what `buildGalaxyReplayFixture()` produces, so the
//      recorded scenario can never silently drift from its generator. (Set
//      REGEN_GALAXY_REPLAY_FIXTURE=1 to rewrite it after an intentional
//      change — a load-bearing decision per docs/determinism.md.)
//   2. Both vehicles are internally deterministic: two intra-process runs
//      produce identical per-tick hash lists.
//   3. The WebRtc 2-client vehicle commits bit-identical per-tick state on the
//      host and the guest (cross-client lockstep, asserted here over the
//      fixture).
//   4. The hash lists are non-degenerate (many distinct fingerprints) so the
//      equality assertions above can't pass vacuously.
//   5. Golden final-state hashes per vehicle, pinning the scenario against
//      accidental cross-PR drift (the golden idiom).
//
// Cross-ENGINE byte-identity (Chromium ≡ Firefox ≡ Node) is the browser test's
// job; this file is the determinism floor and the coverage vehicle for
// `src/galaxy/replay/`.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, test } from 'vitest';

import { findFirstDivergence, formatDivergence } from '@core/replay';
import { validateGalaxyReplayFixture, type GalaxyReplayFixture } from '@galaxy/replay';

import { buildGalaxyReplayFixture } from './replay/galaxyReplayFixture.gen';
import {
  runLoopbackAiVehicle,
  runLoopbackAiVehicleDetailed,
  runWebRtcVehicle,
} from './replay/galaxyReplayVehicles';

const FIXTURE_PATH = path.resolve(process.cwd(), 'tests/fixtures/replays/v1-mp-galaxy-ai.json');

// Stable serialization used for the committed file (2-space indent + trailing
// newline). Kept in one place so the write path and the drift guard agree.
function serializeFixture(fixture: GalaxyReplayFixture): string {
  return JSON.stringify(fixture, null, 2) + '\n';
}

function loadCommittedFixture(): GalaxyReplayFixture {
  const built = buildGalaxyReplayFixture();
  const serialized = serializeFixture(built);

  const regen = process.env.REGEN_GALAXY_REPLAY_FIXTURE === '1';
  const exists = fs.existsSync(FIXTURE_PATH);
  if (regen || !exists) {
    fs.mkdirSync(path.dirname(FIXTURE_PATH), { recursive: true });
    fs.writeFileSync(FIXTURE_PATH, serialized, 'utf8');
  }
  const raw = fs.readFileSync(FIXTURE_PATH, 'utf8');
  return JSON.parse(raw) as GalaxyReplayFixture;
}

// ───────────────────────────────────────────────────────────────────────────
// Golden final-state hashes. Captured on the first green run and committed.
// Regenerating is a load-bearing decision (docs/determinism.md):
// when the fixture, sixSystem scenario, or AI policy legitimately changes,
// these update in the same PR with a justification in the description.
//
// To (re)capture: set both to '' locally, run this file, copy the printed
// values from the failure message.
//
// What the goldens depend on, besides the fixture: the charter stream issues a
// multi-hop `route-fleet` (system-00 → planet-02 via system-01), which adds the
// new `Fleet.route` field to the canonical hash and drives the tick reducer's
// `advanceRoutedDockedFleets` continuation.
//
// The AI's decisions only move GOLDEN_LOOPBACK_AI_FINAL. If the human-only
// WebRtc golden moves too, the rules or the hash changed, not just the AI.
//
// Every field of `GalaxyState` that canonicalize.ts feeds into the hash (such as
// `Planet.occupationResistance`) moves both goldens when it is added or changed.
// ───────────────────────────────────────────────────────────────────────────
// Explicit `: string` widens the type so the `=== ''` capture-mode check below
// is legal (else TS narrows to the literal and flags it as no-overlap) — same
// idiom as src/ai/__tests__/state-hash.test.ts's GOLDEN_HASH.
//
// Side and era ids are part of the hash too (docs/determinism.md).
const GOLDEN_LOOPBACK_AI_FINAL: string = '6efe64791b24f875';
const GOLDEN_WEBRTC_HOST_FINAL: string = '71eed519c1e968c7';

function lastHash(hashes: readonly { readonly hash: string }[]): string {
  const last = hashes[hashes.length - 1];
  if (last === undefined) throw new Error('empty hash list');
  return last.hash;
}

describe('galaxy replay canary (Node intra-process)', () => {
  test('committed fixture matches its generator (no silent drift)', () => {
    const built = buildGalaxyReplayFixture();
    validateGalaxyReplayFixture(built);
    const committed = loadCommittedFixture();
    // Normalize both through JSON so the comparison is value-equality on the
    // exact bytes that ship, not on TS-side object identity / key order.
    expect(JSON.parse(JSON.stringify(built))).toEqual(committed);
  });

  test('loopback+AI vehicle is deterministic across two runs (and the AI participates)', async () => {
    const fixture = loadCommittedFixture();
    const a = await runLoopbackAiVehicleDetailed(fixture);
    const b = await runLoopbackAiVehicleDetailed(fixture);
    expect(a.hashes).toHaveLength(fixture.frames);
    expect(b.hashes).toHaveLength(fixture.frames);
    const diverge = findFirstDivergence(a.hashes, b.hashes);
    if (diverge !== null) {
      throw new Error(formatDivergence(a.hashes, b.hashes, diverge, { a: 'run-A', b: 'run-B' }));
    }
    expect(diverge).toBeNull();
    // Non-vacuity: the AI peer must have actually issued commands, else the
    // cross-browser AI-determinism assertion would be testing an idle AI.
    expect(a.aiCommandCount).toBeGreaterThan(0);
    expect(b.aiCommandCount).toBe(a.aiCommandCount);
  }, 30_000);

  test('WebRtc vehicle: host ≡ guest, and deterministic across two runs', async () => {
    const fixture = loadCommittedFixture();
    const run1 = await runWebRtcVehicle(fixture);
    const run2 = await runWebRtcVehicle(fixture);

    expect(run1.host).toHaveLength(fixture.frames);
    expect(run1.guest).toHaveLength(fixture.frames);

    // Cross-client lockstep: the two clients commit identical per-tick state.
    const clientDiverge = findFirstDivergence(run1.host, run1.guest);
    if (clientDiverge !== null) {
      throw new Error(
        formatDivergence(run1.host, run1.guest, clientDiverge, {
          a: 'host',
          b: 'guest',
        }),
      );
    }
    expect(clientDiverge).toBeNull();

    // Intra-process determinism across two runs (host side).
    expect(findFirstDivergence(run1.host, run2.host)).toBeNull();
  }, 30_000);

  test('hash lists are non-degenerate (many distinct fingerprints)', async () => {
    const fixture = loadCommittedFixture();
    const loop = await runLoopbackAiVehicle(fixture);
    const web = await runWebRtcVehicle(fixture);
    // The economy ticks every tick (credits move) so virtually every tick is a
    // distinct state. A generous floor catches a regression that collapses the
    // canary's resolution (e.g. a stalled gate hashing a frozen state).
    const loopDistinct = new Set(loop.map((h) => h.hash)).size;
    const webDistinct = new Set(web.host.map((h) => h.hash)).size;
    expect(loopDistinct).toBeGreaterThanOrEqual(fixture.frames / 2);
    expect(webDistinct).toBeGreaterThanOrEqual(fixture.frames / 2);
  }, 30_000);

  test('golden final-state hashes per vehicle', async () => {
    const fixture = loadCommittedFixture();
    const loop = await runLoopbackAiVehicle(fixture);
    const web = await runWebRtcVehicle(fixture);
    const loopFinal = lastHash(loop);
    const webFinal = lastHash(web.host);

    if (GOLDEN_LOOPBACK_AI_FINAL === '' || GOLDEN_WEBRTC_HOST_FINAL === '') {
      throw new Error(
        `golden hashes not yet committed. Capture these into the constants:\n` +
          `  GOLDEN_LOOPBACK_AI_FINAL = '${loopFinal}'\n` +
          `  GOLDEN_WEBRTC_HOST_FINAL = '${webFinal}'`,
      );
    }
    expect(loopFinal).toBe(GOLDEN_LOOPBACK_AI_FINAL);
    expect(webFinal).toBe(GOLDEN_WEBRTC_HOST_FINAL);
  }, 30_000);
});
