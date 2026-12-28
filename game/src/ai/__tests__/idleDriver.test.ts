// Coverage for the inert AI driver used by the Tutorial scenario. The Marshalate
// faction must sit perfectly still, but the wrapping AiPeer must still ack the
// lockstep gate every tick (empty packets) so the Session advances. These tests
// pin both halves: never a command, always a (commandless) packet.

import { describe, expect, test } from 'vitest';
import type { GalaxySnapshot } from '@core/types';

import { decodePacket } from '@session/encoding';
import { isAiPeer, type AiDriver } from '@session/aiPeer';
import type { Peer } from '@session/peer';

import { createIdleAiPeer, IdleAiDriver } from '../idleDriver';

const flushMicrotasks = (): Promise<void> => Promise.resolve();
const dummySnapshot = {} as Readonly<GalaxySnapshot>;

function captureOuterPackets(outer: Peer): { packets: ReturnType<typeof decodePacket>[] } {
  const packets: ReturnType<typeof decodePacket>[] = [];
  outer.onMessage((bytes) => packets.push(decodePacket(bytes)));
  return { packets };
}

describe('createIdleAiPeer', () => {
  test('is recognised as an AiPeer (gets the per-commit fan-out)', () => {
    expect(isAiPeer(createIdleAiPeer('ai'))).toBe(true);
  });

  test('emits a commandless warmup packet (acks the gate)', async () => {
    const peer = createIdleAiPeer('ai');
    const { packets } = captureOuterPackets(peer);
    await flushMicrotasks();
    // Default inputDelay (>= 1) ⇒ at least one warmup tick, all empty.
    expect(packets.length).toBeGreaterThanOrEqual(1);
    for (const p of packets) expect(p.commands).toEqual([]);
  });

  test('never emits a command across many committed ticks', async () => {
    const peer = createIdleAiPeer('ai');
    const { packets } = captureOuterPackets(peer);
    await flushMicrotasks();
    for (let tick = 0; tick < 50; tick++) {
      peer.notifyTickCommitted(tick, dummySnapshot);
    }
    await flushMicrotasks();
    expect(packets.every((p) => p.commands.length === 0)).toBe(true);
  });

  test('IdleAiDriver satisfies the AiDriver contract with no-op callbacks', () => {
    // Typed as the interface so the full (arg-bearing) signatures are callable;
    // the impl declares fewer params and ignores everything.
    const driver: AiDriver = new IdleAiDriver();
    // None of these throw, and none retain or act on their inputs.
    expect(() => {
      driver.attach({ submit: () => {} });
      driver.onTickCommitted(0, dummySnapshot);
      driver.onClose({ kind: 'local' });
    }).not.toThrow();
  });
});
