// @vitest-environment node
//
// The real Worker-backed `SignalingClient` (realSignalingClient.ts). It is a
// thin projection over `connectAsHost` / `connectAsGuest` (exhaustively covered
// in peer.test.ts), so this suite focuses on what the projection ADDS:
//   - the four lobby-facing moments fire with the right ids (host:
//     created/peer-joined/peer-ready; guest: peer-joined w/ selfPeerId +
//     peer-ready);
//   - `close()` before peer-ready ABORTS the handshake (the lobby cancel path)
//     and surfaces nothing afterwards;
//   - a join error maps to `onError` (pre-confirm) so the lobby can reject;
//   - a build without a signaling address reports `online-unavailable`.
//
// Transports are injected (no real WebRTC/WS), reusing a trimmed copy of
// peer.test.ts's mocked Worker + fake RTC stack.

import { describe, expect, test, vi } from 'vitest';

import type { Peer } from '@session/peer';

import { createWorkerSignalingClient, resolveSignalingUrl } from '../realSignalingClient';
import type { SignalingSocket } from '../peer';
import { PROTOCOL_VERSION } from '../wireProtocol';

const flush = async (turns = 40): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

// --- Fake RTC stack (two linked connections that complete a handshake) -------

class FakeChannel {
  readyState = 'connecting';
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  peer: FakeChannel | null = null;
  send(): void {}
  open(): void {
    this.readyState = 'open';
    queueMicrotask(() => this.onopen?.());
  }
  close(): void {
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
    }
  }
}

