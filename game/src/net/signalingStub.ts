// Stub signaling client for tests of the lobby.
//
// This fakes the four lobby-facing moments of `SignalingClient` (signaling.md)
// with no real network:
//
//   - `hostRoom(payload)`  → fabricates a Crockford room ID and emits `created`
//     immediately (the host renders the id, sits in `waiting`). It does NOT
//     auto-progress to `connecting`/`connected`: with no real Worker there is
//     no real guest to wait for, so a host parks on the room ID (the connect →
//     bootstrap path is driven by the `__simulate*` hooks, which the controller
//     unit tests use to exercise the host state machine).
//   - `joinRoom(roomId)`   → emits a fabricated `peer-joined` immediately so the
//     guest renders `JoinConfirmScreen` right away. The fabricated payload is
//     the v1 era with the host as Charter / guest as Marshalate (lobby.md
//     pairing).
//
// The `__simulate*` hooks expose the remaining lifecycle events (guest
// join/ready/left, host ready/disconnect, errors) so tests — and a future dev
// affordance — can drive the disconnect edge cases deterministically. They are
// namespaced with `__` and live only on the stub types, never on the
// `SignalingClient` interface the lobby consumes.
//
// Emission timing: the initial `created` / `peer-joined` fire on the next
// microtask (like the loopback `Peer`, src/session/loopback.ts) so a consumer
// that subscribes synchronously after `hostRoom` / `joinRoom` returns still
// catches them. The `__simulate*` hooks emit synchronously — tests call them
// after wiring subscriptions, so there is no race to defer around.
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM —
// `queueMicrotask` is a Node 18+ / browser global.

import type { CloseReason, Peer, PeerId, Unsubscribe } from '@session/peer';

import {
  generateRoomId,
  type GuestSession,
  type HostBootstrapPayload,
  type HostSession,
  type SignalingErrorCode,
} from './signaling';

// The fabricated host-authoritative payload a stub guest receives. The standard
// era with the host as Charter and the guest as Marshalate (the guest is the
// other faction). With no real host to read a `create` from, the stub picks this
// fixed pair so `JoinConfirmScreen` has concrete content to render.
export const STUB_GUEST_PAYLOAD: HostBootstrapPayload = {
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
};

// -----------------------------------------------------------------------------
// Tiny single-event emitter (mirrors the loopback listener-set pattern).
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
      // Snapshot so a handler that subscribes / unsubscribes mid-emit does not
      // perturb this pass (same rule as loopback.ts).
      for (const cb of Array.from(listeners)) cb(e);
    },
    clear(): void {
      listeners.clear();
    },
  };
}

// -----------------------------------------------------------------------------
// Stub `WebRtcPeer` — an inert `Peer` placeholder.
// -----------------------------------------------------------------------------

