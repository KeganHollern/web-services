// Real Worker-backed `SignalingClient` — the production replacement for
// `signalingStub.ts`. It implements the lobby-facing `SignalingClient` seam
// (signaling.ts) by composing the single-handshake primitives `connectAsHost` /
// `connectAsGuest` (peer.ts), which negotiate a real `RTCDataChannel` through
// the signaling Worker. With this swapped in (main.ts injects it
// into `mountLobbyRoot`), the host/guest lobby flow reaches a live `WebRtcPeer`
// and `onPeerReady` fires for real — the moment the lobby hands the connected
// peer up for the `[LocalHumanPeer, WebRtcPeer]` bootstrap (lobby.md).
//
// ── What this layer adds over the primitives ──
//   - Projects the connect callbacks (`onRoomCreated`, `onGuestJoined`,
//     `onBootstrap`) + the resolved `Peer` into the four lobby-facing moments
//     of `HostSession` / `GuestSession` (signaling.ts).
//   - `close()` aborts an in-flight handshake (host backout / guest cancel) via
//     an `AbortController` wired to the connect primitive's `signal` (peer.ts),
//     so the Worker releases the room. After `onPeerReady` it is a no-op — the
//     resolved `WebRtcPeer` is owned by the Session by then, NOT this client
//     (closing it here would kill the live game connection; same contract as
//     the stub, signalingStub.ts).
//   - Reads `VITE_SIGNALING_URL` (build environment / `.env.local`). In
//     development it falls back to a relay on this computer; a build
//     without it has no online play.
//
// ── A room does not survive a guest who drops ── `connectAsHost` owns ONE
// signaling socket for ONE handshake and closes it on any pre-connect failure
// (peer.ts layering note), which closes the Worker room. So a guest dropping
// mid-handshake cannot revert the host to `waiting` on the SAME room id; that
// would need a client that keeps the host WS open. A pre-connect guest drop is
// surfaced to the host as a recoverable `signaling-failed` ("Connection failed.
// Try again."): the host cancels and creates a fresh room. The IN-SESSION
// disconnect (a peer dropping after the game starts) is handled downstream by
// `WebRtcPeer.onClose` + the connection-lost modal (main.ts), not here.
//
// This module touches `import.meta.env` + the browser WebRTC/WebSocket globals
// (through the primitives' defaults), so it is browser-only and lives in `net/`
// (sessions.md). Tests drive it through injected `openSocket` /
// `createConnection` fakes, the same posture as net/__tests__/peer.test.ts.

import type { Peer, PeerId, Unsubscribe } from '@session/peer';

import { connectAsGuest, connectAsHost, SignalingError } from './peer';
import type { GuestConnectOptions, HostConnectOptions } from './peer';
import type {
  GuestSession,
  HostBootstrapPayload,
  HostSession,
  SignalingClient,
  SignalingErrorCode,
} from './signaling';

// -----------------------------------------------------------------------------
// Signaling endpoint resolution.
// -----------------------------------------------------------------------------

/** Where a relay on this computer answers. */
const DEV_SIGNALING_URL = 'ws://localhost:8787/';

type SignalingEnv = { readonly VITE_SIGNALING_URL?: string; readonly DEV?: boolean };

/**
 * The signaling address for this build, or undefined when it has no online play.
 * `env` is `import.meta.env`, which a bare Node import doesn't have.
 */
export function resolveSignalingUrl(env: SignalingEnv | undefined): string | undefined {
  if (env?.VITE_SIGNALING_URL) return env.VITE_SIGNALING_URL;
  return env?.DEV === true ? DEV_SIGNALING_URL : undefined;
}

// -----------------------------------------------------------------------------
// Tiny single-event emitter (mirrors signalingStub.ts's pattern).
// -----------------------------------------------------------------------------

type Emitter<T> = {
  on(cb: (e: T) => void): Unsubscribe;
  emit(e: T): void;
  clear(): void;
};

