// WebRTC connection establishment — `connectAsHost` / `connectAsGuest` negotiate
// a peer connection through the signaling Worker and resolve to a `WebRtcPeer`
// (webrtcPeer.ts) the moment the ordered+ reliable `RTCDataChannel` opens. The
// resolved peer satisfies the sessions.md `Peer` interface, so the Scheduler and
// Session treat it like any other peer.
//
// ── Signature note ── A host CANNOT know its room id up front: per signaling.md
// / the Worker's routing, a host opens a WS with NO
// `?room=` param, which is what TELLS the Worker to CREATE a room and ALLOCATE
// the id. The id only exists once the Worker replies `created`. So
// `connectAsHost` takes the host-authoritative `{ era, hostFactionId }` (what
// `create` actually carries, signaling.md) and surfaces the allocated id via the
// `onRoomCreated` callback the instant it arrives — which is also exactly when
// the lobby must render it, before the guest connects. `connectAsGuest(roomId)`
// takes the id. Both return `Promise<Peer>`; the guest's host-authoritative
// bootstrap payload (era + faction pair) is surfaced via `onBootstrap` *before*
// the promise resolves, matching the real timing — the guest renders
// `JoinConfirmScreen` from it before SDP, then seeds `bootstrapSession` from it
// once the peer is ready (signaling.md, lobby.md).
//
// ── Layering note ──
// These are single-attempt negotiation primitives: each owns one signaling
// socket for the lifetime of one handshake and closes it once the data channel
// is open. A room does not survive a guest who drops before that
// (realSignalingClient.ts). A guest-left or `error` before the channel opens
// rejects the returned promise with a typed `SignalingError`.
//
// Transports are injected (`openSocket`, `createConnection`) so the whole
// create → ICE → answer → channel-open flow is exercised in plain Node against
// fakes — with no real WebRTC stack. Defaults bind the browser globals.
//
// `net/` is OUTSIDE the determinism boundary: wall-clock-seeded ids
// (`newEnvelopeId`) are legitimate here, unlike in `core/` / sim.

import type { EraId, FactionId } from '@core/types';
import type { Peer, PeerId } from '@session/peer';

import type { HostBootstrapPayload, SignalingErrorCode } from './signaling';
import { createWebRtcPeer } from './webrtcPeer';
import {
  PROTOCOL_VERSION,
  isGuestPeerJoined,
  newEnvelopeId,
  type ClientMessage,
  type ServerMessage,
  type SignalPayload,
} from './wireProtocol';

// Label for the lockstep data channel. Cosmetic — both ends agree because the
// host names it and the guest receives it via `ondatachannel`.
const DATA_CHANNEL_LABEL = 'lockstep';

// The lossy redundancy lane (`Peer.sendUnreliable`): unordered, zero
// retransmits, carrying duplicate copies of recent input packets so a lost
// reliable frame fills from a redundant copy ~one tick later instead of
// stalling the lockstep gate for an SCTP retransmit round trip. Negotiated
// out-of-band (`negotiated: true` + a pinned id) so BOTH sides construct it
// locally the moment the connection exists — no `ondatachannel` arrival race
// against the reliable channel's `open` (which is what resolves the connect
// promise). The id just needs to dodge the low in-band DCEP assignments;
// both ends pin the same value by construction.
const UNRELIABLE_CHANNEL_LABEL = 'lockstep-lossy';
const UNRELIABLE_CHANNEL_ID = 42;

function createUnreliableChannel(connection: RTCPeerConnection): RTCDataChannel {
  return connection.createDataChannel(UNRELIABLE_CHANNEL_LABEL, {
    negotiated: true,
    id: UNRELIABLE_CHANNEL_ID,
    ordered: false,
    maxRetransmits: 0,
  });
}

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

// A connect failure carrying the closed-enum `SignalingErrorCode`
// (signaling.md) so a caller can map it to a `lobby.md` user-visible string via
// `SIGNALING_ERROR_STRINGS` (src/net/signaling.ts).
export class SignalingError extends Error {
  readonly code: SignalingErrorCode;
  constructor(code: SignalingErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'SignalingError';
    this.code = code;
  }
}

