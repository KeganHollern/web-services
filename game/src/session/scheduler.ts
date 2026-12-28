// The lockstep gate (sessions.md). The Scheduler is the only place in the
// codebase where a sim tick is allowed to fire — there is no `galaxy.tick()`
// or `battle.tick()` call site outside this module.
//
// What the Scheduler does, on each `tryAdvance()`:
//   1. Gate check: for the next un-committed tick T, do I hold a packet from
//      every connected peer? An empty packet counts. If any peer is missing,
//      return — render keeps interpolating from the last committed state.
//   2. Flatten + route: union every peer's tick-T packet into a single
//      ordered command list under `(peerId asc, command-index-within-packet
//      asc)` — the only ordering rule per galaxy-commands.md. Commands with
//      `scope.kind === 'galaxy'` go into one bucket; the rest are grouped by
//      `encounterId`.
//   3. Coordinated tick: hand the routed commands to the SimAdapter, which
//      applies them and advances galaxy + every active battle by exactly one
//      tick as a single step.
//
// Determinism contract: this module reads no wall-clock time, calls no
// Math.random, and never iterates a Map / Set in unsorted order for a
// sim-affecting decision. The flatten loop walks `peerIdsAsc` (stable ASCII
// sort over the fixed peer set); per-peer packets are looked up by tick via
// Map.get, never iterated. The only dynamic inputs are tick numbers stamped
// on incoming packets and the heartbeat `tryAdvance()` call from the
// Session.
//
// What the Scheduler does NOT do:
//   - It does not own the clock. The Session subscribes `tryAdvance` to
//     `core/clock.ts` ticks. At speed multiplier N, the clock fires N times
//     per render frame; each fire is one advance attempt.
//   - It does not track which battles are active. The SimAdapter does, and
//     is responsible for advancing every active battle on each `onTick`,
//     regardless of whether that battle received commands this tick.
//     Commands targeting an encounter that no longer exists are discarded
//     by the SimAdapter — the Scheduler still forwards them in
//     `routed.battle`.
//   - It does not enforce input delay. The producer stamps
//     `packet.tick = issuedAtTick + inputDelay`; the Scheduler buffers the
//     packet by that tick and gate-opens at it.
//   - It does not handle peer disconnect. That is Session lifecycle work;
//     the Scheduler stops being driven once the Session disposes it.
//
// Out of scope: Session lifecycle, AiPeer, peer-set membership changes (no
// mid-session join in v1).
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { EncounterId } from '@core/types';
import type { Peer, PeerId, Unsubscribe } from './peer';
import type { Command } from './types';
import { decodePacket } from './encoding';

// One galaxy-scoped command tagged with the peer that issued it. The
// SimAdapter (galaxy reducer seam) reads `peerId` to attribute the
// command to a faction (peer ↔ faction binding lives at the
// Session/lobby layer, not in the Scheduler) and to enforce the
// host-only auth model that `time-control` uses (galaxy-commands.md).
//
// The Scheduler is honest about peerId — it tags each command with the
// id of the peer whose packet it came from. Peers cannot forge another
// peer's id because the Scheduler reads from per-peer message channels.
export type RoutedGalaxyCommand = {
  readonly peerId: PeerId;
  readonly command: Command;
};

// Output of the Scheduler's per-tick routing step.
//
// `galaxy` is the flattened-ordered list of all galaxy-scoped commands
// across every peer's tick-T packet. Order is `(peerId asc,
// command-index-within-packet asc)` per galaxy-commands.md. Same-tick races
// (e.g. two peers routing the same fleet) are resolved by precondition
// checks inside the galaxy reducer — the Scheduler does not deduplicate.
//
// `battle` keys each per-encounter command list by `encounterId`, with the
// same flatten order applied within each list. Absence of a key means "no
// peer issued a command for that encounter this tick" — the SimAdapter still
// advances every active battle. Commands for a no-longer-active encounter
// are forwarded; the SimAdapter discards them per sessions.md.
//
// Battle commands could in principle benefit from peer attribution too
// (a future v2 RTS layer with concurrent player input per battle), but
// the v1 auto-resolve combat phase does
// not need it, so the wire shape stays minimal there.
export type RoutedCommands = {
  readonly galaxy: readonly RoutedGalaxyCommand[];
  readonly battle: ReadonlyMap<EncounterId, readonly Command[]>;
};

