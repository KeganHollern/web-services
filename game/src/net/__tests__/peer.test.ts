// @vitest-environment node
//
// WebRTC peer connection lifecycle + bidirectional DataChannel. `src/net` is a
// 70%-floor module (docs/deployment.md). Two layers of coverage:
//
//   1. `createWebRtcPeer` (webrtcPeer.ts) as a unit — the sessions.md `Peer`
//      contract over a fake channel/connection: send gating, inbound decode,
//      `close()` teardown, and the close-reason matrix (local / remote /
//      transport-error) firing EXACTLY once.
//   2. `connectAsHost` + `connectAsGuest` (peer.ts) end-to-end against a MOCKED
//      relay + a fake WebRTC stack — the full create → peer-joined →
//      offer/answer/ICE → channel-open handshake, TURN ICE servers wired from
//      the relay's reply, the host-authoritative bootstrap payload surfaced to
//      the guest, bytes flowing both ways, and a remote disconnect propagating
//      to `onClose`.
//
// No real WebRTC / WebSocket: the transports are injected (peer.ts's
// `openSocket` / `createConnection` options), so the whole flow runs in plain
// Node. Fakes are cast to the DOM types at the injection boundary only.

import { describe, expect, test, vi } from 'vitest';

import type { CloseReason } from '@session/peer';

import { connectAsGuest, connectAsHost, SignalingError, type SignalingSocket } from '../peer';
import { createWebRtcPeer } from '../webrtcPeer';
import { PROTOCOL_VERSION } from '../wireProtocol';

// Drain a generous number of microtask turns so the deeply-chained
// queueMicrotask hops in the fakes + connect flow all settle.
const flush = async (turns = 30): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const bytes = (...xs: number[]): Uint8Array => new Uint8Array(xs);

// =============================================================================
// Unit: createWebRtcPeer over a fake channel + connection
// =============================================================================

interface FakeChannelUnit {
  readyState: string;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  sent: ArrayBuffer[];
  closeCalls: number;
  send(data: ArrayBuffer): void;
  close(): void;
}

interface FakeConnUnit {
  connectionState: string;
  onicecandidate: unknown;
  ondatachannel: unknown;
  onconnectionstatechange: (() => void) | null;
  closeCalls: number;
  close(): void;
}

function makeUnitFakes(readyState = 'open'): {
  channel: FakeChannelUnit;
  connection: FakeConnUnit;
} {
  const channel: FakeChannelUnit = {
    readyState,
    binaryType: 'blob',
    onopen: null,
    onclose: null,
    onmessage: null,
    onerror: null,
    sent: [],
    closeCalls: 0,
    send(data) {
      this.sent.push(data);
    },
    close() {
      this.closeCalls++;
      this.readyState = 'closed';
    },
  };
  const connection: FakeConnUnit = {
    connectionState: 'connected',
    onicecandidate: null,
    ondatachannel: null,
    onconnectionstatechange: null,
    closeCalls: 0,
    close() {
      this.closeCalls++;
      this.connectionState = 'closed';
    },
  };
  return { channel, connection };
}

const wrap = (channel: FakeChannelUnit, connection: FakeConnUnit, unreliable?: FakeChannelUnit) =>
  createWebRtcPeer('remote-peer', {
    connection: connection as unknown as RTCPeerConnection,
    channel: channel as unknown as RTCDataChannel,
    unreliableChannel: unreliable as unknown as RTCDataChannel | undefined,
  });

