// Signaling client seam — the stable contract the lobby's MP screens consume
// and that `realSignalingClient.ts` implements (signaling.md; lobby.md).
//
// This module owns ONLY the lobby-facing projection of signaling.md — the
// subset the pre-game lobby needs to drive `CreateRoomScreen` /
// `JoinRoomScreen` / `JoinConfirmScreen` and the host/guest bootstrap. It does
// NOT model the SDP/ICE relay (`signal` messages, signaling.md): that is the
// `WebRtcPeer` state machine's internal concern (sessions.md), opaque to the
// lobby. The lobby cares about exactly four moments:
//
//   1. room created  → host shows the room ID (`peerStatus: 'waiting'`)
//   2. peer joined    → host `waiting → connecting`; guest gets the
//                       host-authoritative `{ era, host/guestFactionId }`
//                       payload and renders JoinConfirm
//   3. peer ready     → the `RTCDataChannel` is open both ends; the connected
//                       `Peer` (the `WebRtcPeer`) is handed up for bootstrap
//   4. peer left / error → the disconnect edge cases
//
// The `SignalingClient` interface is what `createLobbySignaling`
// (ui/lobby/signalingController.ts) talks to. The game uses the Worker-backed
// client (`realSignalingClient.ts`); tests use a stub (`signalingStub.ts`)
// that fakes these four moments with no real network.
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM — this is
// a pure transport contract so the controller's logic stays Node-testable.

import type { EraId, FactionId } from '@core/types';
import type { Peer, PeerId, Unsubscribe } from '@session/peer';

// -----------------------------------------------------------------------------
// Error codes (signaling.md — closed enum, 1:1 with lobby.md strings)
// -----------------------------------------------------------------------------

// The closed error enum. Each value maps to exactly one user-visible string
// (below) and one recovery flow. No free-form error text crosses the seam
// (signaling.md).
export type SignalingErrorCode =
  | 'room-not-found'
  | 'room-full'
  | 'room-expired'
  | 'signaling-failed'
  | 'peer-disconnected'
  | 'rate-limited'
  | 'verification-failed'
  // Never sent by the Worker: this build has no signaling address.
  | 'online-unavailable';

// User-visible strings, sourced from signaling.md (Errors).
// `peer-disconnected` carries the GUEST-facing wording ("Host disconnected."):
// on the host side a guest drop is a silent `waiting` revert, so the string is
// only ever rendered to a guest whose host vanished.
export const SIGNALING_ERROR_STRINGS: Record<SignalingErrorCode, string> = {
  'room-not-found': 'Room not found. Check the code and try again.',
  'room-full': 'Room is already full.',
  'room-expired': 'Room expired. Ask the host to create a new room.',
  'signaling-failed': 'Connection failed. Try again.',
  'peer-disconnected': 'Host disconnected.',
  // SECURITY gate rejections, surfaced over the same
  // typed-`error` path as the rest.
  'rate-limited': 'Too many attempts. Please wait a moment and try again.',
  'verification-failed': 'Verification failed. Please try again.',
  'online-unavailable': 'Online play isn’t available.',
};

// -----------------------------------------------------------------------------
// Host-authoritative bootstrap payload (signaling.md; lobby.md)
// -----------------------------------------------------------------------------

// The single message that realises lobby.md: the host's resolved era +
// faction pair, delivered to the guest on `peer-joined` BEFORE any SDP
// exchange. The guest's `JoinConfirmScreen` renders entirely from this; the
// guest never sees an era / faction picker (lobby.md host authority).
// `guestFactionId` is computed by the Worker from the era's two-faction set
// (signaling.md) so the guest does not recompute the pair locally.
export type HostBootstrapPayload = {
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId;
};

// -----------------------------------------------------------------------------
// Room ID (signaling.md — 6-char Crockford base32, no I/L/O/U)
// -----------------------------------------------------------------------------

// Crockford base32 minus the look-alike letters I, L, O, U (signaling.md).
// 32^6 ≈ 1.07 B namespace; easy to type, copy, and read aloud over Discord.
export const ROOM_ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ROOM_ID_LENGTH = 6;

/**
 * Allocate a candidate room ID. The real Worker owns uniqueness (collision
 * retry against the DO store, signaling.md); the lobby just renders whatever id
 * it is handed (lobby.md). `rng` is injectable so tests can pin the id —
 * room-id generation is NOT sim code (it lives in `src/net`, outside the
 * determinism boundary of `src/core`, `src/galaxy` and `src/battle`), so
 * `Math.random` is the legitimate default here.
 */
export function generateRoomId(rng: () => number = Math.random): string {
  let id = '';
  for (let i = 0; i < ROOM_ID_LENGTH; i++) {
    const idx = Math.floor(rng() * ROOM_ID_ALPHABET.length) % ROOM_ID_ALPHABET.length;
    id += ROOM_ID_ALPHABET[idx];
  }
  return id;
}

