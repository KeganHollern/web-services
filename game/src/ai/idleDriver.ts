// `IdleAiDriver` — an `AiDriver` that never issues a command. Used for the
// Tutorial scenario, where the Marshalate faction must sit perfectly still so the
// player can learn to attack an enemy fleet and capture its world at their own
// pace (the coach overlay in `src/ui/tutorial/` drives the lesson).
//
// It satisfies the same `AiDriver` contract as `CommanderAiDriver`, but
// `onTickCommitted` submits nothing. The wrapping `AiPeer` still flushes an
// empty packet every tick (its warmup prologue + per-commit flush in
// `session/aiPeer.ts`), which is a valid lockstep gate ack — so the Session's
// gate keeps advancing and the sim runs normally; the Marshalate simply never acts.
//
// Determinism: reads only the committed tick + snapshot it is handed, never
// `Date.now` / `Math.random` / transcendentals — the same contract the
// `CommanderAiDriver` header documents. (In practice the tutorial runs
// single-player and is never replayed by the determinism canary, but the driver
// keeps the contract regardless.)

import { createAiPeer, type AiDriver, type AiPeer } from '@session/aiPeer';
import type { PeerId } from '@session/peer';

// TypeScript allows an implementation to declare fewer parameters than the
// interface method, so each callback omits its (unused) args entirely — the
// idle driver inspects nothing and issues no commands.
export class IdleAiDriver implements AiDriver {
  attach(): void {
    // Intentionally empty: the context is never used (no `ctx.submit`).
  }

  onTickCommitted(): void {
    // Intentionally empty: the inert enemy issues no commands.
  }

  onClose(): void {
    // Intentionally empty.
  }
}

/**
 * Wire an inert AI peer (an `IdleAiDriver` behind the standard `createAiPeer`
 * transport) for a given peer id. Mirrors `createCommanderAiPeer` but takes no
 * tuning — there is nothing to tune. `inputDelay` / `startTick` default to the
 * Session defaults, matching `bootstrapSession`'s warmup window.
 */
export function createIdleAiPeer(peerId: PeerId): AiPeer {
  return createAiPeer(peerId, new IdleAiDriver());
}
