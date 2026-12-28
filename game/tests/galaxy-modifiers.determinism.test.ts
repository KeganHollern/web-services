// @vitest-environment node
//
// Determinism coverage for the planetary-modifiers feature.
//
// The committed cross-browser canary (tests/galaxy-replay.canary.test.ts +
// tests/replay/galaxy-canary.browser.test.ts) runs the `sixSystem` scenario,
// whose planets carry NO modifiers — so it proves the existing paths are
// untouched, but it does not exercise the modifier code. This file closes that
// gap WITHOUT committing a second brittle golden: it reuses the exact same
// headless vehicles over a sixSystem galaxy AUGMENTED with modifiers on the
// actively-played planets, and asserts:
//
//   1. Intra-process determinism — two runs of the modifier galaxy produce
//      bit-identical per-tick hash lists. (The modifier math is integer add +
//      `Math.floor` over bounded products + the already-wrapped `safeSqrt`; the
//      primitives are the same ones the committed browser canary already proves
//      byte-identical across Chromium / Firefox / Node, so intra-process
//      stability here is the remaining thing to pin.)
//   2. Non-vacuity — the modifier run DIVERGES from the no-modifier baseline,
//      proving the modifiers actually reach hashed outputs (credits via
//      trade-hub, build ticks via shipyard, enqueue cost via foundry, capture
//      progress via fortress) rather than silently no-op'ing.
//   3. Cross-client lockstep — the WebRtc 2-client vehicle commits identical
//      per-tick state on host and guest with the modifiers in play.
//
// `sensor-array` is intentionally NOT covered here: it is presentation-only
// (galaxy/visibility.ts), never enters the canonical hash, and is unit-tested in
// src/galaxy/__tests__/visibility.test.ts instead.

import { describe, expect, test } from 'vitest';

import { findFirstDivergence, formatDivergence } from '@core/replay';
import type { GalaxyState, Planet, PlanetModifierId } from '@core/types';
import type { GalaxyReplayFixture } from '@galaxy/replay';

import { buildGalaxyReplayFixture } from './replay/galaxyReplayFixture.gen';
import { runLoopbackAiVehicle, runWebRtcVehicle } from './replay/galaxyReplayVehicles';

// Modifiers to graft onto the actively-played sixSystem planets. Chosen so every
// hash-affecting lever fires during the recorded run:
//   - planet-00 (charter home; charter queues + cancels builds here):
//       foundry   → discounted enqueue cost (BuildOrder.creditsPaid + credits)
//       shipyard  → reduced BuildOrder.ticksRemaining
//       trade-hub → +income every economy tick
//   - planet-02 (neutral; charter routes a fleet here to capture it):
//       fortress  → raised capture floor → changed captureProgress
const PLANET_MODIFIERS: Readonly<Record<string, readonly PlanetModifierId[]>> = {
  'planet-00': ['foundry', 'shipyard', 'trade-hub'],
  'planet-02': ['fortress'],
};

function withModifiers(state: GalaxyState): GalaxyState {
  const clone = structuredClone(state) as GalaxyState;
  const planets = clone.planets.map((p: Planet) => {
    const mods = PLANET_MODIFIERS[p.id];
    return mods === undefined ? p : { ...p, modifiers: mods };
  });
  return { ...clone, planets };
}

function modifierFixture(): GalaxyReplayFixture {
  const base = buildGalaxyReplayFixture();
  return {
    ...base,
    name: 'modifiers-determinism',
    initialState: withModifiers(base.initialState),
  };
}

describe('planetary modifiers — determinism coverage', () => {
  test('the modifier galaxy is deterministic across two loopback runs', async () => {
    const fixture = modifierFixture();
    const a = await runLoopbackAiVehicle(fixture);
    const b = await runLoopbackAiVehicle(fixture);
    expect(a).toHaveLength(fixture.frames);
    const diverge = findFirstDivergence(a, b);
    if (diverge !== null) {
      throw new Error(formatDivergence(a, b, diverge, { a: 'run-A', b: 'run-B' }));
    }
    expect(diverge).toBeNull();
  }, 30_000);

  test('modifiers actually change hashed outputs (diverges from the no-modifier baseline)', async () => {
    const baseline = await runLoopbackAiVehicle(buildGalaxyReplayFixture());
    const modified = await runLoopbackAiVehicle(modifierFixture());
    expect(modified).toHaveLength(baseline.length);
    // Some tick must differ — otherwise the modifiers are silently no-op'ing.
    const diverge = findFirstDivergence(baseline, modified);
    expect(diverge).not.toBeNull();
  }, 30_000);

  test('WebRtc vehicle stays in lockstep (host ≡ guest) with modifiers in play', async () => {
    const fixture = modifierFixture();
    const run = await runWebRtcVehicle(fixture);
    expect(run.host).toHaveLength(fixture.frames);
    const clientDiverge = findFirstDivergence(run.host, run.guest);
    if (clientDiverge !== null) {
      throw new Error(
        formatDivergence(run.host, run.guest, clientDiverge, {
          a: 'host',
          b: 'guest',
        }),
      );
    }
    expect(clientDiverge).toBeNull();
  }, 30_000);
});