// -----------------------------------------------------------------------------
// Session interfaces (signaling.md)
// -----------------------------------------------------------------------------

// The host's view of a room. Created by `SignalingClient.hostRoom`; mirrors the
// Worker→host messages of signaling.md that the lobby reacts to.
export interface HostSession {
  /** `created` (signaling.md): the room ID is allocated. The host renders
   *  it and sits in `peerStatus: 'waiting'`. */
  onCreated(cb: (e: { readonly roomId: string; readonly selfPeerId: PeerId }) => void): Unsubscribe;
  /** `peer-joined` to host (signaling.md): a guest connected. Host
   *  `peerStatus` flips `waiting → connecting`. */
  onPeerJoined(cb: (e: { readonly guestPeerId: PeerId }) => void): Unsubscribe;
  /** The `RTCDataChannel` is open both ends (signaling.md). The
   *  connected `WebRtcPeer` is handed up so the host can bootstrap
   *  `[LocalHumanPeer, WebRtcPeer]` (lobby.md). */
  onPeerReady(cb: (e: { readonly peer: Peer; readonly guestPeerId: PeerId }) => void): Unsubscribe;
  /** `peer-left` (signaling.md): the guest dropped before bootstrap. Host
   *  `peerStatus` reverts to `waiting`; the room stays open (lobby.md). */
  onPeerLeft(cb: (e: { readonly reason: SignalingErrorCode }) => void): Unsubscribe;
  /** `error` (signaling.md): an unrecoverable signaling failure. */
  onError(cb: (e: { readonly code: SignalingErrorCode }) => void): Unsubscribe;
  /** Tear down the room + any in-progress `WebRtcPeer` (host cancel / backout,
   *  lobby.md). Idempotent. */
  close(): void;
}

// The guest's view of a room. Created by `SignalingClient.joinRoom`; mirrors the
// Worker→guest messages of signaling.md.
export interface GuestSession {
  /** `peer-joined` to guest (signaling.md): the host-authoritative
   *  payload, the host's id, and the guest's OWN id. The guest renders
   *  `JoinConfirmScreen` from the payload immediately, before SDP (lobby.md);
   *  `selfPeerId` is carried so the guest can build its self-loop peer with the
   *  same id the host calls it by — both clients then hold the identical
   *  `{hostPeerId, guestPeerId}` pair the lockstep Scheduler sorts by
   *  (sessions.md, galaxy-commands.md). */
  onPeerJoined(
    cb: (e: {
      readonly payload: HostBootstrapPayload;
      readonly hostPeerId: PeerId;
      readonly selfPeerId: PeerId;
    }) => void,
  ): Unsubscribe;
  /** The host's `WebRtcPeer` is ready (signaling.md). The guest
   *  bootstraps `[WebRtcPeer(host), LocalHumanPeer]` in lockstep with the host
   *  (lobby.md). */
  onPeerReady(cb: (e: { readonly peer: Peer; readonly hostPeerId: PeerId }) => void): Unsubscribe;
  /** The host vanished — `peer-left` / WS close before bootstrap
   * (signaling.md).
   *  The guest's `JoinConfirmScreen` flips to error ("Host disconnected"); no
   *  `Session` was ever constructed (lobby.md). */
  onClosed(cb: (e: { readonly reason: SignalingErrorCode }) => void): Unsubscribe;
  /** `error` (signaling.md): e.g. `room-not-found` on a bad room ID. */
  onError(cb: (e: { readonly code: SignalingErrorCode }) => void): Unsubscribe;
  /** Disconnect (guest cancel, lobby.md). Idempotent. */
  close(): void;
}

// The transport the lobby's MP flow talks to. `hostRoom` opens a room (sends
// `create`); `joinRoom` joins one (sends `join`). `realSignalingClient.ts`
// implements it over the Worker WebSocket, `signalingStub.ts` fakes it for
// tests.
export interface SignalingClient {
  /**
   * Open a room as host. `payload` is the host-authoritative era + faction
   * pair the Worker echoes to the guest on `peer-joined`. It may be `null` for
   * the `load-save` MP host: that pair is only known after the saved
   * `GalaxyState` loads (its `era` drives the guest faction, lobby.md), so the
   * real client resolves it after loading. The stub ignores it.
   */
  hostRoom(payload: HostBootstrapPayload | null, turnstileToken?: string): HostSession;
  /** Join a room as guest by its (host-shared) room ID. `turnstileToken` is the
   *  Cloudflare Turnstile human-verification token (SECURITY); optional so the
   *  stub and tests omit it (the Worker skips verification with no secret). */
  joinRoom(roomId: string, turnstileToken?: string): GuestSession;
}
