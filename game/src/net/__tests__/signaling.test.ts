// @vitest-environment node
//
// Signaling seam + stub coverage. Verifies the wire-shape contract the
// lobby's MP flow rides on:
//
//   - room-id generation is 6-char Crockford base32 (signaling.md);
//   - the error enum maps 1:1 to user-visible strings;
//   - the stub host session emits `created` (room id) then drives the
//     waiting → connecting → connected lifecycle + the guest-left revert
//     (signaling.md; lobby.md) via the `__simulate*` hooks;
//   - the stub guest session emits a fabricated `peer-joined` immediately
//     and drives the host-disconnect path.

import { describe, expect, test, vi } from 'vitest';

import {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  SIGNALING_ERROR_STRINGS,
  generateRoomId,
  type SignalingErrorCode,
} from '../signaling';
import { STUB_GUEST_PAYLOAD, createStubSignalingClient } from '../signalingStub';

// Flush the microtask the stub uses to defer its initial `created`/`peer-joined`
// emission past synchronous subscription wiring.
const flushMicrotasks = (): Promise<void> => Promise.resolve();

describe('generateRoomId (signaling.md)', () => {
  test('is ROOM_ID_LENGTH chars, all from the Crockford alphabet', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateRoomId();
      expect(id).toHaveLength(ROOM_ID_LENGTH);
      for (const ch of id) expect(ROOM_ID_ALPHABET).toContain(ch);
    }
  });

  test('the alphabet excludes the look-alike letters I, L, O, U', () => {
    for (const ch of ['I', 'L', 'O', 'U']) {
      expect(ROOM_ID_ALPHABET).not.toContain(ch);
    }
  });

  test('is deterministic under an injected rng (pinnable in tests)', () => {
    const seq = [0, 0.999999, 0.5, 0.25, 0.75, 0.1];
    const rngA = (() => {
      let i = 0;
      return () => seq[i++ % seq.length];
    })();
    const rngB = (() => {
      let i = 0;
      return () => seq[i++ % seq.length];
    })();
    expect(generateRoomId(rngA)).toBe(generateRoomId(rngB));
  });
});

describe('SIGNALING_ERROR_STRINGS (signaling.md — closed enum → 1:1 strings)', () => {
  const codes: readonly SignalingErrorCode[] = [
    'room-not-found',
    'room-full',
    'room-expired',
    'signaling-failed',
    'peer-disconnected',
    'rate-limited',
    'verification-failed',
    'online-unavailable',
  ];

  test('every code has a non-empty user-visible string', () => {
    for (const code of codes) {
      expect(SIGNALING_ERROR_STRINGS[code]).toBeTruthy();
    }
  });

  test('peer-disconnected carries the guest-facing "Host disconnected." wording', () => {
    expect(SIGNALING_ERROR_STRINGS['peer-disconnected']).toBe('Host disconnected.');
  });

  test('room-not-found adopts the signaling.md string', () => {
    expect(SIGNALING_ERROR_STRINGS['room-not-found']).toBe(
      'Room not found. Check the code and try again.',
    );
  });
});

describe('stub host session (signaling.md; lobby.md)', () => {
  test('emits created with a fabricated room id on the next microtask', async () => {
    const client = createStubSignalingClient({ rng: () => 0 });
    const host = client.hostRoom({
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
    });

    const created = vi.fn();
    host.onCreated(created);
    expect(created).not.toHaveBeenCalled(); // deferred, not synchronous

    await flushMicrotasks();
    expect(created).toHaveBeenCalledTimes(1);
    const arg = created.mock.calls[0][0];
    expect(arg.roomId).toHaveLength(ROOM_ID_LENGTH);
    expect(arg.selfPeerId).toContain(arg.roomId);
  });

  test('does NOT auto-progress past waiting (no real guest in the stub)', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const joined = vi.fn();
    const ready = vi.fn();
    host.onPeerJoined(joined);
    host.onPeerReady(ready);

    await flushMicrotasks();
    expect(joined).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });

  test('__simulate hooks drive join → ready (the bootstrap path)', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const joined = vi.fn();
    const ready = vi.fn();
    host.onPeerJoined(joined);
    host.onPeerReady(ready);
    await flushMicrotasks();

    host.__simulateGuestJoin();
    expect(joined).toHaveBeenCalledTimes(1);

    host.__simulateGuestReady();
    expect(ready).toHaveBeenCalledTimes(1);
    const peer = ready.mock.calls[0][0].peer;
    expect(typeof peer.id).toBe('string');
    expect(typeof peer.send).toBe('function');
  });

  test('__simulateGuestLeft fires peer-left (host reverts to waiting, lobby.md)', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const left = vi.fn();
    host.onPeerLeft(left);
    await flushMicrotasks();

    host.__simulateGuestLeft();
    expect(left).toHaveBeenCalledWith({ reason: 'peer-disconnected' });
  });

  test('after close, no further events fire (room torn down, lobby.md)', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const created = vi.fn();
    const joined = vi.fn();
    host.onCreated(created);
    host.onPeerJoined(joined);

    host.close();
    await flushMicrotasks();
    host.__simulateGuestJoin();

    expect(created).not.toHaveBeenCalled();
    expect(joined).not.toHaveBeenCalled();
  });
});