describe('createWebRtcPeer — Peer contract (sessions.md)', () => {
  test('id is the remote peer id; binaryType is pinned to arraybuffer', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    expect(peer.id).toBe('remote-peer');
    expect(channel.binaryType).toBe('arraybuffer');
  });

  test('send writes bytes to the channel when open', () => {
    const { channel, connection } = makeUnitFakes('open');
    const peer = wrap(channel, connection);
    peer.send(bytes(1, 2, 3, 4));
    expect(channel.sent).toHaveLength(1);
    expect(new Uint8Array(channel.sent[0])).toEqual(bytes(1, 2, 3, 4));
  });

  test('send drops silently when the channel is not open', () => {
    const { channel, connection } = makeUnitFakes('connecting');
    const peer = wrap(channel, connection);
    peer.send(bytes(9));
    expect(channel.sent).toHaveLength(0);
  });

  test('onMessage decodes inbound ArrayBuffer frames to Uint8Array', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b));
    channel.onmessage?.({ data: bytes(5, 6, 7).buffer });
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual(bytes(5, 6, 7));
  });

  test('onMessage unsubscribe stops further delivery', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    const unsub = peer.onMessage(cb);
    channel.onmessage?.({ data: bytes(1).buffer });
    unsub();
    channel.onmessage?.({ data: bytes(2).buffer });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('close() tears down channel + connection and fires onClose { local }', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const reasons: CloseReason[] = [];
    peer.onClose((r) => reasons.push(r));
    peer.close();
    expect(channel.closeCalls).toBeGreaterThan(0);
    expect(connection.closeCalls).toBeGreaterThan(0);
    expect(reasons).toEqual([{ kind: 'local' }]);
  });

  test('close() is idempotent — onClose fires exactly once', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onClose(cb);
    peer.close();
    peer.close();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('onClose fires { remote } when the channel closes from the far end', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onClose(cb);
    channel.onclose?.();
    expect(cb).toHaveBeenCalledWith({ kind: 'remote' });
  });

  test('onClose fires { remote } when the connection enters disconnected/closed', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onClose(cb);
    connection.connectionState = 'disconnected';
    connection.onconnectionstatechange?.();
    expect(cb).toHaveBeenCalledWith({ kind: 'remote' });
  });

  test('onClose fires { transport-error } on a failed connection (ICE failure)', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onClose(cb);
    connection.connectionState = 'failed';
    connection.onconnectionstatechange?.();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0]).toEqual({ kind: 'transport-error', detail: expect.any(String) });
  });

  test('only the FIRST close signal wins (remote then failed → one { remote })', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onClose(cb);
    channel.onclose?.();
    connection.connectionState = 'failed';
    connection.onconnectionstatechange?.();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ kind: 'remote' });
  });

  test('a late onClose subscriber still fires once, on the next microtask', async () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    peer.close();
    const late = vi.fn();
    peer.onClose(late);
    expect(late).not.toHaveBeenCalled();
    await flush();
    expect(late).toHaveBeenCalledWith({ kind: 'local' });
  });

  test('send drops silently after close', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    peer.close();
    channel.sent.length = 0;
    peer.send(bytes(1, 2));
    expect(channel.sent).toHaveLength(0);
  });

  test('onMessage decodes a typed-array VIEW frame (offset window preserved)', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b));
    const view = new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4); // offset 1, [2,3,4]
    channel.onmessage?.({ data: view });
    expect(got).toEqual([bytes(2, 3, 4)]);
  });

  test('onMessage ignores a non-binary (string) frame', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onMessage(cb);
    channel.onmessage?.({ data: 'not a command packet' });
    expect(cb).not.toHaveBeenCalled();
  });

  test('inbound frames are dropped after close', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    const cb = vi.fn();
    peer.onMessage(cb);
    peer.close();
    channel.onmessage?.({ data: bytes(1).buffer });
    expect(cb).not.toHaveBeenCalled();
  });

  test('send copies the exact window for a non-zero-offset view', () => {
    const { channel, connection } = makeUnitFakes('open');
    const peer = wrap(channel, connection);
    const view = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4); // offset 1, [1,2,3]
    peer.send(view);
    expect(new Uint8Array(channel.sent[0])).toEqual(bytes(1, 2, 3));
  });

  test('a throwing channel.send is swallowed (teardown race tolerated)', () => {
    const { channel, connection } = makeUnitFakes('open');
    channel.send = () => {
      throw new Error('channel closing');
    };
    const peer = wrap(channel, connection);
    expect(() => peer.send(bytes(1, 2))).not.toThrow();
  });
});

