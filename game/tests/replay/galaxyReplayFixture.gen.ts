// Generator for the committed galaxy fixture
// (tests/fixtures/replays/v1-mp-galaxy-ai.json).
//
// The fixture is built ON TOP of the proven `sixSystem` scenario. Six systems / two
// factions / a chain of lanes + a long one is the smallest topology that exercises
// every AI candidate category, and it already carries a golden in
// `src/ai/__tests__/state-hash.test.ts`, so the AI's behaviour here is
// well-understood.
//
// This generator is the SOURCE that produced the committed JSON. The Node fast
// canary test (tests/galaxy-replay.canary.test.ts) re-runs it and asserts the
// committed JSON is byte-for-byte what this produces, so the fixture can never
// silently drift from its generator. To regenerate after an intentional change,
// run that test with `REGEN_GALAXY_REPLAY_FIXTURE=1` (it rewrites the file).
//
// Both human command streams are hand-validated against the sixSystem entities:
//   - charter (local-human in the loopback vehicle, host in the WebRtc vehicle):
//       queue-build, cancel-build, route-fleet (incl. a MULTI-HOP route that
//       exercises `Fleet.route` + the tick reducer's `advanceRoutedDockedFleets`
//       continuation), split-fleet, transfer-ships, time-control — a
//       representative galaxy + fleet-ops mix.
//   - marshalate (guest human in the WebRtc vehicle only — the AI owns marshalate in
//       the loopback vehicle): queue-build, route-fleet ×2.
// Between the two streams plus the AI's enumerated build/route/deploy/merge,
// the run covers the documented command surface end-to-end across browsers.

import { SIX_SYSTEM_AI_WEIGHTS, createSixSystemGalaxy } from '@ai/__fixtures__/sixSystem';
import type { GalaxyCommand } from '@galaxy/commands';
import {
  GALAXY_REPLAY_SCHEMA_VERSION,
  type GalaxyReplayCommand,
  type GalaxyReplayFixture,
} from '@galaxy/replay';
import { SP_AI_PEER_ID, SP_LOCAL_PEER_ID } from '@session/bootstrap';

// ai.md — pinned session seed; the AI driver forks `ai-driver:ai` off it.
const SESSION_SEED = 0x5eed5;
// Lockstep input delay (the same as in the AI state-hash test).
const INPUT_DELAY = 2;
// 240 frames = 8 simulated seconds at the 30 Hz cadence the AI evaluates on
// (cadenceK=30 → ~8 AI evaluations). Small enough to keep the cross-browser
// run fast; long enough for the AI to take a dozen actions and for the economy
// to tick every frame (guaranteeing non-degenerate per-tick hashes).
const FRAMES = 240;

const cmd = (c: GalaxyCommand): GalaxyCommand => c;
const at = (atFrame: number, command: GalaxyCommand): GalaxyReplayCommand => ({
  atFrame,
  command,
});

