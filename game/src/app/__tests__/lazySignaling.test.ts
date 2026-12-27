import { describe, expect, test, vi } from 'vitest';

import type { SignalingClient } from '@net/signaling';
import { createStubSignalingClient } from '@net/signalingStub';

import { createLazySignalingClient } from '../lazySignaling';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

const PAYLOAD = {
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
} as const;

describe('createLazySignalingClient', () => {
  test('fetches nothing before a room is opened or joined', () => {
    const load = vi.fn(async () => createStubSignalingClient());
    createLazySignalingClient(load);
    expect(load).not.toHaveBeenCalled();
  });

  test('a room behaves as if the code had been there from the start', async () => {
    const stub = createStubSignalingClient();
    const hostRoom = vi.spyOn(stub, 'hostRoom');
    const room = createLazySignalingClient(async () => stub).hostRoom(PAYLOAD, 'token');
    const seen: string[] = [];
    room.onCreated(() => seen.push('created'));
    room.onPeerJoined(() => seen.push('joined'));
    room.onPeerReady(() => seen.push('ready'));
    room.onPeerLeft(() => seen.push('left'));
    const off = room.onPeerJoined(() => seen.push('unwanted'));
    off();
    await settle();
    expect(hostRoom).toHaveBeenCalledWith(PAYLOAD, 'token');
    const session = hostRoom.mock.results[0]!.value;
    session.__simulateGuestJoin();
    session.__simulateGuestLeft();
    session.__simulateGuestJoin();
    session.__simulateGuestReady();
    expect(seen).toEqual(['created', 'joined', 'left', 'joined', 'ready']);
  });

  test('a guest hears about the host, also when it listens late', async () => {
    const stub = createStubSignalingClient();
    const joinRoom = vi.spyOn(stub, 'joinRoom');
    const room = createLazySignalingClient(async () => stub).joinRoom('ABC123');
    const joined = vi.fn();
    room.onPeerJoined(joined);
    await settle();
    expect(joined).toHaveBeenCalledOnce();
    const ready = vi.fn();
    const closed = vi.fn();
    room.onPeerReady(ready);
    room.onClosed(closed)();
    joinRoom.mock.results[0]!.value.__simulateHostReady();
    expect(ready).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
  });

  test('a failed download is a failed connection, and the next room tries again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi
      .fn<() => Promise<SignalingClient>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(createStubSignalingClient());
    const client = createLazySignalingClient(load);
    const failed = vi.fn();
    client.joinRoom('ABC123').onError(failed);
    await settle();
    expect(failed).toHaveBeenCalledWith({ code: 'signaling-failed' });
    const joined = vi.fn();
    client.joinRoom('ABC123').onPeerJoined(joined);
    await settle();
    expect(joined).toHaveBeenCalledOnce();
  });

  test('closing before the code is there opens no room', async () => {
    const stub = createStubSignalingClient();
    const hostRoom = vi.spyOn(stub, 'hostRoom');
    const room = createLazySignalingClient(async () => stub).hostRoom(PAYLOAD);
    const created = vi.fn();
    room.onCreated(created);
    room.close();
    await settle();
    expect(hostRoom).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
  });

  test('closing later closes the real session', async () => {
    const stub = createStubSignalingClient();
    const hostRoom = vi.spyOn(stub, 'hostRoom');
    const room = createLazySignalingClient(async () => stub).hostRoom(PAYLOAD);
    await settle();
    const close = vi.spyOn(hostRoom.mock.results[0]!.value, 'close');
    room.close();
    expect(close).toHaveBeenCalledOnce();
  });
});