describe('createWebRtcPeer — a closed tab', () => {
  test('hangs up, so that the other player hears about it at once', () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    try {
      const open = makeUnitFakes();
      wrap(open.channel, open.connection);
      page.dispatchEvent(new Event('pagehide'));
      expect(open.connection.closeCalls).toBe(1);

      // Nothing is left behind by a game that is over.
      const ended = makeUnitFakes();
      wrap(ended.channel, ended.connection).close();
      page.dispatchEvent(new Event('pagehide'));
      expect(ended.connection.closeCalls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createWebRtcPeer — lossy redundancy lane (Peer.sendUnreliable)', () => {
  function makeWithUnreliable(unreliableState = 'open') {
    const { channel, connection } = makeUnitFakes('open');
    const { channel: unreliable } = makeUnitFakes(unreliableState);
    const peer = wrap(channel, connection, unreliable);
    return { channel, connection, unreliable, peer };
  }

  test('sendUnreliable writes to the lossy channel, not the reliable one', () => {
    const { channel, unreliable, peer } = makeWithUnreliable();
    peer.sendUnreliable!(bytes(7, 8));
    expect(unreliable.sent).toHaveLength(1);
    expect(new Uint8Array(unreliable.sent[0])).toEqual(bytes(7, 8));
    expect(channel.sent).toHaveLength(0);
  });

  test('sendUnreliable drops silently while the lane is still connecting', () => {
    const { unreliable, peer } = makeWithUnreliable('connecting');
    expect(() => peer.sendUnreliable!(bytes(1))).not.toThrow();
    expect(unreliable.sent).toHaveLength(0);
  });

  test('sendUnreliable drops silently when no lane was negotiated', () => {
    const { channel, connection } = makeUnitFakes('open');
    const peer = wrap(channel, connection);
    expect(() => peer.sendUnreliable!(bytes(1))).not.toThrow();
  });

  test('inbound frames on the lossy lane reach onMessage like reliable ones', () => {
    const { unreliable, peer } = makeWithUnreliable();
    expect(unreliable.binaryType).toBe('arraybuffer');
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b));
    unreliable.onmessage?.({ data: bytes(3, 1, 4).buffer });
    expect(got).toEqual([bytes(3, 1, 4)]);
  });

  test('close() tears down the lossy lane too', () => {
    const { unreliable, peer } = makeWithUnreliable();
    peer.close();
    expect(unreliable.closeCalls).toBeGreaterThan(0);
  });

  test('the lossy lane closing does NOT close the peer (reliable path intact)', () => {
    const { unreliable, peer } = makeWithUnreliable();
    const cb = vi.fn();
    peer.onClose(cb);
    unreliable.onclose?.(); // nothing is wired to it — redundancy only
    expect(cb).not.toHaveBeenCalled();
  });

  test('sendUnreliable drops after close', () => {
    const { unreliable, peer } = makeWithUnreliable();
    peer.close();
    unreliable.sent.length = 0;
    unreliable.readyState = 'open'; // even if somehow reopened
    peer.sendUnreliable!(bytes(9));
    expect(unreliable.sent).toHaveLength(0);
  });
});

describe('createWebRtcPeer — pre-gate replay buffer', () => {
  // The channel is live from connect-resolve, but the lockstep gate only
  // subscribes after the local bootstrap (probe, galaxy resolve, preload).
  // Frames from a faster-bootstrapping remote land in that window and MUST
  // be replayed to the gate, or it waits on the remote's tick 0 forever.

  test('frames arriving before any subscriber replay to the gate (replayBuffered)', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    channel.onmessage?.({ data: bytes(1).buffer });
    channel.onmessage?.({ data: bytes(2).buffer });
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b), { replayBuffered: true });
    expect(got).toEqual([bytes(1), bytes(2)]); // arrival order
    // Live frames keep flowing after the replay, no duplicates.
    channel.onmessage?.({ data: bytes(3).buffer });
    expect(got).toEqual([bytes(1), bytes(2), bytes(3)]);
  });

  test('a plain subscriber (RTT probe) does NOT consume the buffer', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    // Probe attaches first, frames arrive (delivered live to the probe AND
    // buffered for the future gate), then the gate attaches.
    const probeGot: Uint8Array[] = [];
    peer.onMessage((b) => probeGot.push(b)); // no flag
    channel.onmessage?.({ data: bytes(7).buffer });
    expect(probeGot).toEqual([bytes(7)]);
    const gateGot: Uint8Array[] = [];
    peer.onMessage((b) => gateGot.push(b), { replayBuffered: true });
    expect(gateGot).toEqual([bytes(7)]);
  });

  test('buffering stops once the gate attached — a second replay subscriber gets nothing', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    channel.onmessage?.({ data: bytes(1).buffer });
    peer.onMessage(() => {}, { replayBuffered: true });
    channel.onmessage?.({ data: bytes(2).buffer }); // post-gate: live only
    const late: Uint8Array[] = [];
    peer.onMessage((b) => late.push(b), { replayBuffered: true });
    expect(late).toEqual([]);
  });

  test('the lossy lane buffers too (redundant copies arrive pre-gate)', () => {
    const { channel, connection } = makeUnitFakes('open');
    const { channel: unreliable } = makeUnitFakes('open');
    const peer = wrap(channel, connection, unreliable);
    unreliable.onmessage?.({ data: bytes(9).buffer });
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b), { replayBuffered: true });
    expect(got).toEqual([bytes(9)]);
  });

  test('close drops the buffer — no replay after teardown', () => {
    const { channel, connection } = makeUnitFakes();
    const peer = wrap(channel, connection);
    channel.onmessage?.({ data: bytes(1).buffer });
    peer.close();
    const got: Uint8Array[] = [];
    peer.onMessage((b) => got.push(b), { replayBuffered: true });
    expect(got).toEqual([]);
  });
});

