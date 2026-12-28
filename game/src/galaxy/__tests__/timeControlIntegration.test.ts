// @vitest-environment node
//
// `time-control` end-to-end integration. The reducer's pure behaviour is
// covered by `reducers/__tests__/timeControl.test.ts`; `galaxyTick`'s
// wiring of the reducer is covered by `tick.test.ts`'s "time-control
// wiring" suite. THIS suite covers the parts that need the Session +
// clock + Scheduler stack together:
//
//   - Multiplier change does NOT alter the canonical sim tick rate (still
//     30 Hz). What changes is wall-clock pacing — at 4×, four sim ticks
//     fire per real-time second's worth of frames; the per-tick `dtMs`
//     constant is unchanged.
//   - `pause` (multiplier 0) is a *reducer concept*, not a clock-halt
//     (galaxy-commands.md). The clock keeps pacing simCb at base rate so
//     the lockstep gate keeps advancing — `Session.submit` during pause
//     flows to the wire on the next tick, no different from any other
//     command. Halting simCb would starve the gate and leave unpause
//     commands stranded in `localPending`.
//
// Both behaviours are load-bearing for the SP UX: pausing must keep
// the gate alive so unpause and any queued player commands round-trip
// without delay. The reducer's per-tick pause branch (skip
// time-stepping) is verified separately in `tick.test.ts`.

import { describe, expect, test } from 'vitest';

import { createClock, SIM_TICK_HZ } from '@core/clock';
import type { GalaxySnapshot } from '@core/types';
import { createSelfLoopPeer } from '@session/loopback';
import { createSession } from '@session/session';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';
import type { Packet } from '@session/types';
import { decodePacket } from '@session/encoding';

// 100 Hz fake clock — same exact-FP rationale as session.test.ts's
// TEST_TICK_HZ. The canonical 30 Hz behaviour is pinned by
// `clock.test.ts` and `session.test.ts`'s "ticks at 30 Hz" test; this
// suite cares about *relative* tick counts under multiplier swings, not
// absolute wall-clock alignment.
const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

function createFakeDriver() {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb: () => void) => {
        pending = cb;
      },
    },
    advance(ms: number) {
      now += ms;
    },
    fire() {
      const cb = pending;
      pending = null;
      cb?.();
    },
  };
}

async function tickFrames(
  driver: ReturnType<typeof createFakeDriver>,
  n: number,
  dtMs: number = TEST_DT_MS,
): Promise<void> {
  for (let i = 0; i < n; i++) {
    driver.advance(dtMs);
    driver.fire();
    await flushMicrotasks();
  }
}

const dummySnapshot = {} as Readonly<GalaxySnapshot>;

function setupSession() {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const localPeer = createSelfLoopPeer('local');
  const ticks: { tick: number; routed: RoutedCommands }[] = [];
  const adapter: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      ticks.push({ tick, routed });
    },
  };
  const session = createSession({
    peers: [localPeer],
    clock,
    sim: adapter,
    getSnapshot: () => dummySnapshot,
    inputDelay: 2,
  });
  return { driver, clock, localPeer, ticks, session };
}

describe('time-control × clock — multiplier preserves 30 Hz tick rate', () => {
  test('SIM_TICK_HZ constant is unaffected by multiplier changes', () => {
    // Sanity: the canonical sim rate is a compile-time constant.
    // `time-control` cannot widen the contract — every peer ticks at 30
    // Hz regardless of multiplier. The multiplier changes how much
    // wall-clock time passes between ticks.
    expect(SIM_TICK_HZ).toBe(30);
  });

  test('2× multiplier doubles tick commits per wall-clock window', async () => {
    // The wall-clock pacing rule: at multiplier N, the accumulator
    // fills N times faster, so the inner `while (accumulator >= dtMs)`
    // loop fires N sim ticks per outer rAF frame. Drive 30 frames at
    // dt=10ms each → 300ms wall-clock; at 1× expect 30 ticks; at 2×
    // expect 60.
    const { driver, clock, ticks, session } = setupSession();
    session.start();
    await flushMicrotasks();
    clock.start();

    // 30 frames at multiplier=1 → 30 ticks (warmup carries 2 ticks
    // pre-loaded so we get tick 0..29 inclusive).
    await tickFrames(driver, 30);
    const ticksAt1x = ticks.length;

    // Bump to 2× and advance the same number of frames → twice the ticks.
    clock.setMultiplier(2);
    await tickFrames(driver, 30);
    const ticksAt2x = ticks.length - ticksAt1x;

    // Allow ±1 due to accumulator-boundary rounding (the warmup window
    // and inputDelay can absorb one tick at the multiplier transition).
    expect(ticksAt2x).toBeGreaterThanOrEqual(ticksAt1x * 2 - 1);
    expect(ticksAt2x).toBeLessThanOrEqual(ticksAt1x * 2 + 1);
  });
});

