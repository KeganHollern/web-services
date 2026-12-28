// The four-method opaque transport that the Session/Scheduler talks to
// (sessions.md). Every transport — in-process loopback, AI driver, WebRTC
// data channel — satisfies this shape, so the Session is
// implementation-agnostic.
//
// `send` takes `Uint8Array`, not objects, deliberately: it forces every peer
// — including loopback — through whatever encoding the wire uses, so
// non-serializable command payloads fail right away rather than in an online
// game. See encoding.ts for the v1 JSON codec.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

export type PeerId = string;

export type Unsubscribe = () => void;

// Fires exactly once per peer; `local` when we called `close()` ourselves,
// `remote` when the peer hung up, `transport-error` for ICE / driver /
// channel failures. Distinguishing these lets the Session choose between
// "user quit" and "show a reconnect-impossible message".
export type CloseReason =
  | { readonly kind: 'local' }
  | { readonly kind: 'remote' }
  | { readonly kind: 'transport-error'; readonly detail: string };

export interface Peer {
  readonly id: PeerId;

  /** Send one tick's command packet (encoded bytes) to this peer. */
  send(bytes: Uint8Array): void;

  /** OPTIONAL lossy lane: send bytes best-effort — unordered, zero
   *  retransmits, silently droppable. The Session uses it for REDUNDANT
   *  copies of recent packets so a single lost reliable frame fills from a
   *  duplicate ~one tick later instead of stalling the gate a full SCTP
   *  retransmit (head-of-line) round trip. Every frame sent here MUST also
   *  travel via `send` — the reliable channel remains the correctness
   *  path; this lane only shortens recovery. Transports with no lossy lane
   *  (loopback, AI) omit it and the Session skips them. */
  sendUnreliable?(bytes: Uint8Array): void;

  /** Subscribe to inbound bytes from this peer. Returns an unsubscribe.
   *
   *  `opts.replayBuffered` (transport-backed peers only): synchronously
   *  replay every frame that arrived BEFORE this subscription, then stop
   *  buffering. The lockstep gate (Scheduler) passes it — a remote whose
   *  Session started earlier broadcasts its warmup/early packets into the
   *  window between channel-open and local bootstrap (RTT probe, galaxy
   *  resolve, asset preload), and without replay those packets are dropped
   *  and the gate waits on the remote's tick 0 forever. Other subscribers
   *  (the RTT probe) omit it and do NOT consume the buffer. In-process
   *  peers (loopback, AI) have no pre-bootstrap traffic and ignore it. */
  onMessage(
    cb: (bytes: Uint8Array) => void,
    opts?: { readonly replayBuffered?: boolean },
  ): Unsubscribe;

  /** Tear down the transport. Idempotent. */
  close(): void;

  /** Subscribe to the close event. Fires exactly once per peer. */
  onClose(cb: (reason: CloseReason) => void): Unsubscribe;
}