// Seam between the Scheduler (lockstep gate) and the sim layers
// (`galaxy/`, `battle/`). The Session wires a concrete adapter at
// construction time. Tests provide inline fakes.
//
// Contract: on each `onTick` call, the implementation MUST
//   (a) apply each command in `routed.galaxy` to the galaxy reducer in the
//       given order;
//   (b) for each `(encounterId, commands)` entry in `routed.battle`, append
//       to that battle's input queue (or discard if the encounter no longer
//       exists);
//   (c) advance galaxy by one tick AND advance every active battle by one
//       tick, as a single coordinated step (sessions.md).
export type SimAdapter = {
  onTick(tick: number, routed: RoutedCommands): void;
};

export type SchedulerOptions = {
  // Fixed peer set for the Session's lifetime. Mid-session join / leave is
  // out of scope for v1: a disconnect ends the session.
  readonly peers: readonly Peer[];
  readonly sim: SimAdapter;
  // First tick the gate is checking for; default 0. Loading a save passes
  // the restored sim's tick so the Scheduler resumes gating at the right
  // number.
  readonly startTick?: number;
  // PauseMenu soft-pause (galaxy-commands.md / sessions.md). When true,
  // `setPaused(true)` is honored — it holds the gate so the sim freezes
  // while an escape-key menu is open. Set true ONLY for a topology with no
  // remote peer (single-player: LocalHuman + AiPeers). Defaults false so
  // any session with a `WebRtcPeer` is overlay-only: a held local gate
  // would desync the peers, and there is no pause primitive on the wire
  // (pause is a reducer concept, never crosses the gate). When false,
  // `setPaused` is a hard no-op — a stray UI call can never stall lockstep.
  readonly softPausable?: boolean;
};

export type Scheduler = {
  // Try to advance exactly one tick. Returns true if the gate opened and
  // `sim.onTick` fired; false if some peer has not yet acked the next tick,
  // or if the gate is held by `setPaused(true)`.
  // The Session is expected to call this once per `core/clock.ts` heartbeat.
  tryAdvance(): boolean;

  // The next tick the gate is waiting on (i.e., the tick that would commit
  // on the next successful `tryAdvance`). Useful for tests and for the
  // Session to know how far ahead to stamp outgoing packets.
  getNextTick(): number;

  // Soft-pause gate (PauseMenu). While paused, `tryAdvance` returns false
  // without committing, so galaxy + every active battle freeze and
  // `getNextTick()` is held — resume continues from the same tick number.
  // Honored only when the Scheduler was constructed `softPausable: true`;
  // otherwise a no-op (see `SchedulerOptions.softPausable`). No-op after
  // `dispose()`.
  setPaused(paused: boolean): void;

  // Whether the gate is currently held by `setPaused`. Always false when
  // not `softPausable`.
  isPaused(): boolean;

  // Tear down peer subscriptions. Idempotent. After dispose, further
  // packet deliveries are ignored and `tryAdvance` keeps returning false.
  dispose(): void;
};