// -----------------------------------------------------------------------------
// Injectable transports
// -----------------------------------------------------------------------------

// The minimal signaling-socket shape the connect flow drives. The default
// (`defaultOpenSocket`) adapts a browser `WebSocket`; tests provide a fake wired
// to a mock Worker. Single-handler setters are sufficient — each connect owns
// its socket exclusively for one handshake.
export interface SignalingSocket {
  /** Send a JSON-encoded client message (signaling.md). */
  send(data: string): void;
  /** Close the socket. Idempotent from the caller's side. */
  close(): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: () => void): void;
  onError(cb: (err?: unknown) => void): void;
}

export type OpenSocket = (url: string) => SignalingSocket;
export type CreateConnection = (config: RTCConfiguration) => RTCPeerConnection;

export interface SignalingTransportOptions {
  /** Where the signaling Worker answers (signaling.md). Without it the
   *  connect rejects with `SignalingError('online-unavailable')`. */
  readonly signalingUrl?: string;
  /** Open a signaling WebSocket. Default: wraps the global `WebSocket`. */
  readonly openSocket?: OpenSocket;
  /** Construct an `RTCPeerConnection`. Default: `new RTCPeerConnection(config)`. */
  readonly createConnection?: CreateConnection;
  /** Abort an in-flight handshake (lobby cancel / back-out). Aborting BEFORE the
   *  data channel opens closes the signaling socket + any nascent connection and
   *  rejects the returned promise with `SignalingError('signaling-failed')`, so
   *  the Worker releases the room. Aborting after the channel is open is a no-op
   *  — the resolved `Peer` is owned by the Session by then. */
  readonly signal?: AbortSignal;
  /** Cloudflare Turnstile token (SECURITY: human-verification gate). Carried as
   *  the `?ts=` query param on the WS upgrade — a browser cannot set headers on
   *  a WebSocket upgrade — and verified by the Worker before it touches a room.
   *  Optional: omitted in tests / when no widget is configured (the Worker skips
   *  verification when its secret is absent). */
  readonly turnstileToken?: string;
}

export interface HostConnectOptions extends SignalingTransportOptions {
  /** Host-authoritative era (signaling.md `create`). */
  readonly era: EraId;
  /** Host-authoritative faction (signaling.md `create`). */
  readonly hostFactionId: FactionId;
  /** Optional display name carried on `create` (signaling.md). */
  readonly hostNickname?: string;
  /** Fires when the Worker allocates the room id (`created`, signaling.md).
   *  The lobby renders the id and sits in `peerStatus: 'waiting'`. */
  readonly onRoomCreated?: (e: { readonly roomId: string; readonly selfPeerId: PeerId }) => void;
  /** Fires when a guest joins (`peer-joined` to host, signaling.md);
   *  the host's `peerStatus` flips `waiting → connecting`. */
  readonly onGuestJoined?: (e: { readonly guestPeerId: PeerId }) => void;
}

export interface GuestConnectOptions extends SignalingTransportOptions {
  /** Optional display name carried on `join` (signaling.md). */
  readonly guestNickname?: string;
  /** Fires with the host-authoritative bootstrap payload (`peer-joined` to
   *  guest, signaling.md) BEFORE the peer is ready. The guest renders
   *  `JoinConfirmScreen` from it immediately and later seeds `bootstrapSession`
   *  from the same payload once the returned peer resolves. */
  readonly onBootstrap?: (e: {
    readonly payload: HostBootstrapPayload;
    readonly hostPeerId: PeerId;
    /** The guest's OWN worker-assigned id (PeerJoinedGuestMessage.selfPeerId).
     *  The guest names its self-loop peer with this so both clients agree on
     *  the `{hostPeerId, guestPeerId}` pair the lockstep Scheduler sorts by. */
    readonly selfPeerId: PeerId;
  }) => void;
}

// -----------------------------------------------------------------------------
// Public entry points
// -----------------------------------------------------------------------------

/**
 * Create a room as host and negotiate a peer connection to the first guest that
 * joins. Resolves to the connected `WebRtcPeer` (id = the guest's peerId) when
 * the data channel opens; rejects with a `SignalingError` on any pre-connect
 * failure (Worker error, socket close, ICE failure, guest left).
 */
