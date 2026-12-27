// Multiplayer Session bootstrap — wire the Session / Scheduler into the 2-peer MP
// topology (sessions.md, lobby.md).
//
// The lockstep buffer, gate, command ring, target-tick scheduling and configurable input
// delay live in `src/session/`. This module only assembles the MP peer set and funnels it
// through the SAME `bootstrapSession` entry point the lobby uses, so there is one code
// path that constructs a Session.
//
// ── The MP peer set (sessions.md, lobby.md) ──
//   MP host:  [LocalHumanPeer(self-loop, id = hostPeerId),  WebRtcPeer(id = guestPeerId)]
//   MP guest: [LocalHumanPeer(self-loop, id = guestPeerId), WebRtcPeer(id = hostPeerId)]
// The local human is a self-loop peer (`createSelfLoopPeer`, sessions.md): its `send`
// loops the local player's packet back into the gate so local commands enter the
// Scheduler the same way as the remote peer's, with no "skip self" path. The remote slot
// is the connected `WebRtcPeer` — from the Session's point of view it is
// indistinguishable from a `LoopbackPeer` except for latency, which is exactly why
// nothing below this seam changes between SP and MP.
//
// ── Peer-id agreement is the lockstep invariant ──
// The Scheduler keys its per-peer buffer by `Peer.id` and flattens each tick's
// commands in `(peerId asc, cmd-idx asc)` order (galaxy-commands.md). For the two clients
// to commit bit-identical command lists every tick, BOTH must hold the SAME pair of ids —
// only the local/remote split flips. That holds because:
//   - the Worker assigns `hostPeerId` / `guestPeerId` and hands each to both
//     sides (signaling.md): the host learns the guest's id on `peer-joined`, the guest
//     learns the host's id on `peer-joined`;
//   - `WebRtcPeer.id` is the REMOTE peer's id (webrtcPeer.ts file header), so the
//     host's remote peer is `guestPeerId` and the guest's is `hostPeerId`;
//   - `localPeerId` here is THIS client's own Worker-assigned id, so the host's
//     self-loop is `hostPeerId` and the guest's is `guestPeerId`.
// Net: both Schedulers see `{ hostPeerId, guestPeerId }` and sort identically.
// Surfacing the guest's own id to the guest (so its self-loop id matches what
// the host calls it) is the signaling layer's job; this module trusts the
// `localPeerId` it is handed. The peer ↔ faction binding the SimAdapter reads
// (`peerToFaction`, lobby.md) must likewise be identical on both clients — that is built
// upstream where the `SimAdapter` is, not here.
//
// ── Input delay ──
// MP uses the SAME constant as SP: `bootstrapSession` defaults `inputDelay` to
// `DEFAULT_INPUT_DELAY` (3) when `deps.inputDelay` is omitted. There is NO
// MP-specific override — the only knob is the one on the Session, and callers leave it at
// the default unless a test pins it.
//
// ── Soft-pause ──
// `bootstrapSession` derives `softPausable` from `result.mode`: an `'mp'` result
// yields `softPausable: false`, so the Scheduler ignores `setPaused` and the MP
// PauseMenu is overlay-only (a held local gate would desync the remote peer —
// galaxy-commands.md, sessions.md). That is why `bootstrapMultiplayerSession` asserts
// `result.mode === 'mp'`: an `'sp'` result here would soft-pause one peer of a live
// lockstep session and stall the other.
//
// This module is pure TS (no DOM / RTC API) so the 2-client determinism test
// drives it headlessly in Node over loopback peers; the real `WebRtcPeer` and the
// cross-browser CI run slot in with zero changes here.

import { bootstrapSession, type BootstrapSessionDeps } from '@lobby/bootstrap';
import type { LobbyResult } from '@lobby/types';
import { isAiPeer } from '@session/aiPeer';
import { createSelfLoopPeer } from '@session/loopback';
import type { Peer, PeerId } from '@session/peer';
import type { Session } from '@session/session';