class FakeConnection {
  connectionState = 'new';
  onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
  ondatachannel: ((ev: { channel: FakeChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel: FakeChannel | null = null;
  private readonly role: 'a' | 'b';
  private readonly link: FakeLink;
  private localSet = false;
  private remoteSet = false;
  constructor(role: 'a' | 'b', link: FakeLink) {
    this.role = role;
    this.link = link;
  }
  createDataChannel(_label?: string, init?: RTCDataChannelInit): FakeChannel {
    const ch = new FakeChannel();
    if (init?.negotiated === true) {
      // The lossy redundancy lane both sides pre-create (peer.ts). This
      // suite only exercises the signaling projection, so the lane is inert
      // here — it just must not clobber the reliable channel's link slot.
      return ch;
    }
    this.channel = ch;
    this.link.aChannel = ch;
    return ch;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'x' };
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'x' };
  }
  async setLocalDescription(): Promise<void> {
    this.localSet = true;
    this.maybeConnect();
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteSet = true;
    if (this.role === 'b' && desc.type === 'offer') {
      const ch = new FakeChannel();
      this.channel = ch;
      this.link.bChannel = ch;
      queueMicrotask(() => this.ondatachannel?.({ channel: ch }));
    }
    this.maybeConnect();
  }
  async addIceCandidate(): Promise<void> {}
  close(): void {
    this.connectionState = 'closed';
    this.channel?.close();
  }
  private maybeConnect(): void {
    if (this.localSet && this.remoteSet && this.connectionState !== 'connected') {
      queueMicrotask(() => {
        this.connectionState = 'connected';
        this.onconnectionstatechange?.();
        this.link.tryOpen();
      });
    }
  }
}

function makeRtcFactory() {
  const link = new FakeLink();
  let n = 0;
  const create = (): RTCPeerConnection => {
    const role: 'a' | 'b' = n === 0 ? 'a' : 'b';
    n++;
    const conn = new FakeConnection(role, link);
    if (role === 'a') link.a = conn;
    else link.b = conn;
    return conn as unknown as RTCPeerConnection;
  };
  return { create };
}

// --- Mocked signaling Worker -------------------------------------------------

interface Handlers {
  open?: () => void;
  message?: (data: string) => void;
  close?: () => void;
  error?: (err?: unknown) => void;
}

class FakeSocket implements SignalingSocket {
  private readonly h: Handlers = {};
  closed = false;
  private readonly onSend: (data: string) => void;
  constructor(onSend: (data: string) => void) {
    this.onSend = onSend;
  }
  send(data: string): void {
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
  deliver(obj: Record<string, unknown>): void {
    const raw = JSON.stringify({ v: PROTOCOL_VERSION, id: `env-${Math.random()}`, ...obj });
    queueMicrotask(() => {
      if (!this.closed) this.h.message?.(raw);
    });
  }
}

class FakeWorker {
  hostSocket: FakeSocket | null = null;
  guestSocket: FakeSocket | null = null;
  readonly roomId = 'ROOM01';
  readonly hostPeerId = 'host-ROOM01';
  readonly guestPeerId = 'guest-ROOM01';
  private readonly opts: {
    errorOnJoin?: string;
    guestLeftAfterCreate?: boolean;
    hostLeftAfterJoin?: boolean;
  };
  constructor(
    opts: {
      errorOnJoin?: string;
      guestLeftAfterCreate?: boolean;
      hostLeftAfterJoin?: boolean;
    } = {},
  ) {
    this.opts = opts;
  }
  open = (url: string): SignalingSocket => {
    const isGuest = url.includes('room=');
    const socket = new FakeSocket((data) => this.route(socket, data));
    if (isGuest) this.guestSocket = socket;
    else this.hostSocket = socket;
    queueMicrotask(() => {
      if (!socket.closed) socket.fireOpen();
    });
    return socket;
  };
  private route(from: FakeSocket, raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    switch (msg.t) {
      case 'create':
        from.deliver({
          t: 'created',
          roomId: this.roomId,
          peerId: this.hostPeerId,
          iceServers: [],
        });
        // Guest joined then dropped before the channel opened — connectAsHost
        // rejects peer-disconnected (peer.ts); the real client maps it to a
        // recoverable signaling-failed for the host (v1 deviation, no room
        // survival).
        if (this.opts.guestLeftAfterCreate) {
          from.deliver({ t: 'peer-left', peerId: this.guestPeerId, reason: 'peer-disconnected' });
        }
        return;
      case 'join':
        if (this.opts.errorOnJoin) {
          from.deliver({ t: 'error', code: this.opts.errorOnJoin, msgId: msg.id });
          return;
        }
        from.deliver({
          t: 'peer-joined',
          peerId: this.hostPeerId,
          selfPeerId: this.guestPeerId,
          era: 'armistice',
          hostFactionId: 'charter',
          guestFactionId: 'marshalate',
          iceServers: [],
        });
        this.hostSocket?.deliver({ t: 'peer-joined', peerId: this.guestPeerId });
        // Host vanished AFTER the guest got the bootstrap payload but before the
        // channel opened → connectAsGuest rejects peer-disconnected; the real
        // client maps it to onClosed ("Host disconnected") since bootstrap fired.
        // Signals are dropped (`hostLeftAfterJoin`) so the handshake never
        // completes and peer-left wins.
        if (this.opts.hostLeftAfterJoin) {
          from.deliver({ t: 'peer-left', peerId: this.hostPeerId, reason: 'peer-disconnected' });
        }
        return;
      case 'signal': {
        if (this.opts.hostLeftAfterJoin) return; // host gone — no relay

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

const PAYLOAD = {
  era: 'armistice' as const,
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
};

describe('where the signaling Worker answers', () => {
  test('is the setting, or this computer in development, or nowhere', () => {
    const VITE_SIGNALING_URL = 'wss://signaling.test/';
    expect(resolveSignalingUrl({ VITE_SIGNALING_URL, DEV: true })).toBe(VITE_SIGNALING_URL);
    expect(resolveSignalingUrl({ VITE_SIGNALING_URL, DEV: false })).toBe(VITE_SIGNALING_URL);
    expect(resolveSignalingUrl({ VITE_SIGNALING_URL: '', DEV: true })).toBe('ws://localhost:8787/');
    expect(resolveSignalingUrl({ DEV: true })).toBe('ws://localhost:8787/');
    expect(resolveSignalingUrl({ VITE_SIGNALING_URL: '', DEV: false })).toBeUndefined();
    expect(resolveSignalingUrl({ DEV: false })).toBeUndefined();
    expect(resolveSignalingUrl(undefined)).toBeUndefined();
  });

  test('nowhere: hosting and joining report online-unavailable and open no socket', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_SIGNALING_URL', '');
    try {
      const openSocket = vi.fn();
      const client = createWorkerSignalingClient({ openSocket });
      const onHostError = vi.fn();
      const onGuestError = vi.fn();
      client.hostRoom(PAYLOAD).onError(onHostError);
      client.joinRoom('ABC123').onError(onGuestError);
      await flush();
      expect(onHostError).toHaveBeenCalledWith({ code: 'online-unavailable' });
      expect(onGuestError).toHaveBeenCalledWith({ code: 'online-unavailable' });
      expect(openSocket).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('createWorkerSignalingClient — host + guest projection', () => {
  test('drives both sides to peer-ready with the correct ids', async () => {
    const worker = new FakeWorker();
    const rtc = makeRtcFactory();
    const client = createWorkerSignalingClient({
      signalingUrl: 'wss://signaling.test/',
      openSocket: worker.open,
      createConnection: rtc.create,
    });

    const host = client.hostRoom(PAYLOAD);
    const guest = client.joinRoom(worker.roomId);

    const hostCreated = vi.fn();
    const hostJoined = vi.fn();
    let hostPeer: Peer | null = null;
    host.onCreated(hostCreated);
    host.onPeerJoined(hostJoined);
    host.onPeerReady(({ peer }) => {
      hostPeer = peer;
    });

    const guestJoined = vi.fn();
    let guestPeer: Peer | null = null;
    guest.onPeerJoined(guestJoined);
    guest.onPeerReady(({ peer }) => {
      guestPeer = peer;
    });

    await flush();

    // Host: created (own id) → peer-joined (guest id) → peer-ready (peer = guest).
    expect(hostCreated).toHaveBeenCalledWith({
      roomId: worker.roomId,
      selfPeerId: worker.hostPeerId,
    });
    expect(hostJoined).toHaveBeenCalledWith({ guestPeerId: worker.guestPeerId });
    expect(hostPeer).not.toBeNull();
    expect(hostPeer!.id).toBe(worker.guestPeerId);

    // Guest: peer-joined carries payload + host id + the guest's OWN id.
    expect(guestJoined).toHaveBeenCalledWith({
      payload: PAYLOAD,
      hostPeerId: worker.hostPeerId,
      selfPeerId: worker.guestPeerId,
    });
    expect(guestPeer).not.toBeNull();
    expect(guestPeer!.id).toBe(worker.hostPeerId);
  });

  test('hostRoom(null) surfaces signaling-failed (load-save MP is out of scope)', async () => {
    const client = createWorkerSignalingClient({
      signalingUrl: 'wss://x/',
      openSocket: new FakeWorker().open,
    });
    const host = client.hostRoom(null);
    const onError = vi.fn();
    host.onError(onError);
    await flush();
    expect(onError).toHaveBeenCalledWith({ code: 'signaling-failed' });
  });

  test('close() before peer-ready aborts the handshake and surfaces nothing', async () => {
    // A socket that opens but never replies: the handshake stays pending until
    // close() aborts it.
    let socketClosed = false;
    const openSocket = (): SignalingSocket => {
      const h: Handlers = {};
      return {
        send() {},
        close() {
          socketClosed = true;
          queueMicrotask(() => h.close?.());
        },
        onOpen(cb) {
          h.open = cb;
          queueMicrotask(() => cb());
        },
        onMessage(cb) {
          h.message = cb;
        },
        onClose(cb) {
          h.close = cb;
        },
        onError(cb) {
          h.error = cb;
        },
      };
    };
    const client = createWorkerSignalingClient({ signalingUrl: 'wss://x/', openSocket });
    const host = client.hostRoom(PAYLOAD);
    const onError = vi.fn();
    const onReady = vi.fn();
    host.onError(onError);
    host.onPeerReady(onReady);
    await flush();
    host.close();
    await flush();
    expect(socketClosed).toBe(true); // the room is released
    expect(onError).not.toHaveBeenCalled(); // a user cancel is not an error
    expect(onReady).not.toHaveBeenCalled();
  });

  test('a join error before confirm maps to onError so the lobby can reject', async () => {
    const worker = new FakeWorker({ errorOnJoin: 'room-not-found' });
    const client = createWorkerSignalingClient({
      signalingUrl: 'wss://signaling.test/',
      openSocket: worker.open,
      createConnection: makeRtcFactory().create,
    });
    const guest = client.joinRoom('NOPE00');
    const onError = vi.fn();
    const onJoined = vi.fn();
    guest.onError(onError);
    guest.onPeerJoined(onJoined);
    await flush();
    expect(onError).toHaveBeenCalledWith({ code: 'room-not-found' });
    expect(onJoined).not.toHaveBeenCalled();
  });

  test('host: a guest drop before connect maps to a recoverable signaling-failed', async () => {
    const worker = new FakeWorker({ guestLeftAfterCreate: true });
    const client = createWorkerSignalingClient({
      signalingUrl: 'wss://signaling.test/',
      openSocket: worker.open,
      createConnection: makeRtcFactory().create,
    });
    const host = client.hostRoom(PAYLOAD);
    const onCreated = vi.fn();
    const onError = vi.fn();
    host.onCreated(onCreated);
    host.onError(onError);
    await flush();
    // The room id was shown first, THEN the recoverable error (peer-disconnected
    // → signaling-failed, not the guest-facing "Host disconnected" string).
    expect(onCreated).toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({ code: 'signaling-failed' });
  });

  test('guest: a host drop after confirm maps to onClosed (Host disconnected)', async () => {
    const worker = new FakeWorker({ hostLeftAfterJoin: true });
    const client = createWorkerSignalingClient({
      signalingUrl: 'wss://signaling.test/',
      openSocket: worker.open,
      createConnection: makeRtcFactory().create,
    });
    const guest = client.joinRoom(worker.roomId);
    const onJoined = vi.fn();
    const onClosed = vi.fn();
    const onError = vi.fn();
    guest.onPeerJoined(onJoined);
    guest.onClosed(onClosed);
    guest.onError(onError);
    await flush();
    // Bootstrap landed (guest reached confirm), then the host vanished →
    // onClosed, NOT onError (so the confirm screen flips to its error state).
    expect(onJoined).toHaveBeenCalled();
    expect(onClosed).toHaveBeenCalledWith({ reason: 'peer-disconnected' });
    expect(onError).not.toHaveBeenCalled();
  });
});
