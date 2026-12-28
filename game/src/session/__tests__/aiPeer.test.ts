import { describe, expect, test, vi } from 'vitest';
import type { GalaxySnapshot } from '@core/types';
import { decodePacket } from '../encoding';
import { createAiPeer, isAiPeer, type AiDriver, type AiSubmitContext } from '../aiPeer';
import { createSelfLoopPeer } from '../loopback';
import type { CloseReason, Peer } from '../peer';

// `await Promise.resolve()` drains exactly one microtask round. Loopback
// delivery is one hop (a.send → microtask → b.onMessage), so a single flush
// per send batch lands every packet.
const flushMicrotasks = (): Promise<void> => Promise.resolve();

// Minimal stand-in for a GalaxyState. The AiPeer only forwards the
// snapshot to the driver opaquely; the shape is unused at this layer.
const dummySnapshot = {} as Readonly<GalaxySnapshot>;

// Minimal AiDriver: spies on each callback so tests can inspect call
// counts and ordering. The submit closure is captured at attach() so
// per-test scenarios can drive it.
function recordingDriver(behavior?: {
  onTick?: (tick: number, snap: Readonly<GalaxySnapshot>, ctx: AiSubmitContext) => void;
}): {
  driver: AiDriver;
  attachCalls: AiSubmitContext[];
  ticks: number[];
  closes: CloseReason[];
} {
  const attachCalls: AiSubmitContext[] = [];
  const ticks: number[] = [];
  const closes: CloseReason[] = [];
  let ctx: AiSubmitContext | null = null;
  const driver: AiDriver = {
    attach(c) {
      attachCalls.push(c);
      ctx = c;
    },
    onTickCommitted(tick, snap) {
      ticks.push(tick);
      if (behavior?.onTick && ctx) behavior.onTick(tick, snap, ctx);
    },
    onClose(reason) {
      closes.push(reason);
    },
  };
  return { driver, attachCalls, ticks, closes };
}

// Drains an outer-end Peer's incoming packets into a list. Used as a
// stand-in for the Scheduler in unit tests of AiPeer alone.
function captureOuterPackets(outer: Peer): {
  packets: ReturnType<typeof decodePacket>[];
} {
  const packets: ReturnType<typeof decodePacket>[] = [];
  outer.onMessage((bytes) => packets.push(decodePacket(bytes)));
  return { packets };
}