// Charter stream — valid against the sixSystem initial entities:
//   planet-00/01 (charter), fleet-charter-home (system-00: cruiser-0 + frigate-0),
//   fleet-charter-forward (system-01: frigate-1), neutral planet-02 (system-02,
//   adjacent to system-01 via lane 01-02).
const CHARTER_COMMANDS: readonly GalaxyReplayCommand[] = [
  // queue two frigates at the home planet, then cancel the non-head order.
  at(
    1,
    cmd({
      type: 'queue-build',
      payload: {
        planetId: 'planet-00',
        shipTemplateId: 'frigate',
        quantity: 2,
        newOrderIds: ['cha-b0', 'cha-b1'],
      },
    }),
  ),
  // route the forward frigate to the adjacent neutral (system-01 → system-02).
  at(
    3,
    cmd({
      type: 'route-fleet',
      payload: {
        fleetIds: ['fleet-charter-forward'],
        destinationPlanetId: 'planet-02',
      },
    }),
  ),
  at(
    5,
    cmd({
      type: 'cancel-build',
      payload: { planetId: 'planet-00', orderId: 'cha-b1' },
    }),
  ),
  // split the cruiser off the home stack into a new fleet.
  at(
    7,
    cmd({
      type: 'split-fleet',
      payload: {
        fleetId: 'fleet-charter-home',
        takeShipIds: ['ship-charter-cruiser-0'],
        newFleetId: 'fleet-cha-split',
      },
    }),
  ),
  // transfer the remaining home frigate into the split fleet — empties
  // fleet-charter-home (removed per the empty-fleet invariant, fleets.md).
  at(
    10,
    cmd({
      type: 'transfer-ships',
      payload: {
        fromFleetId: 'fleet-charter-home',
        toFleetId: 'fleet-cha-split',
        shipIds: ['ship-charter-frigate-0'],
      },
    }),
  ),
  // host-authorized speed change; folds into the canonical hash.
  at(13, cmd({ type: 'time-control', payload: { mode: '2x' } })),
  // MULTI-HOP route: send the split fleet (docked at system-00) to the neutral
  // planet-02, which is NOT adjacent to system-00. The reducer computes the
  // path 00→01→02, launches the first leg (00→01) and stores the remaining hop
  // [system-02] on `Fleet.route`. This is the canary's coverage of multi-hop
  // routing: the new `route` field enters the canonical hash, and the tick
  // reducer's `advanceRoutedDockedFleets` pass launches the second leg once the
  // fleet docks at the (friendly, un-engaged) intermediate system-01.
  at(
    15,
    cmd({
      type: 'route-fleet',
      payload: {
        fleetIds: ['fleet-cha-split'],
        destinationPlanetId: 'planet-02',
      },
    }),
  ),
];

// Marshalate stream — WebRtc-vehicle guest only. Valid against:
//   planet-04 (marshalate, system-04), fleet-marshalate-forward (system-04),
//   fleet-marshalate-home (system-05), neutral planet-03 (system-03, adjacent to
//   system-04 via lane 03-04), lane 04-05.
const MARSHALATE_COMMANDS: readonly GalaxyReplayCommand[] = [
  at(
    2,
    cmd({
      type: 'queue-build',
      payload: {
        planetId: 'planet-04',
        shipTemplateId: 'frigate',
        quantity: 1,
        newOrderIds: ['mar-b0'],
      },
    }),
  ),
  at(
    4,
    cmd({
      type: 'route-fleet',
      payload: {
        fleetIds: ['fleet-marshalate-forward'],
        destinationPlanetId: 'planet-03',
      },
    }),
  ),
  at(
    8,
    cmd({
      type: 'route-fleet',
      payload: {
        fleetIds: ['fleet-marshalate-home'],
        destinationPlanetId: 'planet-04',
      },
    }),
  ),
];

/**
 * Build the canonical fixture object. Pure + deterministic: the embedded
 * galaxy comes from the `sixSystem` factory, the weights are the pinned copy,
 * and the command streams are the constants above.
 */
export function buildGalaxyReplayFixture(): GalaxyReplayFixture {
  return {
    schemaVersion: GALAXY_REPLAY_SCHEMA_VERSION,
    name: 'v1-mp-galaxy-ai',
    sessionSeed: SESSION_SEED,
    inputDelay: INPUT_DELAY,
    frames: FRAMES,
    initialState: createSixSystemGalaxy(),
    ai: {
      // Must match the SP bootstrap's AI peer id (loopback vehicle uses it).
      peerId: SP_AI_PEER_ID,
      factionId: 'marshalate',
      cadenceK: 30,
      aggressionBiasN10: 10,
      perfectInfo: true,
      weights: SIX_SYSTEM_AI_WEIGHTS,
    },
    localHuman: {
      // Must match the SP bootstrap's local-human id.
      peerId: SP_LOCAL_PEER_ID,
      factionId: 'charter',
    },
    webrtc: {
      // 'guest-…' sorts before 'host-…' in the Scheduler's (peerId asc) flatten
      // order — same convention as the round-trip test.
      hostPeerId: 'host-T10-5',
      guestPeerId: 'guest-T10-5',
    },
    charterCommands: CHARTER_COMMANDS,
    marshalateCommands: MARSHALATE_COMMANDS,
  };
}
