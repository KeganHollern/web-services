// Single-player Session bootstrap (sessions.md and lobby.md).
//
// SP topology per sessions.md: two peers, both in-process — `LocalHumanPeer` (a
// self-loop peer; the local UI's commands re-enter the gate via its own
// onMessage) and `AiPeer` (loopback pair, with an `AiDriver` plugged into the
// inner end). The Scheduler does not know which is which.
//
// Why this lives here (and not in `lobby/`): the game constructs its Session
// with `bootstrapSession` in `@lobby/bootstrap.ts`, which resolves a
// `LobbyResult`. This is the low-level SP primitive: it builds the
// `[LocalHumanPeer, AiPeer]` pair and calls `createSession`, with no `@lobby` /
// `LobbyResult` coupling, so the AI determinism harnesses
// (`src/ai/__tests__/command-stream` + `state-hash`) can drive a deterministic
// SP Session directly. Both produce an identical `Session` shape.
//
// Note on peer instantiation: the AI peer is constructed externally
// (typically via `createCommanderAiPeer` from `@ai`) and passed in. The
// bootstrap does not own the driver's lifetime knobs (cadence,
// `weights`, RNG fork, faction binding); those are caller-owned so test
// harnesses, the lobby's difficulty picker, and the determinism-CI fixtures can
// dial them independently. Callers MUST construct the AiPeer with matching
// `inputDelay` / `startTick` so its warmup prologue lines up with the
// Session's.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { Clock } from '@core/clock';
import type { GalaxySnapshot } from '@core/types';
import type { AiPeer } from './aiPeer';
import { createSelfLoopPeer } from './loopback';
import { createScheduler, type SimAdapter } from './scheduler';
import { createSession, DEFAULT_INPUT_DELAY, type Session } from './session';

// Stable peer ids used by the SP bootstrap. Two reasons to pin them as
// constants rather than allow caller overrides:
//   1. The Scheduler's flatten order is `(peerId asc, ...)` per
//      galaxy-commands.md. Stable ids keep that order reproducible
//      across SP runs without callers having to coordinate.
//   2. The peer-set is fixed at session creation (no mid-session join in
//      v1), so there is no rename / re-bind story that would warrant
//      caller-side ids.
export const SP_LOCAL_PEER_ID = 'local-human';
export const SP_AI_PEER_ID = 'ai';

export type SinglePlayerBootstrapOptions = {
  readonly clock: Clock;
  readonly sim: SimAdapter;
  readonly getSnapshot: () => Readonly<GalaxySnapshot>;
  // Caller-owned (see file header). Must be constructed with the same
  // `inputDelay` / `startTick` passed below so the AiPeer's warmup
  // prologue (createAiPeer's `flush(t)` loop in aiPeer.ts) lines up
  // with the Session's `startTick..startTick+inputDelay-1` warmup
  // window. Production callers use `createCommanderAiPeer({ peerId:
  // SP_AI_PEER_ID, … })` from `@ai`.
  readonly aiPeer: AiPeer;
  readonly inputDelay?: number;
  readonly startTick?: number;
};

// Returns a fully-wired SP Session. Caller is expected to call
// `session.start()` once they are ready for ticks to begin (typically
// after the GalaxyScene mounts; for tests, immediately).
//
// The order — create AI peer first, then session — matters: the AiPeer's
// constructor emits warmup packets via inner.send (queued microtasks), so
// by the time the Session subscribes to its peers' onMessage in
// `start()`, those microtasks have not yet drained. Both sides' warmup
// drains together before the first clock-driven simCb fires (rAF
// callbacks are tasks; microtasks always drain in between).
export function bootstrapSinglePlayerSession(opts: SinglePlayerBootstrapOptions): Session {
  const inputDelay = opts.inputDelay ?? DEFAULT_INPUT_DELAY;
  const startTick = opts.startTick ?? 0;

  if (opts.aiPeer.id !== SP_AI_PEER_ID) {
    // Stable peer ids matter for the Scheduler's flatten order
    // (galaxy-commands.md). The bootstrap pins the id by convention so
    // callers don't have to coordinate; mismatch is a bootstrap bug
    // worth failing loud on rather than silently reordering commands.
    throw new Error(
      `bootstrapSinglePlayerSession: aiPeer.id must be '${SP_AI_PEER_ID}' (got '${opts.aiPeer.id}')`,
    );
  }

  const localPeer = createSelfLoopPeer(SP_LOCAL_PEER_ID);

  return createSession({
    peers: [localPeer, opts.aiPeer],
    clock: opts.clock,
    sim: opts.sim,
    getSnapshot: opts.getSnapshot,
    inputDelay,
    startTick,
    // SP has no remote peer (LocalHuman + AiPeer are both in-process), so
    // the PauseMenu may soft-pause: holding the lockstep gate freezes the
    // sim with no desync risk. MP (`@net/mpBootstrap`) constructs
    // `[LocalHumanPeer, WebRtcPeer]` and leaves this false — its
    // PauseMenu is overlay-only (sessions.md, galaxy-commands.md).
    softPausable: true,
  });
}

// Re-exported so a test fixture can build a Scheduler-only stack (without
// the Session lifecycle) the same way the bootstrap does. Intentionally
// narrow — anything more is `bootstrapSinglePlayerSession`.
export { createScheduler };
