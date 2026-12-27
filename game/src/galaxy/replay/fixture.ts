// Cross-browser galaxy replay fixture schema (per docs/sessions.md and
// docs/ai.md). A fixture is a *self-contained recorded scenario*: the initial
// seed, the full initial `GalaxyState`, the AI peer's pinned transport config, and
// the scripted human command streams. It carries everything both the Node runner
// and the browser harness need to rebuild a bit-identical Session — nothing is
// fetched from a TS factory at run time, so the committed JSON is the single
// source of truth both engines load.
//
// One fixture drives TWO session topologies:
//
//   1. LoopbackPeer-only + AI (single-player topology, sessions.md): peers = [
//        LocalHumanPeer(self-loop), AiPeer(CommanderAiDriver) ]
//      `charter` is the local human (plays `charterCommands`); `marshalate` is the
//      AI (generates its own commands deterministically from `ai` + seed).
//      This is the AI-participation vehicle.
//
//   2. WebRtcPeer-driven 2-client (multiplayer topology, sessions.md),
//      "loopback-localhost flavor": two clients linked by a fake but faithful
//      RTCDataChannel pair. `charter` is the host human, `marshalate` the guest
//      human (plays `marshalateCommands`). No AI in this vehicle — it exercises
//      the WebRtcPeer wire path and cross-client lockstep.
//
// Why the same `charterCommands` feed both vehicles: charter is human in both
// (local-human in #1, host in #2), so a single recorded charter stream keeps
// the two vehicles comparable and the fixture small. `marshalateCommands` is only
// consumed by vehicle #2 (in vehicle #1 the AI owns marshalate).
//
// Per-vehicle hashes are compared ACROSS engines (Chromium ≡ Firefox ≡ Node),
// not across vehicles — the two topologies have different peer sets and a
// different marshalate actor, so their hash lists are expected to differ from each
// other while each stays engine-stable.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { SpeedMultiplier } from '@core/clock';
import type { FactionId, GalaxyState } from '@core/types';
// `PeerId` is `@session/peer`'s type; `@galaxy/commands` re-exports a local
// `PeerId = string` alias precisely so galaxy-side modules don't take a
// runtime dependency edge on `@session`. Use that here for the same reason.
import type { GalaxyCommand, PeerId } from '@galaxy/commands';

// Schema version. Bumped when the JSON shape changes in a way an older runner
// can't read. The runner/validator asserts this matches and fails fast — a
// divergent fixture format silently producing wrong hashes would defeat the
// canary's purpose. Distinct from `@core/replay`'s battle-fixture
// `FIXTURE_SCHEMA_VERSION` (different schema, different fixtures).
export const GALAXY_REPLAY_SCHEMA_VERSION = 1 as const;

// One scripted human command, scheduled by clock frame. `atFrame` is the
// 0-based clock-step index at which the command is submitted (before the
// frame's broadcast), so it commits `inputDelay` ticks later. Frames must
// satisfy `atFrame + inputDelay < frames` so the command lands before the run
// ends; the validator checks this.
export type GalaxyReplayCommand = {
  readonly atFrame: number;
  readonly command: GalaxyCommand;
};

// AI peer config for vehicle #1. Historical scoring metadata stays readable
// so existing committed fixture inputs survive the migration to Commander.
// Commander executes its own strategy with the pinned cadence and vision.
export type GalaxyReplayAiConfig = {
  // MUST equal the SP bootstrap's AI peer id ('ai') — vehicle #1 builds the
  // session via `bootstrapSinglePlayerSession`, which pins the id.
  readonly peerId: PeerId;
  readonly factionId: FactionId;
  readonly cadenceK: number;
  readonly aggressionBiasN10?: number; // Historical fixture metadata; not executed.
  readonly perfectInfo: boolean;
  readonly weights?: Readonly<Record<string, number>>; // Historical fixture metadata; not executed.
};