// =============================================================================
// Fake WebRTC stack — two linked peer connections that complete a handshake.
// =============================================================================

class FakeChannel {
  readyState = 'connecting';
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  peer: FakeChannel | null = null;
  sent: ArrayBuffer[] = [];
  closeCalls = 0;

  send(data: ArrayBuffer | ArrayBufferView): void {
    const buf = data instanceof ArrayBuffer ? data : (data.buffer as ArrayBuffer);
    this.sent.push(buf);
    const peer = this.peer;
    queueMicrotask(() => {
      if (peer && peer.readyState === 'open') peer.onmessage?.({ data: buf });
    });
  }
  open(): void {
    this.readyState = 'open';
    queueMicrotask(() => this.onopen?.());
  }
  close(): void {
    this.closeCalls++;
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    queueMicrotask(() => this.onclose?.());
    const peer = this.peer;
    if (peer && peer.readyState !== 'closed') queueMicrotask(() => peer.remoteClose());
  }
  // The far end hung up: close locally + fire onclose, WITHOUT re-propagating.
  remoteClose(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    queueMicrotask(() => this.onclose?.());
  }
}

class FakeLink {
  a: FakeConnection | null = null;
  b: FakeConnection | null = null;
  aChannel: FakeChannel | null = null;
  bChannel: FakeChannel | null = null;
  // The negotiated lossy lane each side pre-creates (negotiated: true).
  aUnreliable: FakeChannel | null = null;
  bUnreliable: FakeChannel | null = null;
  opened = false;

  tryOpen(): void {
    if (this.opened) return;
    if (
      this.a?.connectionState === 'connected' &&
      this.b?.connectionState === 'connected' &&
      this.aChannel &&
      this.bChannel
    ) {
      this.opened = true;
      this.aChannel.peer = this.bChannel;
      this.bChannel.peer = this.aChannel;
      this.aChannel.open();
      this.bChannel.open();
      // Negotiated channels open with the transport — no ondatachannel event.
      if (this.aUnreliable && this.bUnreliable) {
        this.aUnreliable.peer = this.bUnreliable;
        this.bUnreliable.peer = this.aUnreliable;
        this.aUnreliable.open();
        this.bUnreliable.open();
      }
    }
  }
}

