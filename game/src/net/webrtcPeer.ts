// `WebRtcPeer` — the `Peer` (sessions.md) implementation backed by an
// `RTCDataChannel` over a negotiated `RTCPeerConnection`. From the Session's point
// of view it is indistinguishable from a `LoopbackPeer` except for latency.
//
// The data channel MUST be ordered + reliable (the default RTCDataChannel
// config): lockstep needs in-order command delivery (sessions.md). The connect
// flow (peer.ts) creates the channel with `{ ordered: true }`; this class only
// consumes an already-negotiated, open channel.
//
// Construction contract: `createWebRtcPeer` is called by `connectAsHost` /
// `connectAsGuest` the instant the channel reaches `'open'`. The peer's `id` is
// the REMOTE peer's id (guestPeerId for a host, hostPeerId for a guest) — it
// names the transport's far end, matching the stub (`createStubPeer(guestPeerId)`
// / `createStubPeer(hostPeerId)` in signalingStub.ts) and how the Scheduler keys
// its per-peer buffer (sessions.md, signaling.md one-way peerId handoff).
//
// Close semantics mirror the loopback peer (loopback.ts) so the Session sees a
// uniform contract across transports:
//   - `close()` is idempotent and fires listeners with `{ kind: 'local' }`.
//   - A remote hang-up (channel `close` event, or the peer connection entering
//     `disconnected` / `closed`) fires `{ kind: 'remote' }` exactly once.
//   - A connection `failed` state (ICE failure) fires
//     `{ kind: 'transport-error' }` — this is the path loopback can never take.
//   - `onClose` fires EXACTLY ONCE per peer regardless of how many transport
//     signals arrive; a late subscriber (registered after close) still fires
//     once, on the next microtask, with the stored reason.
//   - After close, `send` drops silently — the channel can no longer deliver.
//
// This module touches the WebRTC DOM API (`RTCPeerConnection` /
// `RTCDataChannel`) directly, so it is browser-only and lives in `net/`
// (sessions.md). Tests drive it through structurally compatible fakes cast to the
// DOM types — no real WebRTC stack required.

import type { CloseReason, Peer, PeerId, Unsubscribe } from '@session/peer';

export type WebRtcPeerHandles = {
  /** The negotiated peer connection. Closed on teardown. */
  readonly connection: RTCPeerConnection;
  /** The ordered+reliable data channel, already `'open'` at construction. */
  readonly channel: RTCDataChannel;
  /** Optional lossy lane (unordered, `maxRetransmits: 0`) carrying the
   *  Session's redundant input copies (`Peer.sendUnreliable`). Both sides
   *  pre-create it with `negotiated: true` (peer.ts), so it may still be
   *  `'connecting'` here — sends silently drop until it opens, which is
   *  fine: every frame on this lane also travels the reliable channel.
   *  Its close is NOT a peer close (the reliable channel is the
   *  correctness path); it is torn down with the rest on close. */
  readonly unreliableChannel?: RTCDataChannel;
};

/**
 * Wrap an open `RTCDataChannel` (+ its `RTCPeerConnection`) as a `Peer`. The id
 * is the remote peer's id (see file header). The channel is expected to be
 * `'open'`; messages are framed as raw bytes both ways.
 */