export type GalaxyReplayFixture = {
  readonly schemaVersion: typeof GALAXY_REPLAY_SCHEMA_VERSION;
  readonly name: string;
  // Seed for the session RNG root (the AI driver forks `ai-driver:${peerId}`
  // off it). Pinned so the AI's command stream is reproducible across runs and
  // engines (ai.md).
  readonly sessionSeed: number;
  // Lockstep input delay (sessions.md). Both vehicles use the same value;
  // must be ≥ 1.
  readonly inputDelay: number;
  // Number of clock frames to drive. Each frame commits exactly one tick after
  // warmup, so each vehicle emits exactly `frames` per-tick hashes.
  readonly frames: number;
  // Full initial galaxy, embedded so the fixture is self-contained.
  readonly initialState: GalaxyState;
  readonly ai: GalaxyReplayAiConfig;
  // Vehicle #1 local-human peer. `peerId` MUST equal the SP bootstrap's
  // local-human id ('local-human'); it plays `charter`.
  readonly localHuman: {
    readonly peerId: PeerId;
    readonly factionId: FactionId;
  };
  // Vehicle #2 peer ids (distinct from vehicle #1's). Host plays `charter`,
  // guest plays `marshalate`. Host owns time controls (galaxy-commands.md).
  readonly webrtc: {
    readonly hostPeerId: PeerId;
    readonly guestPeerId: PeerId;
  };
  // Charter's scripted stream — local-human in vehicle #1, host in vehicle #2.
  readonly charterCommands: readonly GalaxyReplayCommand[];
  // Marshalate's scripted stream — guest human in vehicle #2 only (the AI owns
  // marshalate in vehicle #1).
  readonly marshalateCommands: readonly GalaxyReplayCommand[];
};

// Default multiplier a vehicle starts at (galaxy-commands.md). A
// `time-control` command in the stream changes it mid-run.
export const GALAXY_REPLAY_INITIAL_MULTIPLIER: SpeedMultiplier = 1;

/**
 * Validate a parsed fixture's shape + internal consistency. Throws on the
 * first problem with an actionable message. Called by both the Node runner
 * and the browser harness right after `JSON.parse` so a malformed or
 * schema-skewed fixture fails loud rather than silently producing garbage
 * hashes that would then "diverge" for the wrong reason.
 */
export function validateGalaxyReplayFixture(fixture: GalaxyReplayFixture): void {
  if (fixture.schemaVersion !== GALAXY_REPLAY_SCHEMA_VERSION) {
    throw new Error(
      `validateGalaxyReplayFixture: fixture "${fixture.name}" has ` +
        `schemaVersion=${fixture.schemaVersion}, runner expects ` +
        `${GALAXY_REPLAY_SCHEMA_VERSION}. Update src/galaxy/replay/fixture.ts ` +
        `or regenerate the fixture.`,
    );
  }
  if (!Number.isInteger(fixture.frames) || fixture.frames <= 0) {
    throw new Error(
      `validateGalaxyReplayFixture: "${fixture.name}" frames must be a positive integer (got ${fixture.frames})`,
    );
  }
  if (!Number.isInteger(fixture.inputDelay) || fixture.inputDelay < 1) {
    throw new Error(
      `validateGalaxyReplayFixture: "${fixture.name}" inputDelay must be an integer ≥ 1 (got ${fixture.inputDelay})`,
    );
  }
  if (fixture.localHuman.peerId === fixture.ai.peerId) {
    throw new Error(
      `validateGalaxyReplayFixture: "${fixture.name}" localHuman.peerId collides with ai.peerId ('${fixture.ai.peerId}')`,
    );
  }
  if (fixture.webrtc.hostPeerId === fixture.webrtc.guestPeerId) {
    throw new Error(
      `validateGalaxyReplayFixture: "${fixture.name}" webrtc host/guest peer ids must differ (both '${fixture.webrtc.hostPeerId}')`,
    );
  }
  const ceiling = fixture.frames - fixture.inputDelay;
  for (const [label, stream] of [
    ['charterCommands', fixture.charterCommands],
    ['marshalateCommands', fixture.marshalateCommands],
  ] as const) {
    for (const entry of stream) {
      if (!Number.isInteger(entry.atFrame) || entry.atFrame < 0) {
        throw new Error(
          `validateGalaxyReplayFixture: "${fixture.name}" ${label} has invalid atFrame=${entry.atFrame}`,
        );
      }
      if (entry.atFrame >= ceiling) {
        throw new Error(
          `validateGalaxyReplayFixture: "${fixture.name}" ${label} command at frame ${entry.atFrame} ` +
            `would commit at tick ${entry.atFrame + fixture.inputDelay} ≥ frames (${fixture.frames}); ` +
            `it must land before the run ends. Lower atFrame or raise frames.`,
        );
      }
    }
  }
}
