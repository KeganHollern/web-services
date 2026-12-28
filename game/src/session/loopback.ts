// In-process `Peer` pair for SP, AI, and headless tests (sessions.md). Each
// end mirrors the other: `a.send(bytes)` delivers to `b.onMessage(bytes)` on
// the **next microtask**, never synchronously.
//
// Why the microtask hop:
//   It keeps the local human / AI from observing their own command inside the
//   same call stack as `submit()`, which would couple input order to
//   JavaScript engine timing in ways that desync remote peers.
//
// Concretely: a `submit` from the UI must not see its Scheduler-side delivery
// inside the same JS task. The microtask boundary forces every loopback
// delivery to behave like a remote `WebRtcPeer` from the Session's point of
// view, so swapping in a real network changes no timing assumptions.
//
// Close semantics:
//   - `close()` is idempotent.
//   - The end that called `close()` notifies its own listeners with
//     `{ kind: 'local' }`; the other end is then notified once with
//     `{ kind: 'remote' }`. There is no `transport-error` path for loopback —
//     no transport to fail.
//   - Late `onClose` subscribers (registered after close) are still fired
//     once, asynchronously, with the stored reason. This keeps
//     "fires exactly once per peer" true regardless of subscription timing.
//   - After either end is closed, further `send` calls drop silently — the
//     other end will never observe them, so surfacing an error here would
//     just make happy-path teardown noisy.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.
// `queueMicrotask` is a Node 18+ and browser global.

import type { CloseReason, Peer, PeerId, Unsubscribe } from './peer';

type LoopbackEnd = {
  readonly id: PeerId;
  readonly messageListeners: Set<(bytes: Uint8Array) => void>;
  readonly closeListeners: Set<(reason: CloseReason) => void>;
  closed: boolean;
  closeReason: CloseReason | null;
  other: LoopbackEnd | null;
};

export function createLoopbackPair(idA: PeerId, idB: PeerId): [Peer, Peer] {
  const endA: LoopbackEnd = {
    id: idA,
    messageListeners: new Set(),
    closeListeners: new Set(),
    closed: false,
    closeReason: null,
    other: null,
  };
  const endB: LoopbackEnd = {
    id: idB,
    messageListeners: new Set(),
    closeListeners: new Set(),
    closed: false,
    closeReason: null,
    other: null,
  };
  endA.other = endB;
  endB.other = endA;

  return [makePeer(endA), makePeer(endB)];
}

function makePeer(end: LoopbackEnd): Peer {
  return {
    get id() {
      return end.id;
    },

    send(bytes: Uint8Array): void {
      // If either end is closed, the message can't be observed — drop.
      // Snapshot the closed flags inside the microtask so a close that
      // races the send still correctly suppresses delivery.
      if (end.closed) return;
      const other = end.other;
      if (other === null) return;
      queueMicrotask(() => {
        if (end.closed || other.closed) return;
        // Snapshot the listener set so a handler that subscribes / unsubs
        // mid-iteration does not perturb this delivery.
        const listeners = Array.from(other.messageListeners);
        for (const cb of listeners) {
          cb(bytes);
        }
      });
    },

    onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe {
      end.messageListeners.add(cb);
      return () => {
        end.messageListeners.delete(cb);
      };
    },

    close(): void {
      closeEnd(end, { kind: 'local' });
    },

    onClose(cb: (reason: CloseReason) => void): Unsubscribe {
      if (end.closed) {
        // Late subscriber: fire once on the next microtask with the stored
        // reason, so subscription order doesn't drop the event silently.
        const reason = end.closeReason!;
        queueMicrotask(() => {
          cb(reason);
        });
        return () => {};
      }
      end.closeListeners.add(cb);
      return () => {
        end.closeListeners.delete(cb);
      };
    },
  };
}

// `LocalHumanPeer` (sessions.md) — a `Peer` whose `send(bytes)` queues
// `onMessage(bytes)` on **the same instance** via the next microtask. The
// local human is the only role whose "wire" is a 0-hop loop back to itself:
// the Session needs `peer.send(packet)` (broadcast pass) to reach the
// Scheduler's `peer.onMessage` subscription so the local player's own
// commands enter the gate the same way as everyone else's per sessions.md
// ("There is no 'skip self' path").
//
// `createLoopbackPair` solves the symmetric two-end case (AI driver,
// recorded-fixture peers, future remote-mirror tests) but cannot model the
// self-loop without a separate bridging step on top. This helper is that
// missing piece — kept here so the microtask-hop semantics and the close
// rules stay co-located with the loopback codepath they share invariants
// with.
//
// Close semantics mirror `createLoopbackPair`:
//   - `close()` is idempotent.
//   - The reason is always `{ kind: 'local' }` — there is no "remote" end
//     to hang up. `transport-error` is reserved for backed transports
//     (WebRTC) and never fires here.
//   - Late `onClose` subscribers (registered after close) still fire once
//     on the next microtask with the stored reason.
//   - After close, `send` drops silently — no listener could observe it.
export function createSelfLoopPeer(id: PeerId): Peer {
  const messageListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(reason: CloseReason) => void>();
  let closed = false;
  let closeReason: CloseReason | null = null;

  return {
    get id() {
      return id;
    },

    send(bytes: Uint8Array): void {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        // Snapshot listeners so subscribe/unsubscribe inside a handler
        // does not perturb this delivery — same rule as the pair impl.
        const listeners = Array.from(messageListeners);
        for (const cb of listeners) {
          cb(bytes);
        }
      });
    },

    onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe {
      messageListeners.add(cb);
      return () => {
        messageListeners.delete(cb);
      };
    },

    close(): void {
      if (closed) return;
      closed = true;
      closeReason = { kind: 'local' };
      const listeners = Array.from(closeListeners);
      closeListeners.clear();
      for (const cb of listeners) {
        cb(closeReason);
      }
    },

    onClose(cb: (reason: CloseReason) => void): Unsubscribe {
      if (closed) {
        const reason = closeReason!;
        queueMicrotask(() => {
          cb(reason);
        });
        return () => {};
      }
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
  };
}

function closeEnd(end: LoopbackEnd, reason: CloseReason): void {
  if (end.closed) return;
  end.closed = true;
  end.closeReason = reason;
  // Snapshot listeners so a handler that calls close() (re-entrancy) or
  // unsubscribes mid-iteration cannot disturb this notification pass.
  const listeners = Array.from(end.closeListeners);
  end.closeListeners.clear();
  for (const cb of listeners) {
    cb(reason);
  }
  const other = end.other;
  if (other !== null && !other.closed) {
    closeEnd(other, { kind: 'remote' });
  }
}