describe('time-control × clock — pause keeps the gate alive', () => {
  test('multiplier=0 keeps committing ticks at base rate; Session.submit during pause flushes promptly', async () => {
    // galaxy-commands.md: the clock does NOT halt simCb at multiplier=0
    // — it paces at 1× equivalent so the gate continues to drain
    // `localPending`. A command submitted "during pause" therefore
    // reaches the wire on the next simCb fire, just like any other
    // command. The reducer's pause semantics (skip time-stepping) live
    // in tick.ts, not here.
    const { driver, clock, localPeer, ticks, session } = setupSession();

    // Snoop every packet emitted on the local self-loop.
    const sentPackets: Packet[] = [];
    localPeer.onMessage((bytes) => sentPackets.push(decodePacket(bytes)));

    session.start();
    await flushMicrotasks();
    clock.start();

    // Baseline: 5 frames at 1× → 5 ticks committed.
    await tickFrames(driver, 5);
    const baselineTicks = ticks.length;
    const baselinePackets = sentPackets.length;
    expect(baselineTicks).toBeGreaterThan(0);

    // Set multiplier to 0 (sim pause). Then submit a `time-control`
    // command WHILE in that state. The clock keeps pacing simCb at
    // base rate, so the gate keeps committing ticks and the
    // `localPending` flush happens on the next broadcast.
    clock.setMultiplier(0);
    session.submit({
      scope: { kind: 'galaxy' },
      type: 'time-control',
      payload: { mode: '2x' },
    });

    // Run a window of frames. Ticks continue to commit at base rate.
    await tickFrames(driver, 20);

    // Tick commits keep flowing — pause is a reducer concept, not a
    // gate-level halt.
    expect(ticks.length).toBeGreaterThan(baselineTicks);
    // Packets keep emitting on the wire; the queued time-control is
    // among them.
    expect(sentPackets.length).toBeGreaterThan(baselinePackets);

    const flushedTimeControl = sentPackets
      .slice(baselinePackets)
      .flatMap((p) => p.commands)
      .find((c) => c.type === 'time-control');
    expect(flushedTimeControl).toBeDefined();
    expect(flushedTimeControl!.payload).toEqual({ mode: '2x' });
  });

  test('the time-control command appears in routed.galaxy of the committed tick within inputDelay', async () => {
    // Lockstep correctness: a `time-control` submitted at
    // multiplier=0 must round-trip through the gate, not stay
    // permanently sidelined. The clock keeps pacing simCb, so the
    // command lands within inputDelay ticks.
    const { driver, clock, ticks, session } = setupSession();
    session.start();
    await flushMicrotasks();
    clock.start();

    // Set multiplier=0 immediately, submit, drive a few frames.
    clock.setMultiplier(0);
    session.submit({
      scope: { kind: 'galaxy' },
      type: 'time-control',
      payload: { mode: '4x' },
    });

    // inputDelay=2 plus a couple of warmup ticks — 10 frames is well
    // beyond the round-trip budget.
    await tickFrames(driver, 10);

    // Ticks committed during the window (gate alive at base rate).
    expect(ticks.length).toBeGreaterThan(0);

    // Find the committed tick that carries the time-control command.
    const found = ticks.find((t) => t.routed.galaxy.some((c) => c.command.type === 'time-control'));
    expect(found).toBeDefined();
    const tcEntry = found!.routed.galaxy.find((c) => c.command.type === 'time-control');
    expect(tcEntry).toBeDefined();
    expect(tcEntry!.peerId).toBe('local');
    expect(tcEntry!.command.payload).toEqual({ mode: '4x' });
  });
});