class FakeConnection {
  connectionState = 'new';
  onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
  ondatachannel: ((ev: { channel: FakeChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel: FakeChannel | null = null;
  iceAdded: unknown[] = [];
  // Init dicts of negotiated (lossy-lane) channels, for assertions.
  dataChannelInits: RTCDataChannelInit[] = [];
  closeCalls = 0;
  readonly config: RTCConfiguration;
  // 'a' is the host. It makes the reliable channel, and before the lossy one.
  private role: 'a' | 'b' = 'b';
  private readonly link: FakeLink;
  private localSet = false;
  private remoteSet = false;

  private readonly blocked: boolean;

  constructor(config: RTCConfiguration, link: FakeLink, blocked = false) {
    this.config = config;
    this.link = link;
    this.blocked = blocked;
  }

  /** No way to the other side was found. */
  fail(): void {
    this.connectionState = 'failed';
    this.onconnectionstatechange?.();
  }

  // Mirrors the real signature far enough to route the two channel kinds:
  // the in-band reliable channel (host-only, lands in `link.aChannel`) and
  // the `negotiated: true` lossy lane each side pre-creates for itself.
  createDataChannel(_label?: string, init?: RTCDataChannelInit): FakeChannel {
    const ch = new FakeChannel();
    if (init?.negotiated === true) {
      this.dataChannelInits.push(init);
      if (this.role === 'a') this.link.aUnreliable = ch;
      else {
        this.link.b = this;
        this.link.bUnreliable = ch;
      }
      return ch;
    }
    this.role = 'a';
    this.link.a = this;
    this.channel = ch;
    this.link.aChannel = ch;
    return ch;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'fake-offer' };
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'fake-answer' };
  }
  async setLocalDescription(): Promise<void> {
    this.localSet = true;
    this.emitLocalIce();
    this.maybeConnect();
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteSet = true;
    if (this.role === 'b' && desc.type === 'offer') {
      // The answerer receives the data channel the offerer created.
      const ch = new FakeChannel();
      this.channel = ch;
      this.link.bChannel = ch;
      queueMicrotask(() => this.ondatachannel?.({ channel: ch }));
    }
    this.maybeConnect();
  }
  async addIceCandidate(c: RTCIceCandidateInit): Promise<void> {
    this.iceAdded.push(c);
  }
  close(): void {
    this.closeCalls++;
    this.connectionState = 'closed';
    this.channel?.close();
  }

  private emitLocalIce(): void {
    queueMicrotask(() => {
      this.onicecandidate?.({
        candidate: { toJSON: () => ({ candidate: `cand-${this.role}`, sdpMid: '0' }) },
      });
      this.onicecandidate?.({ candidate: null }); // end-of-candidates
    });
  }
  private maybeConnect(): void {
    if (this.blocked) return;
    if (this.localSet && this.remoteSet && this.connectionState !== 'connected') {
      queueMicrotask(() => {
        this.connectionState = 'connected';
        this.onconnectionstatechange?.();
        this.link.tryOpen();
      });
    }
  }
}

function makeRtcFactory(opts: { readonly blocked?: boolean } = {}) {
  let link = new FakeLink();
  const connections: FakeConnection[] = [];
  const create = (config: RTCConfiguration): RTCPeerConnection => {
    const conn = new FakeConnection(config, link, opts.blocked === true);
    connections.push(conn);
    return conn as unknown as RTCPeerConnection;
  };
  return {
    create,
    connections,
    get link(): FakeLink {
      return link;
    },
    /** The next two connections are a new pair. */
    reset(): void {
      link = new FakeLink();
    },
  };
}

// =============================================================================
// Mocked relay — routes two fake sockets per signaling.md.
// =============================================================================

interface RelayOpts {
  errorOnJoin?: string;
  hostErrorAfterCreate?: string;
}

interface Handlers {
  open?: () => void;
  message?: (data: string) => void;
  close?: () => void;
  error?: (err?: unknown) => void;
}

class FakeSocket implements SignalingSocket {
  private readonly h: Handlers = {};
  sent: string[] = [];
  closed = false;
  private readonly onSend: (data: string) => void;
  constructor(onSend: (data: string) => void) {
    this.onSend = onSend;
  }
  send(data: string): void {
    this.sent.push(data);
    this.onSend(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.h.close?.());
  }
  onOpen(cb: () => void): void {
    this.h.open = cb;
  }
  onMessage(cb: (data: string) => void): void {
    this.h.message = cb;
  }
  onClose(cb: () => void): void {
    this.h.close = cb;
  }
  onError(cb: (err?: unknown) => void): void {
    this.h.error = cb;
  }
  fireOpen(): void {
    this.h.open?.();
  }
  fireError(): void {
    this.h.error?.();
  }
  deliver(obj: Record<string, unknown>): void {
    const raw = JSON.stringify({ v: PROTOCOL_VERSION, id: `env-${Math.random()}`, ...obj });
    queueMicrotask(() => {
      if (!this.closed) this.h.message?.(raw);
    });
  }
}

class FakeRelay {
  hostSocket: FakeSocket | null = null;
  guestSocket: FakeSocket | null = null;
  readonly roomId = 'ROOM01';
  readonly hostPeerId = 'host-ROOM01-aaaa';
  readonly guestPeerId = 'guest-ROOM01-bbbb';
  signalCount = 0;
  readonly iceServers: RTCIceServer[];
  private readonly opts: RelayOpts;

  constructor(iceServers: RTCIceServer[], opts: RelayOpts = {}) {
    this.iceServers = iceServers;
    this.opts = opts;
  }

