// Client-side view of the signaling wire protocol (signaling.md). This MIRRORS
// the authoritative server-side shape, which isn't in this repository yet: the
// signaling Worker is a separately deployable service that must NOT depend on
// `src/`, and the client must not depend on the Worker package, so the two
// declare the same envelope independently. Keep them in lock-step — a
// divergence is a wire break.
//
// Only the subset `connectAsHost` / `connectAsGuest` (peer.ts) actually
// produce or consume is modelled here. The `signal.payload` is opaque to the
// Worker; its *client-side* shape (offer / answer / ICE) is `SignalPayload`
// below — the Worker never inspects it, but both peers agree on it.
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM — pure
// types plus two tiny constructors, so the connect flow stays Node-testable
// behind injected transports.

import type { EraId, FactionId } from '@core/types';
import type { PeerId } from '@session/peer';

// Protocol version (signaling.md). The Worker rejects any inbound message with
// another `v` with `error { code: 'signaling-failed' }`, so two clients of
// different versions never meet in a room. Raise it (here and in the Worker)
// when the messages or the side and era ids in them change.
export const PROTOCOL_VERSION = 2 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

// A single ICE server entry as it arrives on the wire (signaling.md). It is
// directly consumable by `new RTCPeerConnection({ iceServers })`, so we type it
// as the DOM `RTCIceServer` — the Worker's structural `{ urls, username?,
// credential? }` is assignable to it.
export type IceServer = RTCIceServer;

// -----------------------------------------------------------------------------
// Client → Worker messages (signaling.md)
// -----------------------------------------------------------------------------

export interface CreateMessage {
  readonly v: ProtocolVersion;
  readonly t: 'create';
  readonly id: string; // sender-stamped envelope id (UUID)
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly hostNickname?: string;
}

export interface JoinMessage {
  readonly v: ProtocolVersion;
  readonly t: 'join';
  readonly id: string;
  readonly roomId: string;
  readonly guestNickname?: string;
}

export interface SignalMessage {
  readonly v: ProtocolVersion;
  readonly t: 'signal';
  readonly id: string;
  readonly to: PeerId;
  readonly payload: SignalPayload; // opaque to the Worker; relayed verbatim
  readonly msgId: string; // preserved end-to-end for client-side dedup
}

export interface LeaveMessage {
  readonly v: ProtocolVersion;
  readonly t: 'leave';
  readonly id: string;
}

export type ClientMessage = CreateMessage | JoinMessage | SignalMessage | LeaveMessage;

// -----------------------------------------------------------------------------
// Worker → Client messages (signaling.md)
// -----------------------------------------------------------------------------

export interface CreatedMessage {
  readonly v: ProtocolVersion;
  readonly t: 'created';
  readonly id: string;
  readonly roomId: string;
  readonly peerId: PeerId; // the host's own id
  readonly iceServers: readonly IceServer[];
}

// `peer-joined` arrives in two shapes that share a `t` value (signaling.md):
// the GUEST's reply carries the host-authoritative bootstrap payload + ICE
// servers; the HOST's reply carries only the guest's id. Receivers
// disambiguate by which fields are present (the host reply lacks `era`).
export interface PeerJoinedGuestMessage {
  readonly v: ProtocolVersion;
  readonly t: 'peer-joined';
  readonly id: string;
  readonly peerId: PeerId; // the host's id
  readonly selfPeerId: PeerId; // the guest's OWN id
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId;
  readonly iceServers: readonly IceServer[];
}

export interface PeerJoinedHostMessage {
  readonly v: ProtocolVersion;
  readonly t: 'peer-joined';
  readonly id: string;
  readonly peerId: PeerId; // the guest's id
}

export interface SignalRelayMessage {
  readonly v: ProtocolVersion;
  readonly t: 'signal';
  readonly id: string;
  readonly from: PeerId;
  readonly payload: SignalPayload;
  readonly msgId: string;
}

export interface PeerLeftMessage {
  readonly v: ProtocolVersion;
  readonly t: 'peer-left';
  readonly id: string;
  readonly peerId: PeerId; // the peer that left
  readonly reason: WireErrorCode; // currently only 'peer-disconnected'
}

export interface ErrorMessage {
  readonly v: ProtocolVersion;
  readonly t: 'error';
  readonly id: string;
  readonly code: WireErrorCode;
  readonly msgId?: string;
}

export type ServerMessage =
  | CreatedMessage
  | PeerJoinedGuestMessage
  | PeerJoinedHostMessage
  | SignalRelayMessage
  | PeerLeftMessage
  | ErrorMessage;

// The error codes the Worker sends (signaling.md), declared here so wire-decode
// stays self-contained. `@net/signaling`'s `SignalingErrorCode` has the same ones
// plus those only the client itself reports.
export type WireErrorCode =
  | 'room-not-found'
  | 'room-full'
  | 'room-expired'
  | 'signaling-failed'
  | 'peer-disconnected'
  | 'rate-limited'
  | 'verification-failed';

// -----------------------------------------------------------------------------
// SDP / ICE relay payload (signaling.md — opaque to the Worker)
// -----------------------------------------------------------------------------

// The client-side shape of `signal.payload`. The offerer (host) sends `offer`
// then trickles `ice`; the answerer (guest) replies `answer` then trickles
// `ice`. The Worker never parses this — it routes by `to` peerId only.
export type SignalPayload =
  | { readonly kind: 'offer'; readonly description: RTCSessionDescriptionInit }
  | { readonly kind: 'answer'; readonly description: RTCSessionDescriptionInit }
  | { readonly kind: 'ice'; readonly candidate: RTCIceCandidateInit };

// -----------------------------------------------------------------------------
// Type guards (the Worker tags by `t`; the two `peer-joined` shapes by `era`)
// -----------------------------------------------------------------------------

export function isGuestPeerJoined(
  msg: PeerJoinedGuestMessage | PeerJoinedHostMessage,
): msg is PeerJoinedGuestMessage {
  // The guest's reply is the only `peer-joined` carrying the era + faction set
  // + ICE servers (signaling.md). The host's reply has none of them.
  return 'era' in msg;
}

// -----------------------------------------------------------------------------
// Envelope id generation (NOT sim code — net is outside the determinism
// boundary, signaling.md, so a wall-clock-seeded UUID is legitimate here).
// -----------------------------------------------------------------------------

export function newEnvelopeId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // Fallback for any runtime lacking WebCrypto's randomUUID: a non-crypto id is
  // fine — envelope ids are correlation tokens, not security material.
  return `id-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
