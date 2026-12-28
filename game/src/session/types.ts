// Pure TypeScript shape for commands flowing through the Session/Scheduler
// pipeline (sessions.md). The shape pins what a `Peer` must encode to
// bytes; the galaxy and battle reducers each consume the routed subset.
//
// Source-of-truth docs:
//   - sessions.md (CommandScope union, Command record, lockstep gate)
//   - sessions.md (Peer.send takes Uint8Array; per-tick packet shape)
//   - galaxy-commands.md (JSON wire format example)
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { EncounterId } from '@core/types';

// sessions.md — every command carries a scope tag identifying which scene
// it targets. The Scheduler routes the per-tick packet by this tag.
export type CommandScope =
  | { readonly kind: 'galaxy' }
  | { readonly kind: 'battle'; readonly encounterId: EncounterId };

// sessions.md — the per-peer per-tick packet is a list of these. `payload`
// is intentionally `unknown`: the per-command sub-reducer is responsible
// for narrowing it. The encoding layer (encoding.ts) only sees JSON-shaped
// data; non-serializable payloads (closures, Three.js refs, mutable Maps)
// fail at encode time, not at the reducer.
export type Command = {
  readonly scope: CommandScope;
  readonly type: string;
  readonly payload: unknown;
  readonly issuedAtTick: number;
  readonly targetTick: number;
};

// galaxy-commands.md wire shape — one peer's commands for one tick. Packets
// are the unit the lockstep gate buffers and consumes: `Scheduler` keys its
// (peerId, tick) buffer by `packet.tick` and unions every connected peer's
// `commands` at gate-open. An empty `commands` array is the explicit "no
// input this tick" gate ack per sessions.md — a peer with nothing to say
// still sends one packet per tick, otherwise the gate would stall.
export type Packet = {
  readonly tick: number;
  readonly commands: readonly Command[];
};