  open = (): SignalingSocket => {
    const socket = new FakeSocket((data) => this.route(socket, data));
    queueMicrotask(() => {
      if (!socket.closed) socket.fireOpen();
    });
    return socket;
  };

  private route(from: FakeSocket, raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    switch (msg.t) {
      case 'create':
        this.hostSocket = from;
        from.deliver({
          t: 'created',
          roomId: this.roomId,
          peerId: this.hostPeerId,
          iceServers: this.iceServers,
        });
        // Drives the rejection branch of connectAsHost.
        if (this.opts.hostErrorAfterCreate) {
          from.deliver({ t: 'error', code: this.opts.hostErrorAfterCreate });
        }
        return;
      case 'join':
        this.guestSocket = from;
        if (this.opts.errorOnJoin) {
          from.deliver({ t: 'error', code: this.opts.errorOnJoin, msgId: msg.id });
          return;
        }
        from.deliver({
          t: 'peer-joined',
          peerId: this.hostPeerId,
          selfPeerId: this.guestPeerId, // the guest's OWN id (protocol.ts)
          era: 'armistice',
          hostFactionId: 'charter',
          guestFactionId: 'marshalate',
          iceServers: this.iceServers,
        });
        this.hostSocket?.deliver({ t: 'peer-joined', peerId: this.guestPeerId });
        return;
      case 'signal': {
        this.signalCount++;
        const toHost = msg.to === this.hostPeerId;
        const target = toHost ? this.hostSocket : this.guestSocket;
        const fromId = from === this.hostSocket ? this.hostPeerId : this.guestPeerId;
        target?.deliver({ t: 'signal', from: fromId, payload: msg.payload, msgId: msg.msgId });
        return;
      }
      default:
        return;
    }
  }
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: 'turn:turn.cloudflare.com:3478', username: 'session-user', credential: 'session-secret' },
];

// =============================================================================
// Integration: connectAsHost + connectAsGuest end-to-end
// =============================================================================