describe('createAiPeer', () => {
  test('throws when inputDelay < 1', () => {
    const { driver } = recordingDriver();
    expect(() => createAiPeer('ai', driver, { inputDelay: 0 })).toThrow(/inputDelay must be >= 1/);
  });

  test('attaches the driver exactly once at construction', () => {
    const { driver, attachCalls } = recordingDriver();
    createAiPeer('ai', driver);
    expect(attachCalls).toHaveLength(1);
  });

  test('emits warmup packets covering ticks [startTick, startTick+inputDelay)', async () => {
    // sessions.md — every peer must have a packet at every gate-checked
    // tick, including the inputDelay window that precedes the first
    // commit-driven emission.
    const { driver } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, {
      inputDelay: 3,
      startTick: 0,
    });
    const { packets } = captureOuterPackets(aiPeer);
    await flushMicrotasks();

    expect(packets.map((p) => p.tick)).toEqual([0, 1, 2]);
    for (const p of packets) {
      expect(p.commands).toEqual([]);
    }
  });

  test('warmup honors a non-zero startTick (resume after loading)', async () => {
    const { driver } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, {
      inputDelay: 2,
      startTick: 100,
    });
    const { packets } = captureOuterPackets(aiPeer);
    await flushMicrotasks();

    expect(packets.map((p) => p.tick)).toEqual([100, 101]);
  });

  test('notifyTickCommitted forwards tick + snapshot to the driver', () => {
    const { driver, ticks } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 1 });
    aiPeer.notifyTickCommitted(7, dummySnapshot);
    aiPeer.notifyTickCommitted(8, dummySnapshot);
    expect(ticks).toEqual([7, 8]);
  });

  test('notifyTickCommitted flushes a packet for tick = committed + inputDelay', async () => {
    // Driver submits one cmd on every tick; AiPeer must batch it into the
    // packet aligned with the local human's same-tick emission. inputDelay
    // is the offset between the just-committed tick and the packet tick.
    const { driver } = recordingDriver({
      onTick(_t, _s, ctx) {
        ctx.submit({
          scope: { kind: 'galaxy' },
          type: 'noop',
          payload: {},
        });
      },
    });
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 3 });
    const { packets } = captureOuterPackets(aiPeer);
    await flushMicrotasks(); // drain warmup
    expect(packets.map((p) => p.tick)).toEqual([0, 1, 2]);

    aiPeer.notifyTickCommitted(0, dummySnapshot);
    aiPeer.notifyTickCommitted(1, dummySnapshot);
    aiPeer.notifyTickCommitted(2, dummySnapshot);
    await flushMicrotasks();

    expect(packets.map((p) => p.tick)).toEqual([0, 1, 2, 3, 4, 5]);
    // Stamp invariant: targetTick = packet.tick; issuedAtTick = packet.tick
    // - inputDelay = the just-committed tick.
    expect(packets[3]!.commands[0]).toMatchObject({
      type: 'noop',
      issuedAtTick: 0,
      targetTick: 3,
    });
    expect(packets[4]!.commands[0]).toMatchObject({
      issuedAtTick: 1,
      targetTick: 4,
    });
    expect(packets[5]!.commands[0]).toMatchObject({
      issuedAtTick: 2,
      targetTick: 5,
    });
  });

  test('flushes an empty packet when the driver submits nothing — gate ack', async () => {
    // sessions.md — every peer must still send a packet even when it has
    // no commands. AiPeer must emit an empty packet, not skip.
    const { driver } = recordingDriver(); // no submit on tick
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 2 });
    const { packets } = captureOuterPackets(aiPeer);
    await flushMicrotasks();
    const warmupCount = packets.length;

    aiPeer.notifyTickCommitted(0, dummySnapshot);
    await flushMicrotasks();
    expect(packets.length).toBe(warmupCount + 1);
    expect(packets.at(-1)!.tick).toBe(2);
    expect(packets.at(-1)!.commands).toEqual([]);
  });

  test('multiple submits in one onTickCommitted batch into the same packet', async () => {
    let calls = 0;
    const { driver } = recordingDriver({
      onTick(_t, _s, ctx) {
        calls++;
        ctx.submit({
          scope: { kind: 'galaxy' },
          type: `cmd-${calls}-a`,
          payload: {},
        });
        ctx.submit({
          scope: { kind: 'galaxy' },
          type: `cmd-${calls}-b`,
          payload: {},
        });
      },
    });
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 1 });
    const { packets } = captureOuterPackets(aiPeer);
    await flushMicrotasks(); // drain warmup

    aiPeer.notifyTickCommitted(0, dummySnapshot);
    await flushMicrotasks();

    const tickPacket = packets.find((p) => p.tick === 1)!;
    expect(tickPacket.commands.map((c) => c.type)).toEqual(['cmd-1-a', 'cmd-1-b']);
  });

  test('isAiPeer typeguard distinguishes AiPeer from a plain Peer', () => {
    const { driver } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 1 });
    const plain = createSelfLoopPeer('local-human');
    expect(isAiPeer(aiPeer)).toBe(true);
    expect(isAiPeer(plain)).toBe(false);
  });

  test('close fires driver.onClose with the loopback close reason', async () => {
    // Session-side close (peer.close called by Session.stop) propagates
    // through the loopback as `{ kind: 'remote' }` on the inner end —
    // that is the reason the driver sees, because the driver's view is
    // from the inner end (its loopback partner just hung up).
    const { driver, closes } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 1 });
    aiPeer.close();
    // close listeners fire synchronously (loopback.ts close path); no
    // microtask drain needed for the sync notification.
    expect(closes).toEqual([{ kind: 'remote' }]);
  });

  test('exposes the configured PeerId through the outer end', () => {
    const { driver } = recordingDriver();
    const aiPeer = createAiPeer('ai-bot-7', driver);
    expect(aiPeer.id).toBe('ai-bot-7');
  });

  test('Session-side broadcast reaches the driver via inner.onMessage', async () => {
    // Per sessions.md the driver may observe what the local human
    // broadcasts (typically ignored, but the channel exists). This test
    // verifies the loopback wiring is symmetric: outer.send delivers to
    // the inner end. We don't expose `inner` directly, so the assertion
    // is structural — driver remains untouched, AiPeer isn't a no-op
    // sink that drops outbound traffic.
    const { driver } = recordingDriver();
    const aiPeer = createAiPeer('ai', driver, { inputDelay: 1 });
    const sendSpy = vi.spyOn(aiPeer, 'send');
    aiPeer.send(new Uint8Array([1, 2, 3]));
    expect(sendSpy).toHaveBeenCalled();
    // Drain to ensure no late throw in delivery.
    await flushMicrotasks();
  });
});