export function connectAsHost(opts: HostConnectOptions): Promise<Peer> {
  if (opts.signalingUrl === undefined) return onlineUnavailable();
  // No `?room=` ⇒ CREATE; `?ts=` carries the Turnstile token (SECURITY).
  const url = appendTurnstile(opts.signalingUrl, opts.turnstileToken);
  const openSocket = opts.openSocket ?? defaultOpenSocket;
  const createConnection = opts.createConnection ?? defaultCreateConnection;

  return new Promise<Peer>((resolve, reject) => {
    const socket = openSocket(url); // no `?room=` ⇒ CREATE (signaling.md)
    const ctx = createScaffold(socket, resolve, reject);
    wireAbort(opts.signal, ctx);
    let negotiation: Negotiation | null = null;

    socket.onOpen(() => {
      ctx.send(
        opts.hostNickname === undefined
          ? {
              v: PROTOCOL_VERSION,
              t: 'create',
              id: newEnvelopeId(),
              era: opts.era,
              hostFactionId: opts.hostFactionId,
            }
          : {
              v: PROTOCOL_VERSION,
              t: 'create',
              id: newEnvelopeId(),
              era: opts.era,
              hostFactionId: opts.hostFactionId,
              hostNickname: opts.hostNickname,
            },
      );
    });
    socket.onClose(() =>
      ctx.failIfPending('signaling-failed', 'signaling socket closed before connect'),
    );
    socket.onError(() => ctx.failIfPending('signaling-failed', 'signaling socket error'));

    socket.onMessage((raw) => {
      const msg = parseServerMessage(raw);
      if (msg === null) return;
      void handleHostMessage(msg);
    });

    async function handleHostMessage(msg: ServerMessage): Promise<void> {
      switch (msg.t) {
        case 'created': {
          opts.onRoomCreated?.({ roomId: msg.roomId, selfPeerId: msg.peerId });
          const connection = createConnection({ iceServers: msg.iceServers.slice() });
          ctx.setConnection(connection);
          // Host is the offerer: create the ordered+reliable channel up front
          // so it is described in the offer. `ordered: true` is the default but
          // pinned for intent — lockstep needs in-order delivery.
          const channel = connection.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
          ctx.setUnreliableChannel(createUnreliableChannel(connection));
          channel.onopen = (): void => ctx.finish(channel);
          negotiation = createNegotiation(connection, ctx);
          return;
        }
        case 'peer-joined': {
          // Host variant: just the guest's id. Setting it flushes any ICE
          // candidates queued before the destination was known.
          ctx.setRemotePeerId(msg.peerId);
          opts.onGuestJoined?.({ guestPeerId: msg.peerId });
          const connection = ctx.connection;
          if (connection === null) return;
          try {
            const offer = await connection.createOffer();
            await connection.setLocalDescription(offer);
            ctx.relaySignal({ kind: 'offer', description: offer });
          } catch (e) {
            ctx.failIfPending('signaling-failed', `offer failed: ${String(e)}`);
          }
          return;
        }
        case 'signal': {
          if (ctx.isDuplicate(msg.msgId)) return; // hibernation dedup (signaling.md)
          if (negotiation === null) return;
          if (msg.payload.kind === 'answer') {
            await negotiation.applyRemoteDescription(msg.payload.description);
          } else if (msg.payload.kind === 'ice') {
            await negotiation.addRemoteIce(msg.payload.candidate);
          }
          // An `offer` to a host is a protocol error — ignore.
          return;
        }
        case 'peer-left':
          ctx.failIfPending('peer-disconnected', 'guest left before connect');
          return;
        case 'error':
          ctx.failIfPending(msg.code, `signaling error: ${msg.code}`);
          return;
      }
    }
  });
}

/**
 * Join an existing room as guest and negotiate a peer connection to the host.
 * Resolves to the connected `WebRtcPeer` (id = the host's peerId) when the data
 * channel opens; rejects with a `SignalingError` (e.g. `room-not-found`) on any
 * pre-connect failure.
 */