describe('connectAsHost + connectAsGuest — end-to-end (signaling.md)', () => {
  test('both sides negotiate to an open data channel and resolve a Peer', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const onRoomCreated = vi.fn();
    const onGuestJoined = vi.fn();
    const onBootstrap = vi.fn();

    const hostP = connectAsHost({
      era: 'armistice',
      hostFactionId: 'charter',
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
      onRoomCreated,
      onGuestJoined,
    });
    const guestP = connectAsGuest(relay.roomId, {
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
      onBootstrap,
    });

    const [hostPeer, guestPeer] = await Promise.all([hostP, guestP]);

    // The peer's id names the REMOTE end (sessions.md).
    expect(hostPeer.id).toBe(relay.guestPeerId);
    expect(guestPeer.id).toBe(relay.hostPeerId);

    // Host saw the allocated room id (signaling.md `created`) + the guest.
    expect(onRoomCreated).toHaveBeenCalledWith({
      roomId: relay.roomId,
      selfPeerId: relay.hostPeerId,
    });
    expect(onGuestJoined).toHaveBeenCalledWith({ guestPeerId: relay.guestPeerId });

    // Guest got the host-authoritative bootstrap payload BEFORE the peer,
    // including its OWN relay-assigned id (needed so both clients agree on the
    // {hostPeerId, guestPeerId} pair the Scheduler sorts by).
    expect(onBootstrap).toHaveBeenCalledWith({
      payload: { era: 'armistice', hostFactionId: 'charter', guestFactionId: 'marshalate' },
      hostPeerId: relay.hostPeerId,
      selfPeerId: relay.guestPeerId,
    });
  });

  test('configures RTCPeerConnection iceServers from the relay TURN reply (signaling.md)', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);

    expect(rtc.connections).toHaveLength(2);
    for (const conn of rtc.connections) {
      expect(conn.config.iceServers).toEqual(ICE_SERVERS);
    }
  });

  test('the data channel carries bytes in both directions', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const [hostPeer, guestPeer] = await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);

    const atGuest: Uint8Array[] = [];
    const atHost: Uint8Array[] = [];
    guestPeer.onMessage((b) => atGuest.push(b));
    hostPeer.onMessage((b) => atHost.push(b));

    hostPeer.send(bytes(10, 20, 30));
    guestPeer.send(bytes(40, 50));
    await flush();

    expect(atGuest).toEqual([bytes(10, 20, 30)]);
    expect(atHost).toEqual([bytes(40, 50)]);
  });

  test('both sides pre-create the negotiated lossy lane and it carries bytes', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const [hostPeer, guestPeer] = await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);

    // Each connection created exactly one negotiated channel with the lossy
    // config: unordered, zero retransmits, same pinned id on both sides.
    expect(rtc.connections).toHaveLength(2);
    for (const conn of rtc.connections) {
      expect(conn.dataChannelInits).toHaveLength(1);
      expect(conn.dataChannelInits[0]).toMatchObject({
        negotiated: true,
        ordered: false,
        maxRetransmits: 0,
      });
    }
    expect(rtc.connections[0].dataChannelInits[0].id).toBe(
      rtc.connections[1].dataChannelInits[0].id,
    );

    // Redundant frames sent on the lossy lane arrive at the far end's
    // onMessage — same listener funnel as the reliable channel.
    const atGuest: Uint8Array[] = [];
    guestPeer.onMessage((b) => atGuest.push(b));
    hostPeer.sendUnreliable!(bytes(99, 98));
    await flush();
    expect(atGuest).toEqual([bytes(99, 98)]);

    hostPeer.close();
    guestPeer.close();
  });

  test('exercises ICE trickle: candidates are relayed and added on both ends', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);
    await flush();

    // Each side received the other's trickled ICE candidate.
    for (const conn of rtc.connections) {
      expect(conn.iceAdded.length).toBeGreaterThanOrEqual(1);
    }
  });

  test("a remote disconnect after connect fires the survivor peer's onClose { remote }", async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const [hostPeer, guestPeer] = await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);

    const hostClosed: CloseReason[] = [];
    hostPeer.onClose((r) => hostClosed.push(r));

    guestPeer.close(); // guest hangs up — closes its channel + connection
    await flush();

    expect(hostClosed).toEqual([{ kind: 'remote' }]);
  });

  test('closing the signaling socket before connect rejects with signaling-failed', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const guestP = connectAsGuest('ROOM01', {
      signalingUrl: 'wss://signaling.test/',
      openSocket: () => {
        const s = relay.open() as unknown as FakeSocket;
        // Drop the socket before any handshake message arrives.
        queueMicrotask(() => s.close());
        return s;
      },
      createConnection: rtc.create,
    });
    await expect(guestP).rejects.toMatchObject({ code: 'signaling-failed' });
  });

  test('aborting the signal before connect rejects with signaling-failed (lobby cancel)', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const abort = new AbortController();
    const guestP = connectAsGuest(relay.roomId, {
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
      signal: abort.signal,
    });
    abort.abort();
    await expect(guestP).rejects.toMatchObject({ code: 'signaling-failed' });
  });

  test('an already-aborted signal rejects immediately', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const hostP = connectAsHost({
      era: 'armistice',
      hostFactionId: 'charter',
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
      signal: AbortSignal.abort(),
    });
    await expect(hostP).rejects.toMatchObject({ code: 'signaling-failed' });
  });

  test('carries optional nicknames on create / join (signaling.md)', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    await Promise.all([
      connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        hostNickname: 'Ida',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
      connectAsGuest(relay.roomId, {
        guestNickname: 'Tom',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      }),
    ]);

    const createMsg = relay
      .hostSocket!.sent.map((s) => JSON.parse(s))
      .find((m) => m.t === 'create');
    const joinMsg = relay.guestSocket!.sent.map((s) => JSON.parse(s)).find((m) => m.t === 'join');
    expect(createMsg.hostNickname).toBe('Ida');
    expect(joinMsg.guestNickname).toBe('Tom');
  });
});