export type MultiplayerPeerSetOptions = {
  // THIS client's own Worker-assigned peer id (signaling.md): the host's own
  // id from `created`, the guest's own id (which the signaling layer must
  // surface). The local human's self-loop peer is built with this id, so it
  // matches the id the remote client calls this peer by.
  readonly localPeerId: PeerId;
  // The connected remote `Peer` — the `WebRtcPeer` from `connectAsHost` /
  // `connectAsGuest`, whose `id` is already the REMOTE peer's id. In the
  // headless determinism test this is one end of a `createLoopbackPair`.
  readonly remotePeer: Peer;
};

/**
 * Build the MP peer set (lobby.md — `[LocalHumanPeer, WebRtcPeer]`), the MP
 * analog of `buildSinglePlayerPeers`. The local human is a self-loop peer
 * (sessions.md) constructed from `localPeerId`; the remote slot is the caller's
 * already-connected `Peer`.
 *
 * Peer order is cosmetic — the Scheduler sorts by peer id before flattening
 * (galaxy-commands.md), so `[local, remote]` on the host and `[local, remote]` on
 * the guest produce the same committed order on both sides. The order here
 * mirrors `buildSinglePlayerPeers` for readability only.
 *
 * @throws if the remote peer's id collides with `localPeerId` (the Scheduler
 *   would race two channels into one buffer key), or if the remote slot is an
 *   `AiPeer` — the MP remote is a real transport, and treating it as AI would
 *   wrongly drive `AiDriver.onTickCommitted` against a remote human.
 */
export function buildMultiplayerPeers(opts: MultiplayerPeerSetOptions): readonly Peer[] {
  const { localPeerId, remotePeer } = opts;
  if (remotePeer.id === localPeerId) {
    throw new Error(
      `buildMultiplayerPeers: remotePeer.id '${remotePeer.id}' collides with the local peer id`,
    );
  }
  if (isAiPeer(remotePeer)) {
    // The MP remote is a `WebRtcPeer` (a real human over the wire), never an
    // in-process `AiPeer`. An AiPeer in this slot would receive the per-commit
    // `notifyTickCommitted` fan-out (session.ts) — driving a phantom AI for a
    // remote human. Fail loud rather than desync.
    throw new Error(
      'buildMultiplayerPeers: remote slot must be a transport Peer (WebRtcPeer), not an AiPeer',
    );
  }
  const localPeer = createSelfLoopPeer(localPeerId);
  return [localPeer, remotePeer];
}

/**
 * Construct and start the 2-peer MP `Session` (sessions.md). Assembles the
 * `[LocalHumanPeer, WebRtcPeer]` peer set and hands it to the lobby's
 * `bootstrapSession` — the single Session construction site (lobby.md) — so the
 * Scheduler, gate, buffer, and input-delay behaviour are bit-for-bit the same
 * code SP runs. `bootstrapSession` calls `session.start()` internally.
 *
 * `deps` is the same `BootstrapSessionDeps` the SP path passes (clock, sim,
 * getSnapshot, optional inputDelay / startTick). Leave `inputDelay` unset to
 * inherit the SP default (`DEFAULT_INPUT_DELAY`, sessions.md) — there is no
 * MP-specific override.
 *
 * @throws if `result.mode !== 'mp'`. `bootstrapSession` reads `result.mode` for
 *   `softPausable`; an `'sp'` result would make this MP session soft-pausable,
 *   and a held gate in a live lockstep session stalls the remote peer.
 */
export function bootstrapMultiplayerSession(
  result: LobbyResult,
  opts: MultiplayerPeerSetOptions,
  deps: BootstrapSessionDeps,
): Session {
  if (result.mode !== 'mp') {
    throw new Error(`bootstrapMultiplayerSession: result.mode must be 'mp' (got '${result.mode}')`);
  }
  const peers = buildMultiplayerPeers(opts);
  return bootstrapSession(result, peers, deps);
}