export function connectAsGuest(roomId: string, opts: GuestConnectOptions = {}): Promise<Peer> {
  if (opts.signalingUrl === undefined) return onlineUnavailable();
  // `?room=<id>` ⇒ JOIN (signaling.md); `?ts=` carries the Turnstile token.
  const url = appendTurnstile(appendRoom(opts.signalingUrl, roomId), opts.turnstileToken);
  const openSocket = opts.openSocket ?? defaultOpenSocket;
  const createConnection = opts.createConnection ?? defaultCreateConnection;

  return new Promise<Peer>((resolve, reject) => {
    const socket = openSocket(url);
    const ctx = createScaffold(socket, resolve, reject);
    wireAbort(opts.signal, ctx);
    let negotiation: Negotiation | null = null;

    socket.onOpen(() => {
      ctx.send(
        opts.guestNickname === undefined
          ? { v: PROTOCOL_VERSION, t: 'join', id: newEnvelopeId(), roomId }
          : {
              v: PROTOCOL_VERSION,
              t: 'join',
              id: newEnvelopeId(),
              roomId,
              guestNickname: opts.guestNickname,
            },
      );
    });
    socket.onClose(() =>
      ctx.failIfPending('signaling-failed', 'signaling socket closed before connect'),
    );
    socket.onError(() => ctx.failIfPending('signaling-failed', 'signaling socket error'));

    socket.onMessage((raw) => {
      const msg = parseServerMessage(raw);
      if (msg === null) return;
      void handleGuestMessage(msg);
    });

    async function handleGuestMessage(msg: ServerMessage): Promise<void> {
      switch (msg.t) {
        case 'peer-joined': {
          // The guest only ever receives the guest variant (era + faction +
          // ICE). The host variant arriving here is a routing bug — ignore.
          if (!isGuestPeerJoined(msg)) return;
          ctx.setRemotePeerId(msg.peerId); // the host's id
          opts.onBootstrap?.({
            payload: {
              era: msg.era,
              hostFactionId: msg.hostFactionId,
              guestFactionId: msg.guestFactionId,
            },
            hostPeerId: msg.peerId,
            selfPeerId: msg.selfPeerId,
          });
          const connection = createConnection({ iceServers: msg.iceServers.slice() });
          ctx.setConnection(connection);
          ctx.setUnreliableChannel(createUnreliableChannel(connection));
          // Guest is the answerer: the channel arrives via `ondatachannel`
          // after the offer's remote description is applied.
          connection.ondatachannel = (ev: RTCDataChannelEvent): void => {
            const channel = ev.channel;
            if (channel.readyState === 'open') {
              ctx.finish(channel);
              return;
            }
            channel.onopen = (): void => ctx.finish(channel);
          };
          negotiation = createNegotiation(connection, ctx);
          return;
        }
        case 'signal': {
          if (ctx.isDuplicate(msg.msgId)) return;
          if (negotiation === null) return;
          const connection = ctx.connection;
          if (msg.payload.kind === 'offer') {
            if (connection === null) return;
            try {
              await negotiation.applyRemoteDescription(msg.payload.description);
              const answer = await connection.createAnswer();
              await connection.setLocalDescription(answer);
              ctx.relaySignal({ kind: 'answer', description: answer });
            } catch (e) {
              ctx.failIfPending('signaling-failed', `answer failed: ${String(e)}`);
            }
          } else if (msg.payload.kind === 'ice') {
            await negotiation.addRemoteIce(msg.payload.candidate);
          }
          // An `answer` to a guest is a protocol error — ignore.
          return;
        }
        case 'peer-left':
          ctx.failIfPending('peer-disconnected', 'host left before connect');
          return;
        case 'error':
          ctx.failIfPending(msg.code, `signaling error: ${msg.code}`);
          return;
        case 'created':
          // A guest never receives `created` — ignore defensively.
          return;
      }
    }
  });
}

// -----------------------------------------------------------------------------
// Shared connect scaffold — socket send, signal relay (+ outbound ICE buffer),
// dedup, single-settle resolve/reject, transport teardown.
// -----------------------------------------------------------------------------

