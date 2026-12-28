// @vitest-environment node
//
// RTT probe (rttProbe.ts) — fake time + a fake link with configurable
// latency. Verifies the symmetric ping/pong protocol, partial-sample and
// no-remote fallbacks, the echo half outliving local sampling (start-skew
// tolerance), and the delay recommendation curve.

import { describe, expect, test } from 'vitest';

import type { Peer, Unsubscribe } from '@session/peer';
import { DEFAULT_INPUT_DELAY } from '@session/session';

import { MAX_RECOMMENDED_INPUT_DELAY, measureRtt, recommendInputDelay } from '../rttProbe';

// --- Fake time -----------------------------------------------------------
// One shared virtual clock drives both the probe's timers and the link's
// delivery latency. `advance(ms)` steps time forward, firing everything due
// in order and draining microtasks between fires.

type FakeTimer = { at: number; cb: () => void; cancelled: boolean };

function createVirtualTime() {
  let now = 0;
  const timers: FakeTimer[] = [];
  return {
    now: (): number => now,
    setTimer: (cb: () => void, ms: number): unknown => {
      const t: FakeTimer = { at: now + ms, cb, cancelled: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h: unknown): void => {
      (h as FakeTimer).cancelled = true;
    },
    async advance(ms: number): Promise<void> {
      const deadline = now + ms;
      for (;;) {
        const due = timers
          .filter((t) => !t.cancelled && t.at <= deadline)
          .sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        now = due.at;
        due.cb();
        await Promise.resolve(); // drain microtasks between fires
      }
      now = deadline;
      await Promise.resolve();
    },
  };
}

// --- Fake link -----------------------------------------------------------
// Two peers joined by a virtual-latency wire: a.send delivers to b's
// listeners oneWayMs later on the shared virtual clock.

function createFakeLink(vt: ReturnType<typeof createVirtualTime>, oneWayMs: number): [Peer, Peer] {
  const listeners: [Set<(b: Uint8Array) => void>, Set<(b: Uint8Array) => void>] = [
    new Set(),
    new Set(),
  ];
  const make = (self: 0 | 1): Peer => ({
    get id() {
      return `peer-${self}`;
    },
    send(bytes: Uint8Array): void {
      const far = listeners[self === 0 ? 1 : 0];
      vt.setTimer(() => {
        for (const cb of Array.from(far)) cb(bytes);
      }, oneWayMs);
    },
    onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe {
      listeners[self].add(cb);
      return () => {
        listeners[self].delete(cb);
      };
    },
    close(): void {},
    onClose(): Unsubscribe {
      return () => {};
    },
  });
  return [make(0), make(1)];
}

describe('measureRtt', () => {
  test('both sides probing concurrently measure the link RTT', async () => {
    const vt = createVirtualTime();
    const [a, b] = createFakeLink(vt, 40); // 80 ms RTT
    const opts = {
      now: vt.now,
      setTimer: vt.setTimer,
      clearTimer: vt.clearTimer,
    };
    const pa = measureRtt(a, opts);
    const pb = measureRtt(b, opts);
    await vt.advance(5000);
    const [ra, rb] = await Promise.all([pa, pb]);
    expect(ra.samples).toBe(5);
    expect(rb.samples).toBe(5);
    expect(ra.medianRttMs).toBe(80);
    expect(rb.medianRttMs).toBe(80);
  });

  test('a late-starting remote still gets answered (echo outlives sampling)', async () => {
    const vt = createVirtualTime();
    const [a, b] = createFakeLink(vt, 10); // 20 ms RTT
    const opts = {
      now: vt.now,
      setTimer: vt.setTimer,
      clearTimer: vt.clearTimer,
    };
    const pa = measureRtt(a, opts);
    // B's probe starts 700 ms later. A's pings sent before B attached its
    // echo are lost forever — A must KEEP pinging (not stop at a fixed
    // count) so it still collects its samples shortly after B appears,
    // instead of stranding its bootstrap on the probe timeout.
    await vt.advance(700);
    const pb = measureRtt(b, opts);
    await vt.advance(1500); // well before the 4s timeout
    const [ra, rb] = await Promise.all([pa, pb]);
    expect(rb.samples).toBe(5);
    expect(rb.medianRttMs).toBe(20);
    expect(ra.samples).toBe(5);
    expect(ra.medianRttMs).toBe(20);
  });

  test('no remote probe at all → resolves at timeout with null median', async () => {
    const vt = createVirtualTime();
    const [a] = createFakeLink(vt, 10);
    const pa = measureRtt(a, {
      now: vt.now,
      setTimer: vt.setTimer,
      clearTimer: vt.clearTimer,
      timeoutMs: 1000,
    });
    await vt.advance(2000);
    const ra = await pa;
    expect(ra.samples).toBe(0);
    expect(ra.medianRttMs).toBeNull();
  });

  test('ignores non-probe frames (command packets share the channel)', async () => {
    const vt = createVirtualTime();
    const [a, b] = createFakeLink(vt, 10);
    const opts = {
      now: vt.now,
      setTimer: vt.setTimer,
      clearTimer: vt.clearTimer,
    };
    const pa = measureRtt(a, opts);
    const pb = measureRtt(b, opts);
    // Noise on the wire: a real packet shape and garbage. Neither side may
    // crash or count these as samples.
    b.send(new TextEncoder().encode('{"tick":7,"commands":[]}'));
    b.send(new TextEncoder().encode('not json'));
    await vt.advance(5000);
    const [ra] = await Promise.all([pa, pb]);
    expect(ra.samples).toBe(5);
    expect(ra.medianRttMs).toBe(20);
  });
});

describe('recommendInputDelay', () => {
  test('null (no samples) falls back to the default', () => {
    expect(recommendInputDelay(null)).toBe(DEFAULT_INPUT_DELAY);
  });

  test('fast links never go below the default floor', () => {
    expect(recommendInputDelay(20)).toBe(DEFAULT_INPUT_DELAY);
    expect(recommendInputDelay(60)).toBe(DEFAULT_INPUT_DELAY);
  });

  test('slow links budget the FULL round trip: 150 ms RTT → 6 ticks', () => {
    // (150 + 33.3) / 33.3 = 5.5 → 6. The anchor asymmetry of the
    // first-commit heartbeat hold makes the steady-state gate trail by
    // RTT − remoteDelay, so a half-RTT budget leaves permanent lag (the
    // stuck "synchronizing" pill).
    expect(recommendInputDelay(150)).toBe(6);
  });

  test('terrible links cap at MAX_RECOMMENDED_INPUT_DELAY', () => {
    expect(recommendInputDelay(2000)).toBe(MAX_RECOMMENDED_INPUT_DELAY);
  });

  test('garbage input falls back to the default', () => {
    expect(recommendInputDelay(Number.NaN)).toBe(DEFAULT_INPUT_DELAY);
    expect(recommendInputDelay(-5)).toBe(DEFAULT_INPUT_DELAY);
  });
});
