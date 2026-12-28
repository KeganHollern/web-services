// `AiPeer` is the structural adapter that lets an `AiDriver` be a `Peer`
// in the Session's peer set (sessions.md). It exists so the Scheduler does not know AI
// from human from remote: from the gate's perspective, packets just arrive on tick T
// from peer X.
//
// Topology:
//
//      Session ◀═══▶ outer (Peer interface) ◀── loopback ──▶ inner ◀── AiDriver
//                                                                         │
//                                                                         │ ctx.submit
//                                                                         ▼
//                                                                   inner.send
//                                                                       │
//                                                                       ▼
//                                                                outer.onMessage
//                                                                       │
//                                                                       ▼
//                                                                Scheduler buffer
//
//   - Session holds the **outer** end (returned by `createAiPeer`). The
//     Session's broadcast loop calls `aiPeer.send(bytes)`; the outer end
//     forwards to the inner end, where the driver can observe what the
//     local human just broadcast (typically ignored — the driver sees the
//     same authoritative state via `onTickCommitted`).
//   - The driver pushes its **own** commands via the `AiSubmitContext`
//     supplied at `attach()` time. The context buffers commands and emits
//     one packet per committed tick on the inner end, which the Scheduler
//     receives via `outer.onMessage`. There is no "AI shortcut" past the
//     gate — packets traverse the encode/decode seam the same as any peer's would.
//
// Per-tick cadence (mirrors the local human's cadence in `session.ts`):
//   - At construction: emit empty warmup packets for ticks
//     `startTick..startTick+inputDelay-1`. Without this prologue, the gate
//     would stall waiting for AI packets at the inputDelay window.
//   - On every `notifyTickCommitted(committed, snap)` from the Session:
//       1. `driver.onTickCommitted(committed, snap)` — the driver's only
//          clock; may call `ctx.submit(cmd)` zero or more times. This is
//          the AI's *only* time signal — no setInterval, no rAF, no Date.
//       2. Flush whatever was submitted into a packet for tick
//          `committed + inputDelay`. Increment the next-packet counter.
//          This packet matches the local human's packet for the same tick
//          (Session emits `simCb(committed) → packet for committed +
//          inputDelay`), so the gate can open at that tick once both
//          arrive.
//
// Determinism:
//   - The driver's only inputs are the tick number and the snapshot. Both
//     are bit-identical across peers (lockstep invariant), so two SP runs
//     of the same RNG-seeded Session produce identical AI command streams.
//   - This module reads no wall-clock time and uses no Math.random.
//
// Out of scope:
//   - Strategic decisions live in CommanderAiDriver. This transport accepts
//     any AiDriver implementation, including the tutorial's idle opponent,
//     and owns packet timing independently of its decision policy.
//   - Mid-session driver swap. `attach` is one-shot; replacing the driver
//     mid-game would break the determinism invariant above.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { GalaxySnapshot } from '@core/types';
import { encodePacket } from './encoding';
import { createLoopbackPair } from './loopback';
import type { CloseReason, Peer, PeerId, Unsubscribe } from './peer';
import type { Command, CommandScope } from './types';

import { DEFAULT_INPUT_DELAY } from './session';

// What `AiSubmitContext.submit` accepts: a command minus the stamp fields.
// Same shape as `LocalCommand` in `session.ts` — both go through the same
// stamp-at-flush path so the AI cannot accidentally pick its own ticks.
export type AiCommand = {
  readonly scope: CommandScope;
  readonly type: string;
  readonly payload: unknown;
};

// Handle handed to the driver at `attach()`. The driver calls
// `ctx.submit(cmd)` zero or more times **inside** `onTickCommitted`; the
// AiPeer batches them into the packet for the next tick window. Calling
// submit outside `onTickCommitted` is allowed (e.g. from a future async
// driver) but the cmd lands in whichever packet flushes next; v1 drivers
// always submit synchronously inside the callback.
export type AiSubmitContext = {
  submit(cmd: AiCommand): void;
};

// The driver interface (sessions.md). Implementations live in `src/ai/`
// per sessions.md.
export type AiDriver = {
  // One-shot binding called by `createAiPeer`. The driver stores `ctx` and
  // uses `ctx.submit` from inside `onTickCommitted`. Re-attaching is not
  // supported — the AiPeer calls this exactly once at construction.
  attach(ctx: AiSubmitContext): void;

  // sessions.md — the driver's only clock. The AiPeer guarantees this
  // fires exactly once per committed tick, in tick order.
  onTickCommitted(tick: number, snapshot: Readonly<GalaxySnapshot>): void;

  // Fires once when the AiPeer is closed (either Session.stop() called
  // peer.close, or the peer's loopback partner closed for some reason).
  onClose(reason: CloseReason): void;
};