interface ConnectScaffold {
  readonly connection: RTCPeerConnection | null;
  setConnection(c: RTCPeerConnection): void;
  setUnreliableChannel(ch: RTCDataChannel): void;
  setRemotePeerId(id: PeerId): void;
  send(msg: ClientMessage): void;
  relaySignal(payload: SignalPayload): void;
  isDuplicate(msgId: string): boolean;
  fail(err: SignalingError): void;
  failIfPending(code: SignalingErrorCode, message: string): void;
  finish(channel: RTCDataChannel): void;
}

// Wire an optional caller `AbortSignal` to the scaffold's fail path. A pre-open
// abort tears the socket + connection down and rejects; a post-open abort is a
// no-op because `failIfPending` only acts while unsettled (the channel is up and
// the `Peer` is the Session's by then).
function wireAbort(signal: AbortSignal | undefined, ctx: ConnectScaffold): void {
  if (signal === undefined) return;
  if (signal.aborted) {
    ctx.failIfPending('signaling-failed', 'connect aborted');
    return;
  }
  signal.addEventListener('abort', () => ctx.failIfPending('signaling-failed', 'connect aborted'), {
    once: true,
  });
}

function createScaffold(
  socket: SignalingSocket,
  resolve: (p: Peer) => void,
  reject: (e: SignalingError) => void,
): ConnectScaffold {
  let settled = false;
  let connection: RTCPeerConnection | null = null;
  let unreliableChannel: RTCDataChannel | null = null;
  let remotePeerId: PeerId | null = null;
  const pendingOutbound: SignalPayload[] = [];
  const seen = new Set<string>();

  const send = (msg: ClientMessage): void => {
    try {
      socket.send(JSON.stringify(msg));
    } catch {
      /* socket gone — the handshake will time out / fail elsewhere */
    }
  };

  const relaySignal = (payload: SignalPayload): void => {
    if (remotePeerId === null) {
      // ICE can trickle before we know the destination peer (host, pre
      // peer-joined). Buffer and flush on `setRemotePeerId`.
      pendingOutbound.push(payload);
      return;
    }
    send({
      v: PROTOCOL_VERSION,
      t: 'signal',
      id: newEnvelopeId(),
      to: remotePeerId,
      payload,
      msgId: newEnvelopeId(),
    });
  };

  return {
    get connection(): RTCPeerConnection | null {
      return connection;
    },
    setConnection(c: RTCPeerConnection): void {
      connection = c;
    },
    setUnreliableChannel(ch: RTCDataChannel): void {
      unreliableChannel = ch;
    },
    setRemotePeerId(id: PeerId): void {
      remotePeerId = id;
      const queued = pendingOutbound.splice(0);
      for (const p of queued) relaySignal(p);
    },
    send,
    relaySignal,
    isDuplicate(msgId: string): boolean {
      if (seen.has(msgId)) return true;
      seen.add(msgId);
      return false;
    },
    fail(err: SignalingError): void {
      if (settled) return;
      settled = true;
      try {
        connection?.close();
      } catch {
        /* already closed */
      }
      socket.close();
      reject(err);
    },
    failIfPending(code: SignalingErrorCode, message: string): void {
      this.fail(new SignalingError(code, message));
    },
    finish(channel: RTCDataChannel): void {
      if (settled) return;
      if (remotePeerId === null || connection === null) return; // unreachable post-handshake
      settled = true;
      // Stop relaying late trickle candidates; the channel is up.
      connection.onicecandidate = null;
      const peer = createWebRtcPeer(remotePeerId, {
        connection,
        channel,
        // The lossy lane was pre-created with `negotiated: true` alongside
        // the connection; it may still be connecting (sendUnreliable drops
        // until it opens — webrtcPeer.ts).
        unreliableChannel: unreliableChannel ?? undefined,
      });
      // The WS is no longer needed once the channel is open (signaling.md);
      // closing it does NOT tear down the P2P connection.
      socket.close();
      resolve(peer);
    },
  };
}

// -----------------------------------------------------------------------------
// Negotiation helper — ICE trickle (out + in, with ordering buffers) and the
// connection-failure → reject path. Role-agnostic; host/guest supply the
// offer/answer logic.
// -----------------------------------------------------------------------------