export function createWebRtcPeer(id: PeerId, handles: WebRtcPeerHandles): Peer {
  const { connection, channel, unreliableChannel } = handles;

  const messageListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(reason: CloseReason) => void>();
  let closed = false;
  let closeReason: CloseReason | null = null;

  // Pre-gate inbound buffer. The data channel is live from the moment the
  // connect promise resolves, but the lockstep gate only subscribes after
  // the local bootstrap (RTT probe → galaxy resolve → asset preload →
  // Session construction). A remote whose bootstrap finished FIRST
  // broadcasts its warmup + early ticks into that window; dropping them
  // would leave the local gate waiting on the remote's tick 0 forever. So
  // every inbound frame is buffered until the gate subscribes with
  // `{ replayBuffered: true }`, which replays then clears + stops
  // buffering. Other listeners attached earlier (the RTT probe) receive
  // live frames as usual and do NOT consume the buffer. The cap covers
  // minutes of pre-gate traffic (reliable + redundant lanes ≈ 120
  // frames/s); a bootstrap slower than that has bigger problems, and
  // dropping the NEWEST frames keeps the oldest ticks — the ones the gate
  // must have — intact.
  const PRE_GATE_BUFFER_CAP = 8192;
  let preGateBuffer: Uint8Array[] | null = [];

  // Inbound game traffic arrives as binary frames. Pin `arraybuffer` so
  // `ev.data` is an `ArrayBuffer` (not a `Blob`), which we can synchronously
  // wrap as a `Uint8Array` — the byte shape the Session/Scheduler decode.
  channel.binaryType = 'arraybuffer';
  if (unreliableChannel !== undefined) unreliableChannel.binaryType = 'arraybuffer';

  // A tab that is closed goes away without a word, and the other player would sit
  // in front of a frozen game for several seconds. Hanging up tells them at once.
  // `fireClose` isn't for this: nobody is left here to hear about it.
  const hangUp = (): void => connection.close();
  globalThis.addEventListener?.('pagehide', hangUp);

  // The single funnel every teardown path routes through, so "fires exactly
  // once" holds no matter which transport signal trips first (local close,
  // channel close, connection-state change). The first caller wins; the rest
  // are no-ops.
  const fireClose = (reason: CloseReason): void => {
    if (closed) return;
    closed = true;
    globalThis.removeEventListener?.('pagehide', hangUp);
    closeReason = reason;
    preGateBuffer = null;
    const listeners = Array.from(closeListeners);
    closeListeners.clear();
    messageListeners.clear();
    // Best-effort transport teardown. Closing an already-closed channel /
    // connection is a no-op in the spec; guard anyway since fakes/tests and
    // real impls both tolerate it.
    try {
      channel.close();
    } catch {
      /* already closing */
    }
    try {
      unreliableChannel?.close();
    } catch {
      /* already closing */
    }
    try {
      connection.close();
    } catch {
      /* already closed */
    }
    for (const cb of listeners) cb(reason);
  };

  const handleInbound = (ev: MessageEvent): void => {
    if (closed) return;
    const data = ev.data;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      // Defensive: some stacks deliver a typed-array view even with
      // binaryType='arraybuffer'. Copy the exact view window.
      const view = data as ArrayBufferView;
      bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    } else {
      // A non-binary frame (e.g. a stray string) is not a command packet;
      // ignore it rather than feed garbage into the decoder.
      return;
    }
    // Buffer until the gate subscribes (see `preGateBuffer`), delivering to
    // any already-attached listeners (RTT probe) as usual.
    if (preGateBuffer !== null && preGateBuffer.length < PRE_GATE_BUFFER_CAP) {
      preGateBuffer.push(bytes);
    }
    // Snapshot listeners so a handler that subscribes / unsubscribes mid-emit
    // does not perturb this delivery (same rule as loopback.ts).
    for (const cb of Array.from(messageListeners)) cb(bytes);
  };

  channel.onmessage = handleInbound;
  // Redundant copies arrive on the lossy lane and funnel into the SAME
  // listener set — the Scheduler dedupes by (peerId, tick), so a frame's
  // arrival lane is invisible above this seam. Note: the lossy lane's
  // `onclose` is deliberately NOT wired to fireClose — losing the redundancy
  // path degrades recovery latency, not correctness.
  if (unreliableChannel !== undefined) unreliableChannel.onmessage = handleInbound;

  // The peer hung up: the channel closed from the far end.
  channel.onclose = (): void => {
    fireClose({ kind: 'remote' });
  };

  // ICE / connection lifecycle. `failed` is an unrecoverable transport error
  // (NAT traversal lost, both candidate sets exhausted); `disconnected` /
  // `closed` are a remote hang-up. There is no mid-session reconnect
  // (sessions.md), so any of these ends the peer.
  connection.onconnectionstatechange = (): void => {
    switch (connection.connectionState) {
      case 'failed':
        fireClose({ kind: 'transport-error', detail: 'connection failed (ICE)' });
        break;
      case 'disconnected':
      case 'closed':
        fireClose({ kind: 'remote' });
        break;
      default:
        break;
    }
  };

  return {
    get id(): PeerId {
      return id;
    },

    send(bytes: Uint8Array): void {
      // Drop once torn down or before the channel is usable — the far end can
      // no longer observe it, so surfacing an error would just make happy-path
      // teardown noisy (same posture as loopback.ts).
      if (closed) return;
      if (channel.readyState !== 'open') return;
      try {
        channel.send(toArrayBuffer(bytes));
      } catch {
        // A send race against teardown (channel closing between the readyState
        // check and the call) is benign — the packet is simply lost, which the
        // lockstep gate already tolerates as "packet not yet arrived".
      }
    },

    sendUnreliable(bytes: Uint8Array): void {
      // Best-effort by contract (peer.ts `Peer.sendUnreliable`): drop when
      // torn down, when no lossy lane was negotiated, or while the lane is
      // still connecting — the same frame always travels the reliable
      // channel, so a drop here costs nothing but the redundancy.
      if (closed) return;
      if (unreliableChannel === undefined) return;
      if (unreliableChannel.readyState !== 'open') return;
      try {
        unreliableChannel.send(toArrayBuffer(bytes));
      } catch {
        // Send race against teardown — the lossy lane is allowed to lose
        // frames by definition.
      }
    },

    onMessage(
      cb: (bytes: Uint8Array) => void,
      opts?: { readonly replayBuffered?: boolean },
    ): Unsubscribe {
      messageListeners.add(cb);
      if (opts?.replayBuffered === true && preGateBuffer !== null) {
        // The gate is attaching: hand it everything that arrived before it
        // existed (in arrival order), then stop buffering — from here on
        // every frame is delivered live. Replay AFTER registration so an
        // unsubscribe inside the callback behaves like any live delivery.
        const buffered = preGateBuffer;
        preGateBuffer = null;
        for (const frame of buffered) {
          if (closed) break;
          cb(frame);
        }
      }
      return () => {
        messageListeners.delete(cb);
      };
    },

    close(): void {
      fireClose({ kind: 'local' });
    },

    onClose(cb: (reason: CloseReason) => void): Unsubscribe {
      if (closed) {
        // Late subscriber: fire once on the next microtask with the stored
        // reason so subscription order never drops the event (loopback.ts rule).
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

// `RTCDataChannel.send` wants an `ArrayBuffer` (or a view backed by one). A
// `Uint8Array` is generically `Uint8Array<ArrayBufferLike>`, which the overload
// rejects (it could in principle wrap a `SharedArrayBuffer`). Hand it a plain
// `ArrayBuffer`: pass the backing buffer directly in the common full-view case
// (the Session encodes each packet into a fresh, zero-offset `Uint8Array`),
// otherwise copy out the exact window.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = bytes.buffer;
  if (buf instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buf.byteLength) {
    return buf;
  }
  return bytes.slice().buffer as ArrayBuffer;
}