function createEmitter<T>(): Emitter<T> {
  const listeners = new Set<(e: T) => void>();
  return {
    on(cb): Unsubscribe {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    emit(e): void {
      for (const cb of Array.from(listeners)) cb(e);
    },
    clear(): void {
      listeners.clear();
    },
  };
}

// Normalize a connect-primitive rejection to a `SignalingErrorCode`. A
// `SignalingError` carries its `code`; anything else is an unexpected failure
// surfaced as `signaling-failed` (signaling.md closed enum — no free text).
function codeOf(err: unknown): SignalingErrorCode {
  return err instanceof SignalingError ? err.code : 'signaling-failed';
}

// -----------------------------------------------------------------------------
// Real client.
// -----------------------------------------------------------------------------

export type WorkerSignalingDeps = {
  /** Override the signaling address. Defaults to `resolveSignalingUrl`. */
  readonly signalingUrl?: string;
  /** Injectable socket opener (tests). Forwarded to the connect primitives. */
  readonly openSocket?: HostConnectOptions['openSocket'];
  /** Injectable RTCPeerConnection factory (tests). Forwarded to the primitives. */
  readonly createConnection?: HostConnectOptions['createConnection'];
};

/**
 * Build the production `SignalingClient` over the real Worker. Inject
 * `openSocket` / `createConnection` in tests to drive the full
 * create → ICE → channel-open flow against fakes with no real WebRTC stack.
 */
export function createWorkerSignalingClient(deps: WorkerSignalingDeps = {}): SignalingClient {
  const signalingUrl = deps.signalingUrl ?? resolveSignalingUrl(import.meta.env);
  const transport = {
    ...(signalingUrl !== undefined ? { signalingUrl } : {}),
    ...(deps.openSocket !== undefined ? { openSocket: deps.openSocket } : {}),
    ...(deps.createConnection !== undefined ? { createConnection: deps.createConnection } : {}),
  };

  return {
    hostRoom(payload: HostBootstrapPayload | null, turnstileToken?: string): HostSession {
      const created = createEmitter<{ roomId: string; selfPeerId: PeerId }>();
      const peerJoined = createEmitter<{ guestPeerId: PeerId }>();
      const peerReady = createEmitter<{ peer: Peer; guestPeerId: PeerId }>();
      const peerLeft = createEmitter<{ reason: SignalingErrorCode }>();
      const error = createEmitter<{ code: SignalingErrorCode }>();

      const abort = new AbortController();
      let closed = false;
      let ready = false;

      const clearAll = (): void => {
        created.clear();
        peerJoined.clear();
        peerReady.clear();
        peerLeft.clear();
        error.clear();
      };

      if (payload === null) {
        // Defensive: the controller resolves the load-save payload BEFORE
        // opening the room (signalingController.startHost reads the save and
        // gates on `openHostRoomIfReady`), so a null payload reaching here is
        // a caller bug — fail it as a recoverable signaling error rather than
        // sending a malformed `create`.
        queueMicrotask(() => {
          if (!closed) error.emit({ code: 'signaling-failed' });
        });
      } else {
        const opts: HostConnectOptions = {
          ...transport,
          signal: abort.signal,
          ...(turnstileToken !== undefined ? { turnstileToken } : {}),
          era: payload.era,
          hostFactionId: payload.hostFactionId,
          onRoomCreated: ({ roomId, selfPeerId }) => {
            if (!closed) created.emit({ roomId, selfPeerId });
          },
          onGuestJoined: ({ guestPeerId }) => {
            if (!closed) peerJoined.emit({ guestPeerId });
          },
        };
        connectAsHost(opts)
          .then((peer) => {
            ready = true;
            if (!closed) peerReady.emit({ peer, guestPeerId: peer.id });
          })
          .catch((err: unknown) => {
            // A `close()`-driven abort rejects too; swallow it (the host cancelled).
            if (closed) return;
            // No room-survival across guest churn in v1 (file header): any
            // pre-connect failure — guest drop included — is a recoverable
            // `signaling-failed` for the host.
            error.emit({
              code: codeOf(err) === 'peer-disconnected' ? 'signaling-failed' : codeOf(err),
            });
          });
      }

      return {
        onCreated: created.on,
        onPeerJoined: peerJoined.on,
        onPeerReady: peerReady.on,
        onPeerLeft: peerLeft.on,
        onError: error.on,
        close(): void {
          if (closed) return;
          closed = true;
          // Abort only matters pre-ready: after `onPeerReady` the Session owns
          // the peer and aborting the (already-settled) handshake is a no-op.
          if (!ready) abort.abort();
          clearAll();
        },
      };
    },

    joinRoom(roomId: string, turnstileToken?: string): GuestSession {
      const peerJoined = createEmitter<{
        payload: HostBootstrapPayload;
        hostPeerId: PeerId;
        selfPeerId: PeerId;
      }>();
      const peerReady = createEmitter<{ peer: Peer; hostPeerId: PeerId }>();
      const closedEv = createEmitter<{ reason: SignalingErrorCode }>();
      const error = createEmitter<{ code: SignalingErrorCode }>();

      const abort = new AbortController();
      let closed = false;
      let ready = false;
      let bootstrapped = false;

      const clearAll = (): void => {
        peerJoined.clear();
        peerReady.clear();
        closedEv.clear();
        error.clear();
      };

      const opts: GuestConnectOptions = {
        ...transport,
        signal: abort.signal,
        ...(turnstileToken !== undefined ? { turnstileToken } : {}),
        onBootstrap: ({ payload, hostPeerId, selfPeerId }) => {
          bootstrapped = true;
          if (!closed) peerJoined.emit({ payload, hostPeerId, selfPeerId });
        },
      };
      connectAsGuest(roomId, opts)
        .then((peer) => {
          ready = true;
          if (!closed) peerReady.emit({ peer, hostPeerId: peer.id });
        })
        .catch((err: unknown) => {
          if (closed) return;
          const code = codeOf(err);
          // Before the host payload landed → a join-attempt failure
          // (room-not-found / room-full / signaling-failed): `onError`, which the
          // controller rejects the `joinGuest` promise with so `JoinRoomScreen`
          // shows it. After the payload → the host vanished post-confirm: `onClosed`
          // ("Host disconnected") so `JoinConfirmScreen` flips to its error state
          // (lobby.md).
          if (bootstrapped) closedEv.emit({ reason: code });
          else error.emit({ code });
        });

      return {
        onPeerJoined: peerJoined.on,
        onPeerReady: peerReady.on,
        onClosed: closedEv.on,
        onError: error.on,
        close(): void {
          if (closed) return;
          closed = true;
          if (!ready) abort.abort();
          clearAll();
        },
      };
    },
  };
}