describe('connectAsHost — pre-connect failures (signaling.md)', () => {
  test('a guest who leaves before the channel opens makes room for the next one', async () => {
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const events: string[] = [];
    const hostP = connectAsHost({
      era: 'armistice',
      hostFactionId: 'charter',
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
      onGuestJoined: () => events.push('joined'),
      onGuestLeft: () => events.push('left'),
    });
    await flush();
    relay.hostSocket!.deliver({ t: 'peer-joined', peerId: 'guest-ROOM01-gone' });
    await flush();
    relay.hostSocket!.deliver({ t: 'peer-left', peerId: 'guest-ROOM01-gone' });
    await flush();
    expect(events).toEqual(['joined', 'left']);
    expect(rtc.connections[0].closeCalls).toBe(1);
    expect(relay.hostSocket!.closed).toBe(false); // the room is still open

    rtc.reset();
    const guestPeer = await connectAsGuest(relay.roomId, {
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
    });
    const hostPeer = await hostP;
    expect(events).toEqual(['joined', 'left', 'joined']);
    expect(hostPeer.id).toBe(relay.guestPeerId);
    expect(guestPeer.id).toBe(relay.hostPeerId);
  });

  test('stays at the relay until the guest is connected too', async () => {
    // Its channel opens first. If it left right away, the relay would tell the
    // guest that the host is gone, and the guest would give up.
    const relay = new FakeRelay(ICE_SERVERS);
    const rtc = makeRtcFactory();
    const hostP = connectAsHost({
      era: 'armistice',
      hostFactionId: 'charter',
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
    });
    await flush();
    const guestP = connectAsGuest(relay.roomId, {
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
    });
    const [hostPeer] = await Promise.all([hostP, guestP]);
    await flush();
    expect(relay.guestSocket!.closed).toBe(true);
    expect(relay.hostSocket!.closed).toBe(false);

    const onClose = vi.fn();
    hostPeer.onClose(onClose);
    relay.hostSocket!.deliver({ t: 'peer-left', peerId: relay.guestPeerId });
    await flush();
    expect(relay.hostSocket!.closed).toBe(true);
    expect(onClose).not.toHaveBeenCalled(); // the game goes on
  });

  test('gives up after 30 seconds when the browser never says that it failed', async () => {
    vi.useFakeTimers();
    try {
      const relay = new FakeRelay(ICE_SERVERS);
      const rtc = makeRtcFactory({ blocked: true });
      const ended: string[] = [];
      const options = {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      };
      connectAsHost({ era: 'armistice', hostFactionId: 'charter', ...options }).catch(
        (e: SignalingError) => ended.push(`host ${e.code}`),
      );
      await vi.advanceTimersByTimeAsync(60_000); // waiting for a guest may take longer
      expect(ended).toEqual([]);
      connectAsGuest(relay.roomId, options).catch((e: SignalingError) =>
        ended.push(`guest ${e.code}`),
      );
      await vi.advanceTimersByTimeAsync(29_000);
      expect(ended).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(ended.sort()).toEqual(['guest no-direct-connection', 'host no-direct-connection']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('without a direct connection both hear the reason', async () => {
    for (const first of ['host', 'guest'] as const) {
      const relay = new FakeRelay(ICE_SERVERS);
      const rtc = makeRtcFactory({ blocked: true });
      const hostP = connectAsHost({
        era: 'armistice',
        hostFactionId: 'charter',
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      });
      hostP.catch(() => {});
      await flush();
      const guestP = connectAsGuest(relay.roomId, {
        signalingUrl: 'wss://signaling.test/',
        openSocket: relay.open,
        createConnection: rtc.create,
      });
      guestP.catch(() => {});
      await flush();
      // Only one of them notices by itself.
      (first === 'host' ? rtc.link.a : rtc.link.b)!.fail();
      await expect(hostP).rejects.toMatchObject({ code: 'no-direct-connection' });
      await expect(guestP).rejects.toMatchObject({ code: 'no-direct-connection' });
    }
  });

  test('rejects with the relay error code (e.g. signaling-failed)', async () => {
    const relay = new FakeRelay(ICE_SERVERS, { hostErrorAfterCreate: 'signaling-failed' });
    const rtc = makeRtcFactory();
    const hostP = connectAsHost({
      era: 'armistice',
      hostFactionId: 'charter',
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
    });
    await expect(hostP).rejects.toMatchObject({ code: 'signaling-failed' });
  });
});

describe('connectAsGuest — error mapping (signaling.md)', () => {
  test('rejects with a SignalingError carrying room-not-found on a bad room id', async () => {
    const relay = new FakeRelay(ICE_SERVERS, { errorOnJoin: 'room-not-found' });
    const rtc = makeRtcFactory();
    const guestP = connectAsGuest('NOPE00', {
      signalingUrl: 'wss://signaling.test/',
      openSocket: relay.open,
      createConnection: rtc.create,
    });
    await expect(guestP).rejects.toBeInstanceOf(SignalingError);
    await expect(guestP).rejects.toMatchObject({ code: 'room-not-found' });
  });
});