describe('stub guest session (signaling.md; lobby.md)', () => {
  test('emits a fabricated peer-joined immediately so JoinConfirm renders', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('ABC123');
    const joined = vi.fn();
    guest.onPeerJoined(joined);

    await flushMicrotasks();
    expect(joined).toHaveBeenCalledTimes(1);
    const arg = joined.mock.calls[0][0];
    expect(arg.payload).toEqual(STUB_GUEST_PAYLOAD);
    expect(arg.hostPeerId).toContain('ABC123');
  });

  test('honours an injected guest payload', async () => {
    const payload = {
      era: 'armistice' as const,
      hostFactionId: 'marshalate',
      guestFactionId: 'charter',
    };
    const client = createStubSignalingClient({ guestPayload: payload });
    const guest = client.joinRoom('XYZ789');
    const joined = vi.fn();
    guest.onPeerJoined(joined);
    await flushMicrotasks();
    expect(joined.mock.calls[0][0].payload).toEqual(payload);
  });

  test('__simulateHostDisconnect fires onClosed (Host disconnected, lobby.md)', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('ABC123');
    const closed = vi.fn();
    guest.onClosed(closed);
    await flushMicrotasks();

    guest.__simulateHostDisconnect();
    expect(closed).toHaveBeenCalledWith({ reason: 'peer-disconnected' });
  });

  test('__simulateError surfaces a closed-enum code (e.g. room-not-found)', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('NOPE00');
    const error = vi.fn();
    guest.onError(error);
    await flushMicrotasks();

    guest.__simulateError('room-not-found');
    expect(error).toHaveBeenCalledWith({ code: 'room-not-found' });
  });

  test('__simulateHostReady hands up a Peer (guest bootstrap, lobby.md)', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('ABC123');
    const ready = vi.fn();
    guest.onPeerReady(ready);
    await flushMicrotasks();

    guest.__simulateHostReady();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(typeof ready.mock.calls[0][0].peer.id).toBe('string');
  });

  test('after close, none of the guest __simulate hooks fire', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('ABC123');
    const ready = vi.fn();
    const closed = vi.fn();
    const error = vi.fn();
    guest.onPeerReady(ready);
    guest.onClosed(closed);
    guest.onError(error);

    guest.close();
    guest.close(); // idempotent
    await flushMicrotasks();
    guest.__simulateHostReady();
    guest.__simulateHostDisconnect();
    guest.__simulateError('signaling-failed');

    expect(ready).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('stub host session — post-close guards', () => {
  test('after close, none of the host __simulate hooks fire', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const ready = vi.fn();
    const left = vi.fn();
    const error = vi.fn();
    host.onPeerReady(ready);
    host.onPeerLeft(left);
    host.onError(error);

    host.close();
    host.close(); // idempotent
    await flushMicrotasks();
    host.__simulateGuestReady();
    host.__simulateGuestLeft();
    host.__simulateError('signaling-failed');

    expect(ready).not.toHaveBeenCalled();
    expect(left).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('createStubPeer — the WebRtcPeer placeholder (lobby.md)', () => {
  test('send is inert and onMessage never fires, but unsubscribe is callable', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const ready = vi.fn();
    host.onPeerReady(ready);
    await flushMicrotasks();
    host.__simulateGuestReady();

    const peer = ready.mock.calls[0][0].peer;
    const msg = vi.fn();
    const unsub = peer.onMessage(msg);
    peer.send(new Uint8Array([1, 2, 3]));
    await flushMicrotasks();
    expect(msg).not.toHaveBeenCalled();
    expect(() => unsub()).not.toThrow();
  });

  test('onClose fires once on close; a late subscriber still fires (microtask)', async () => {
    const client = createStubSignalingClient();
    const guest = client.joinRoom('ABC123');
    const ready = vi.fn();
    guest.onPeerReady(ready);
    await flushMicrotasks();
    guest.__simulateHostReady();
    const peer = ready.mock.calls[0][0].peer;

    const early = vi.fn();
    peer.onClose(early);
    peer.close();
    peer.close(); // idempotent — no second notification
    expect(early).toHaveBeenCalledTimes(1);
    expect(early.mock.calls[0][0]).toEqual({ kind: 'local' });

    // Subscribing after close still fires exactly once, on the next microtask.
    const late = vi.fn();
    peer.onClose(late);
    expect(late).not.toHaveBeenCalled();
    await flushMicrotasks();
    expect(late).toHaveBeenCalledWith({ kind: 'local' });
  });

  test('a pre-close onClose subscriber can unsubscribe before close', async () => {
    const client = createStubSignalingClient();
    const host = client.hostRoom(null);
    const ready = vi.fn();
    host.onPeerReady(ready);
    await flushMicrotasks();
    host.__simulateGuestReady();
    const peer = ready.mock.calls[0][0].peer;

    const cb = vi.fn();
    const unsub = peer.onClose(cb);
    unsub();
    peer.close();
    expect(cb).not.toHaveBeenCalled();
  });
});