interface Negotiation {
  /** Apply a remote SDP (offer for guest, answer for host) and flush any ICE
   *  candidates that arrived before the remote description was set. */
  applyRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void>;
  /** Add a remote ICE candidate, buffering until the remote description is set
   *  (addIceCandidate before setRemoteDescription throws in most stacks). */
  addRemoteIce(candidate: RTCIceCandidateInit): Promise<void>;
}

function createNegotiation(connection: RTCPeerConnection, ctx: ConnectScaffold): Negotiation {
  let remoteDescSet = false;
  const pendingInboundIce: RTCIceCandidateInit[] = [];

  connection.onicecandidate = (ev: RTCPeerConnectionIceEvent): void => {
    const candidate = ev.candidate;
    if (candidate === null) return; // null = end-of-candidates; nothing to relay
    const init =
      typeof candidate.toJSON === 'function'
        ? candidate.toJSON()
        : (candidate as unknown as RTCIceCandidateInit);
    ctx.relaySignal({ kind: 'ice', candidate: init });
  };

  connection.onconnectionstatechange = (): void => {
    if (connection.connectionState === 'failed') {
      ctx.failIfPending('signaling-failed', 'ICE connection failed during negotiation');
    }
  };

  return {
    async applyRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
      await connection.setRemoteDescription(desc);
      remoteDescSet = true;
      const queued = pendingInboundIce.splice(0);
      for (const c of queued) {
        try {
          await connection.addIceCandidate(c);
        } catch {
          /* stale / already-applied candidate — safe to drop */
        }
      }
    },
    async addRemoteIce(candidate: RTCIceCandidateInit): Promise<void> {
      if (!remoteDescSet) {
        pendingInboundIce.push(candidate);
        return;
      }
      try {
        await connection.addIceCandidate(candidate);
      } catch {
        /* stale candidate */
      }
    },
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function onlineUnavailable(): Promise<never> {
  return Promise.reject(new SignalingError('online-unavailable', 'no signaling address set'));
}

function parseServerMessage(raw: string): ServerMessage | null {
  try {
    const msg = JSON.parse(raw) as ServerMessage;
    if (typeof msg !== 'object' || msg === null || typeof (msg as { t?: unknown }).t !== 'string') {
      return null;
    }
    return msg;
  } catch {
    return null;
  }
}

function appendRoom(baseUrl: string, roomId: string): string {
  const u = new URL(baseUrl);
  u.searchParams.set('room', roomId);
  return u.toString();
}

// Append the Turnstile token as `?ts=` (SECURITY). A no-op when the token is
// absent (tests / no configured widget), leaving the URL untouched.
function appendTurnstile(baseUrl: string, token: string | undefined): string {
  if (token === undefined || token === '') return baseUrl;
  const u = new URL(baseUrl);
  u.searchParams.set('ts', token);
  return u.toString();
}

// -----------------------------------------------------------------------------
// Default browser transports
// -----------------------------------------------------------------------------

function defaultOpenSocket(url: string): SignalingSocket {
  const ws = new WebSocket(url);
  const handlers: {
    open?: () => void;
    message?: (data: string) => void;
    close?: () => void;
    error?: (err?: unknown) => void;
  } = {};

  ws.addEventListener('open', () => handlers.open?.());
  ws.addEventListener('message', (ev: MessageEvent) => {
    // The Worker speaks JSON strings only (signaling.md). A non-string
    // frame is not a protocol message; ignore it.
    if (typeof ev.data === 'string') handlers.message?.(ev.data);
  });
  ws.addEventListener('close', () => handlers.close?.());
  ws.addEventListener('error', (ev) => handlers.error?.(ev));

  return {
    send: (data) => ws.send(data),
    close: () => {
      try {
        ws.close();
      } catch {
        /* already closing/closed */
      }
    },
    onOpen: (cb) => {
      handlers.open = cb;
    },
    onMessage: (cb) => {
      handlers.message = cb;
    },
    onClose: (cb) => {
      handlers.close = cb;
    },
    onError: (cb) => {
      handlers.error = cb;
    },
  };
}

function defaultCreateConnection(config: RTCConfiguration): RTCPeerConnection {
  return new RTCPeerConnection(config);
}