export type AiPeerOptions = {
  readonly inputDelay?: number;
  readonly startTick?: number;
};

// The Session-facing peer. Extends `Peer` with `notifyTickCommitted`, which
// the Session calls inside its per-commit fan-out loop.
export type AiPeer = Peer & {
  // Called by the Session after every committed tick. Forwards to
  // `driver.onTickCommitted` and flushes the resulting submits as the
  // AI's next outgoing packet.
  notifyTickCommitted(tick: number, snapshot: Readonly<GalaxySnapshot>): void;
};

// Structural typeguard used by the Session to identify which peers in the
// peer set need the per-commit fan-out. `instanceof` would couple the test
// to a specific class; a method-presence check stays compatible with any
// future AI peer impl that satisfies the same contract (e.g. one that
// replays a recording).
export function isAiPeer(peer: Peer): peer is AiPeer {
  return typeof (peer as Partial<AiPeer>).notifyTickCommitted === 'function';
}

export function createAiPeer(id: PeerId, driver: AiDriver, opts: AiPeerOptions = {}): AiPeer {
  const inputDelay = opts.inputDelay ?? DEFAULT_INPUT_DELAY;
  const startTick = opts.startTick ?? 0;

  if (inputDelay < 1) {
    // Same constraint as `createSession`: inputDelay must allow at least
    // one microtask hop between packet emission and gate-open.
    throw new Error(`createAiPeer: inputDelay must be >= 1 (got ${inputDelay})`);
  }

  // The two-end loopback IS the seam between Session and driver. Outer goes
  // to the Session (in the peer set); inner is held by this module on the
  // driver's behalf and is never exposed directly.
  const [outer, inner] = createLoopbackPair(id, `${id}/inner`);

  // Per-tick accumulator on the driver's side. Stamped at flush time using
  // the same `(issuedAtTick, targetTick)` formula `session.ts` uses for
  // local-human commands; keeps the wire shape uniform across peers.
  const pending: AiCommand[] = [];

  // The next tick the AiPeer will emit a packet for. Initialized after
  // warmup to `startTick + inputDelay`, then advanced once per
  // `notifyTickCommitted` call.
  let nextPacketTick = startTick;

  const flush = (forTick: number): void => {
    const issuedAt = forTick - inputDelay;
    const stamped: Command[] = pending.map((cmd) => ({
      scope: cmd.scope,
      type: cmd.type,
      payload: cmd.payload,
      issuedAtTick: issuedAt,
      targetTick: forTick,
    }));
    pending.length = 0;
    inner.send(encodePacket({ tick: forTick, commands: stamped }));
  };

  // Warmup. Pre-emit empty packets for the inputDelay window so the gate
  // can advance through the prologue. Mirrors the local-human warmup in
  // `session.ts`.
  for (let t = startTick; t < startTick + inputDelay; t++) {
    flush(t);
  }
  nextPacketTick = startTick + inputDelay;

  const ctx: AiSubmitContext = {
    submit(cmd: AiCommand): void {
      pending.push(cmd);
    },
  };

  driver.attach(ctx);

  // Driver close subscription. The driver's view is from the inner end:
  // when the Session closes the outer end (Session.stop → peer.close), the
  // loopback fires `inner.onClose({ kind: 'remote' })`; when the driver
  // itself closes inner (a self-terminating AI, not exposed in v1), inner
  // fires `{ kind: 'local' }` and outer fires `{ kind: 'remote' }` in
  // turn, which the Session observes and treats as "AI peer dropped" →
  // Session shutdown per sessions.md. Either way the listener fires
  // exactly once (loopback's `closeEnd` is idempotent), so we don't need
  // to manage the subscription's lifetime.
  inner.onClose((reason) => {
    driver.onClose(reason);
  });

  return {
    get id() {
      return outer.id;
    },
    send(bytes: Uint8Array): void {
      outer.send(bytes);
    },
    onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe {
      return outer.onMessage(cb);
    },
    close(): void {
      // Idempotent at the loopback layer. Closing outer cascades to inner
      // via the loopback pair, which fires our `inner.onClose` listener
      // → driver.onClose with `{ kind: 'remote' }`. Don't unsubscribe the
      // close-forwarder beforehand: that would race the cascade and the
      // driver would never get notified.
      outer.close();
    },
    onClose(cb: (reason: CloseReason) => void): Unsubscribe {
      return outer.onClose(cb);
    },
    notifyTickCommitted(tick: number, snapshot: Readonly<GalaxySnapshot>): void {
      driver.onTickCommitted(tick, snapshot);
      // Flush whatever the driver submitted (possibly nothing — empty
      // packet is a valid gate ack per sessions.md) into the packet
      // aligned with the local human's same-tick emission.
      flush(nextPacketTick);
      nextPacketTick++;
    },
  };
}