export function createScheduler(opts: SchedulerOptions): Scheduler {
  const { peers, sim } = opts;
  const softPausable = opts.softPausable ?? false;
  let nextTick = opts.startTick ?? 0;
  // Soft-pause flag. Only ever set true when `softPausable` (the
  // no-remote-peer topology). Held across `tryAdvance` calls. The Session
  // freezes its whole per-tick protocol while this is set (it stops
  // broadcasting and stops advancing its heartbeat — see session.ts
  // `onClock`), so the buffer does NOT grow during a pause and the gate
  // reopens at exactly the tick it stopped on, with no backlog to drain on
  // `setPaused(false)`.
  let paused = false;

  // Ascending ASCII sort over the fixed peer set, computed once. The
  // flatten loop walks this list every tick — `Array.prototype.sort()` is
  // stable and lexicographic for strings, which is the order of
  // galaxy-commands.md. PeerId is `string` (sessions.md) so this compares
  // by codepoint and is independent of locale or runtime.
  const peerIdsAsc = peers
    .map((p) => p.id)
    .slice()
    .sort();

  // peerId → tick → packet. Per-peer Map keeps GC trivial: after committing
  // tick T, the packet at key T is deleted from each peer's inner map. The
  // outer Map is keyed by stable peer ids (never iterated for sim
  // decisions); the inner Map is keyed by tick number and is only ever
  // accessed by point lookup, so iteration order does not affect
  // determinism.
  const buffer = new Map<PeerId, Map<number, readonly Command[]>>();
  for (const peerId of peerIdsAsc) {
    if (buffer.has(peerId)) {
      // Caller bug: two peers with the same id would race in the buffer
      // and the gate. Fail loud at construction so SP/MP/test setup
      // surfaces it before the first packet flies.
      throw new Error(`createScheduler: duplicate peer id "${peerId}" in peers[]`);
    }
    buffer.set(peerId, new Map());
  }

  let disposed = false;
  const unsubs: Unsubscribe[] = [];
  for (const peer of peers) {
    const peerId = peer.id;
    const peerBuf = buffer.get(peerId)!;
    // `replayBuffered`: a transport-backed peer (WebRtcPeer) buffers every
    // frame that arrived before the gate existed — a remote whose Session
    // bootstrapped first has already broadcast its warmup/early ticks into
    // that window, and the gate MUST see them or it waits on the remote's
    // tick 0 forever. In-process peers ignore the flag.
    const u = peer.onMessage(
      (bytes) => {
        if (disposed) return;
        let packet;
        try {
          packet = decodePacket(bytes);
        } catch {
          // Not a command packet (a transport-level frame such as an RTT
          // probe, or garbage). The gate must never die to a stray frame —
          // drop it; the lockstep protocol only depends on real packets,
          // which always decode.
          return;
        }
        // Drop late packets for ticks already committed. A correct producer
        // never sends them (the inputDelay window is large enough); seeing
        // one means a misbehaving peer or a bug, but the gate has already
        // moved past, so dropping is the only sane recovery.
        if (packet.tick < nextTick) return;
        // Last-write-wins on duplicate (peerId, tick). v1 producers send one
        // packet per peer per tick; a duplicate would be a protocol error,
        // but overwrite keeps the gate's invariants simple — no half-applied
        // state, no exception out of a microtask handler.
        peerBuf.set(packet.tick, packet.commands);
      },
      { replayBuffered: true },
    );
    unsubs.push(u);
  }

  function tryAdvance(): boolean {
    if (disposed) return false;
    // Soft-pause holds the gate. Checked before the per-peer gate scan
    // so a paused session does no per-tick work beyond this branch.
    if (paused) return false;
    const t = nextTick;
    // Gate check: every peer must hold a packet for tick t.
    for (const peerId of peerIdsAsc) {
      const peerBuf = buffer.get(peerId)!;
      if (!peerBuf.has(t)) return false;
    }

    // Flatten in (peerId asc, cmd-idx asc) order; route by scope.kind.
    // Galaxy commands carry `peerId` so the SimAdapter can attribute
    // each one to its issuing peer (faction lookup; host-only auth for
    // `time-control` per galaxy-commands.md). Battle commands route by
    // `encounterId` and don't need peer attribution in v1 (auto-resolve
    // combat).
    const galaxyCmds: RoutedGalaxyCommand[] = [];
    const battleCmds = new Map<EncounterId, Command[]>();
    for (const peerId of peerIdsAsc) {
      const peerBuf = buffer.get(peerId)!;
      const commands = peerBuf.get(t)!;
      for (const cmd of commands) {
        if (cmd.scope.kind === 'galaxy') {
          galaxyCmds.push({ peerId, command: cmd });
        } else {
          const eid = cmd.scope.encounterId;
          let list = battleCmds.get(eid);
          if (list === undefined) {
            list = [];
            battleCmds.set(eid, list);
          }
          list.push(cmd);
        }
      }
      // Drop the consumed packet; we'll never re-read tick T after this.
      peerBuf.delete(t);
    }

    sim.onTick(t, { galaxy: galaxyCmds, battle: battleCmds });
    nextTick = t + 1;
    return true;
  }

  function getNextTick(): number {
    return nextTick;
  }

  function setPaused(next: boolean): void {
    // Hard no-op outside the no-remote-peer topology (MP) and after
    // dispose — a held gate must never be reachable when a `WebRtcPeer` is
    // present (it would stall the lockstep loop with no way to recover).
    if (!softPausable || disposed) return;
    paused = next;
  }

  function isPaused(): boolean {
    return paused;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const u of unsubs) u();
    unsubs.length = 0;
  }

  return { tryAdvance, getNextTick, setPaused, isPaused, dispose };
}