// A minimal `Peer` standing in for the real `WebRtcPeer`. `send` is inert
// and `onMessage` never fires — no `Session` is constructed in the stub, so
// the peer is only ever carried through the bootstrap seam, never used for
// traffic. `close()` / `onClose` work so a consumer can observe the
// teardown half of the lifecycle if it wires one.
export function createStubPeer(id: PeerId): Peer {
  const closeListeners = new Set<(reason: CloseReason) => void>();
  let closed = false;
  let closeReason: CloseReason | null = null;
  return {
    get id() {
      return id;
    },
    send(): void {
      /* inert — no Session in the stub */
    },
    onMessage(): Unsubscribe {
      return () => {};
    },
    close(): void {
      if (closed) return;
      closed = true;
      closeReason = { kind: 'local' };
      for (const cb of Array.from(closeListeners)) cb(closeReason);
      closeListeners.clear();
    },
    onClose(cb): Unsubscribe {
      if (closed) {
        const reason = closeReason!;
        queueMicrotask(() => cb(reason));
        return () => {};
      }
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
  };
}

// -----------------------------------------------------------------------------
// Stub session types — `SignalingClient` sessions + `__simulate*` test hooks.
// -----------------------------------------------------------------------------

export interface StubHostSession extends HostSession {
  /** Drive `waiting → connecting` (a guest connected). */
  __simulateGuestJoin(): void;
  /** Drive `connecting → connected` + emit the ready `WebRtcPeer` (bootstrap). */
  __simulateGuestReady(): void;
  /** Drive the guest-disconnect revert `connecting`/`connected` → `waiting`
   *  (lobby.md). */
  __simulateGuestLeft(): void;
  /** Emit a signaling error (e.g. `signaling-failed`). */
  __simulateError(code: SignalingErrorCode): void;
}

export interface StubGuestSession extends GuestSession {
  /** Emit the host's ready `WebRtcPeer` (the guest bootstrap, lobby.md). */
  __simulateHostReady(): void;
  /** Drive the host-disconnect path → JoinConfirm error (lobby.md). */
  __simulateHostDisconnect(): void;
  /** Emit a signaling error (e.g. `room-not-found`). */
  __simulateError(code: SignalingErrorCode): void;
}

// Standalone (not `SignalingClient & …`): an intersection collapses the
// `hostRoom` / `joinRoom` return types back to the base `HostSession` /
// `GuestSession`, hiding the `__simulate*` hooks. Declared directly here so a
// stub session keeps its widened type; assignable to `SignalingClient` because
// `StubHostSession`/`StubGuestSession` are covariant subtypes of the base
// return types.
export interface StubSignalingClient {
  // `turnstileToken` is accepted for `SignalingClient` compatibility but ignored
  // — the stub has no Worker to verify against (SECURITY gate is real-client only).
  hostRoom(payload: HostBootstrapPayload | null, turnstileToken?: string): StubHostSession;
  joinRoom(roomId: string, turnstileToken?: string): StubGuestSession;
}

// -----------------------------------------------------------------------------
// Stub client factory.
// -----------------------------------------------------------------------------

export type StubSignalingDeps = {
  // Injectable room-id RNG so tests can pin the fabricated id. Defaults to
  // `Math.random` (room ids are not sim state — see `generateRoomId`).
  readonly rng?: () => number;
  // Injectable payload for a joined guest (defaults to `STUB_GUEST_PAYLOAD`).
  readonly guestPayload?: HostBootstrapPayload;
};

export function createStubSignalingClient(deps: StubSignalingDeps = {}): StubSignalingClient {
  const rng = deps.rng ?? Math.random;
  const guestPayload = deps.guestPayload ?? STUB_GUEST_PAYLOAD;

  return {
    // The stub ignores the host-authoritative payload: the room id comes from
    // `rng` and the guest's confirm payload is fabricated separately. The real
    // client echoes this payload to the guest on `peer-joined`.
    hostRoom(): StubHostSession {
      const created = createEmitter<{ roomId: string; selfPeerId: PeerId }>();
      const peerJoined = createEmitter<{ guestPeerId: PeerId }>();
      const peerReady = createEmitter<{ peer: Peer; guestPeerId: PeerId }>();
      const peerLeft = createEmitter<{ reason: SignalingErrorCode }>();
      const error = createEmitter<{ code: SignalingErrorCode }>();

      const roomId = generateRoomId(rng);
      const selfPeerId: PeerId = `host-${roomId}`;
      const guestPeerId: PeerId = `guest-${roomId}`;
      let closed = false;

      // `created` lands on the next microtask so a synchronous subscriber set
      // up right after `hostRoom` returns still receives it.
      queueMicrotask(() => {
        if (!closed) created.emit({ roomId, selfPeerId });
      });

      const clearAll = (): void => {
        created.clear();
        peerJoined.clear();
        peerReady.clear();
        peerLeft.clear();
        error.clear();
      };

      return {
        onCreated: created.on,
        onPeerJoined: peerJoined.on,
        onPeerReady: peerReady.on,
        onPeerLeft: peerLeft.on,
        onError: error.on,
        close(): void {
          if (closed) return;
          closed = true;
          clearAll();
        },
        __simulateGuestJoin(): void {
          if (!closed) peerJoined.emit({ guestPeerId });
        },
        __simulateGuestReady(): void {
          if (!closed) peerReady.emit({ peer: createStubPeer(guestPeerId), guestPeerId });
        },
        __simulateGuestLeft(): void {
          if (!closed) peerLeft.emit({ reason: 'peer-disconnected' });
        },
        __simulateError(code: SignalingErrorCode): void {
          if (!closed) error.emit({ code });
        },
      };
    },

    joinRoom(roomId: string): StubGuestSession {
      const peerJoined = createEmitter<{
        payload: HostBootstrapPayload;
        hostPeerId: PeerId;
        selfPeerId: PeerId;
      }>();
      const peerReady = createEmitter<{ peer: Peer; hostPeerId: PeerId }>();
      const closedEv = createEmitter<{ reason: SignalingErrorCode }>();
      const error = createEmitter<{ code: SignalingErrorCode }>();

      const hostPeerId: PeerId = `host-${roomId}`;
      const selfPeerId: PeerId = `guest-${roomId}`;
      let closed = false;

      // The pinned behaviour: a joined guest gets `peer-joined` immediately so
      // `JoinConfirmScreen` renders right away (lobby.md). Deferred to the next
      // microtask for the same subscribe-then-receive reason as `created`.
      queueMicrotask(() => {
        if (!closed) peerJoined.emit({ payload: guestPayload, hostPeerId, selfPeerId });
      });

      const clearAll = (): void => {
        peerJoined.clear();
        peerReady.clear();
        closedEv.clear();
        error.clear();
      };

      return {
        onPeerJoined: peerJoined.on,
        onPeerReady: peerReady.on,
        onClosed: closedEv.on,
        onError: error.on,
        close(): void {
          if (closed) return;
          closed = true;
          clearAll();
        },
        __simulateHostReady(): void {
          if (!closed) peerReady.emit({ peer: createStubPeer(hostPeerId), hostPeerId });
        },
        __simulateHostDisconnect(): void {
          if (!closed) closedEv.emit({ reason: 'peer-disconnected' });
        },
        __simulateError(code: SignalingErrorCode): void {
          if (!closed) error.emit({ code });
        },
      };
    },
  };
}
