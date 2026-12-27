import { describe, expect, test } from 'vitest';
import { SIDES } from '@content/text/sides';
import { createClock, type SpeedMultiplier } from '@core/clock';
import { RngStream } from '@core/rng';
import { frigateCost, occupationResistanceMax } from '@core/balance';
import type { GalaxySnapshot } from '@core/types';
import { createCommanderAiPeer, CommanderAiDriver } from '@ai/index';
import { createAiPeer, type AiPeer } from '../aiPeer';
import type { TimeControlMode } from '@galaxy/commands';
import { bootstrapSinglePlayerSession, SP_AI_PEER_ID, SP_LOCAL_PEER_ID } from '../bootstrap';
import type { RoutedCommands, RoutedGalaxyCommand, SimAdapter } from '../scheduler';

// Shared helper: build a CommanderAiPeer with the SP id, deterministic RNG
// fork, and the AiPeer-side transport knobs the tests need. Cadence
// defaults match each test's K-value.
function makeTestAiPeer(args: {
  readonly cadenceK: number;
  readonly inputDelay: number;
  readonly startTick?: number;
  readonly rngLabel?: string;
}): AiPeer {
  return createCommanderAiPeer({
    peerId: SP_AI_PEER_ID,
    factionId: 'marshalate',
    cadenceK: args.cadenceK,
    rng: new RngStream(args.rngLabel ?? 'bootstrap-test'),
    perfectInfo: true,
    inputDelay: args.inputDelay,
    startTick: args.startTick,
  });
}

// 100 Hz tick rate (dt = 10ms exactly representable in IEEE 754) avoids
// the cumulative FP drift that 30 Hz (dt = 33.333…) introduces over short
// runs — see the matching comment in session.test.ts. The bootstrap and
// stub-driver behaviour under test is independent of the clock rate; the
// canonical 30 Hz semantics are pinned by clock.test.ts and the dedicated
// 30 Hz test in session.test.ts.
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

async function tickFrames(driver: ReturnType<typeof createFakeDriver>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    driver.advance(TEST_DT_MS);
    driver.fire();
    await flushMicrotasks();
  }
}

function makeClock(driver: ReturnType<typeof createFakeDriver>) {
  return createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
}

// A newly captured world needs a pacification garrison. With one frigate's
// credits in Commander's half-bank pacification budget, it queues one hull per
// evaluation. The recording adapter does not apply purchases, letting these
// transport tests observe cadence without depending on strategic army demand.
const dummySnapshot: Readonly<GalaxySnapshot> = {
  tick: 0,
  rngSeed: 0,
  era: 'armistice',
  factions: [
    {
      id: 'marshalate',
      name: SIDES.marshalate.name,
      color: SIDES.marshalate.color,
      // Exactly one affordable pacification hull in the half-bank budget.
      credits: frigateCost * 2,
      bankruptcy: { status: 'solvent', counter: 0 },
    },
  ],
  planets: [
    {
      id: 'planet-A',
      systemId: 'system-A',
      ownerId: 'marshalate',
      occupationResistance: occupationResistanceMax,
      production: { queue: [] },
      garrison: [],
      captureProgress: { factionId: null, progress: 0 },
      position: { x: 0, y: 0 },
    },
  ],
  fleets: [],
  hyperlanes: [],
  encounters: [],
  techState: {},
  victoryRule: 'eliminate',
};

// The bootstrap tests observe a real pacification purchase on the wire.
const AI_EMISSION_TYPE = 'queue-build';

type RecordedTick = {
  readonly tick: number;
  readonly galaxy: readonly RoutedGalaxyCommand[];
};

function recordingSim(): { adapter: SimAdapter; ticks: RecordedTick[] } {
  const ticks: RecordedTick[] = [];
  const adapter: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      ticks.push({ tick, galaxy: routed.galaxy.slice() });
    },
  };
  return { adapter, ticks };
}

describe('bootstrapSinglePlayerSession', () => {
  test('full SP round-trip: 2-peer Session advances its fixed clock with commander AI', async () => {
    // sessions.md — SP topology is 1 local human + 1 AI; both in-process.
    // The Scheduler does not know which is which. End-to-end:
    // session.start → clock fires → both peers' warmup + per-tick packets
    // flow through the gate → tick commits → notifyTickCommitted → AI
    // submits → next packet emits.
    const driver = createFakeDriver();
    const clock = makeClock(driver);
    const aiPeer = makeTestAiPeer({ cadenceK: 1, inputDelay: 2 });
    const { adapter, ticks } = recordingSim();
    const session = bootstrapSinglePlayerSession({
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      aiPeer,
      inputDelay: 2,
    });

    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 10);

    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // The AI's tick-0 emission (issued at cadence=1) appears in the
    // routed galaxy commands of the tick where its packet committed.
    // Packet for tick inputDelay carries commands stamped at tick 0.
    // The resisting dummy planet triggers a pacification `queue-build`.
    const tickAtInputDelay = ticks.find((t) => t.tick === 2);
    expect(tickAtInputDelay).toBeDefined();
    expect(tickAtInputDelay!.galaxy.map((c) => c.command.type)).toEqual([AI_EMISSION_TYPE]);
  });

  test('AI peer notifyTickCommitted fires exactly once per committed tick', async () => {
    // Tracks every onTickCommitted call on a CommanderAiDriver and asserts
    // a strict 1:1 match with sim commits, in order. We instantiate the
    // driver directly here (rather than the factory) so we can wrap its
    // `onTickCommitted` with a recorder before attach.
    const driver = createFakeDriver();
    const clock = makeClock(driver);

    const onTickCalls: number[] = [];
    const aiDriver = new CommanderAiDriver({
      factionId: 'marshalate',
      cadenceK: 1,
      rng: new RngStream('bootstrap-test-once'),
      perfectInfo: true,
    });
    const originalOnTick = aiDriver.onTickCommitted.bind(aiDriver);
    aiDriver.onTickCommitted = (tick, snap) => {
      onTickCalls.push(tick);
      originalOnTick(tick, snap);
    };
    // Hand-rolled AiPeer wiring: `createAiPeer` attaches the driver
    // itself (the factory inlines this), so we go through `@session/
    // aiPeer` directly to inject the wrapped driver.
    const aiPeer = createAiPeer(SP_AI_PEER_ID, aiDriver, { inputDelay: 2 });

    const { adapter, ticks } = recordingSim();
    const session = bootstrapSinglePlayerSession({
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      aiPeer,
      inputDelay: 2,
    });

    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 6);

    expect(onTickCalls).toEqual(ticks.map((t) => t.tick));
    expect(onTickCalls).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('commander driver emits at the expected cadenceK=5', async () => {
    const driver = createFakeDriver();
    const clock = makeClock(driver);
    const aiPeer = makeTestAiPeer({ cadenceK: 5, inputDelay: 2 });
    const { adapter, ticks } = recordingSim();
    const session = bootstrapSinglePlayerSession({
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      aiPeer,
      inputDelay: 2,
    });

    session.start();
    await flushMicrotasks();
    clock.start();
    // Need enough ticks that at least the K=5 cadence has emitted, and
    // the inputDelay window has flushed those packets.
    await tickFrames(driver, 20);

    // AI submits at ticks 0, 5, 10, 15 (within the 20-tick run; tick 20
    // wouldn't have time to commit since its packet is in the next tick
    // window). Each lands in the committed tick at submit_tick + inputDelay.
    // inputDelay=2 → AI commits visible at ticks 2, 7, 12, 17, each with
    // a real pacification `queue-build` for the resisting dummy planet.
    const aiCommits = ticks.filter((t) =>
      t.galaxy.some((c) => c.command.type === AI_EMISSION_TYPE),
    );
    expect(aiCommits.map((t) => t.tick)).toEqual([2, 7, 12, 17]);
  });

  test('peer set has the documented SP ids in [local, ai] order', () => {
    // Stable peer ids matter for the Scheduler's flatten order — see the
    // comment in bootstrap.ts. This test pins the contract.
    expect(SP_LOCAL_PEER_ID).toBe('local-human');
    expect(SP_AI_PEER_ID).toBe('ai');
  });

  test('rejects an aiPeer whose id does not match SP_AI_PEER_ID', () => {
    const clock = makeClock(createFakeDriver());
    const aiPeer = createCommanderAiPeer({
      peerId: 'not-the-sp-id',
      factionId: 'marshalate',
      cadenceK: 1,
      rng: new RngStream('mismatched-id'),
      perfectInfo: true,
      inputDelay: 2,
    });
    expect(() =>
      bootstrapSinglePlayerSession({
        clock,
        sim: recordingSim().adapter,
        getSnapshot: () => dummySnapshot,
        aiPeer,
        inputDelay: 2,
      }),
    ).toThrow(/aiPeer.id must be '/);
  });

  test('two SP runs with the same setup produce identical AI command stream', async () => {
    // Two runs of the same RNG-seeded SP Session produce the identical
    // command stream from the AI peer. The commander driver body is a
    // pure function of (tick, snapshot) per sessions.md + ai.md. This
    // test verifies the WHOLE pipeline (encode + loopback + gate +
    // commit + notify) does not introduce hidden non-determinism.
    const runOnce = async (): Promise<RecordedTick[]> => {
      const driver = createFakeDriver();
      const clock = makeClock(driver);
      const aiPeer = makeTestAiPeer({
        cadenceK: 3,
        inputDelay: 2,
        rngLabel: 'two-runs-identity',
      });
      const { adapter, ticks } = recordingSim();
      const session = bootstrapSinglePlayerSession({
        clock,
        sim: adapter,
        getSnapshot: () => dummySnapshot,
        aiPeer,
        inputDelay: 2,
      });
      session.start();
      await flushMicrotasks();
      clock.start();
      await tickFrames(driver, 30);
      session.stop();
      return ticks;
    };

    const run1 = await runOnce();
    const run2 = await runOnce();
    // Same length, same ticks committed.
    expect(run1.map((t) => t.tick)).toEqual(run2.map((t) => t.tick));
    // Same commands at each tick (AI emits at the same cadence with the
    // same payload for the same snapshot).
    expect(run1.map((t) => t.galaxy.map((c) => c.command.type))).toEqual(
      run2.map((t) => t.galaxy.map((c) => c.command.type)),
    );
    // Stamps line up byte-for-byte (issuedAtTick + targetTick + payload).
    expect(run1.map((t) => t.galaxy)).toEqual(run2.map((t) => t.galaxy));
  });
});

// Regression test for a deadlock of pause and unpause:
//
//   - bar.onSelect(0) → Session.submit(time-control(pause))
//   - reducer commits → appliedTimeMultiplier=0 → clock.setMultiplier(0)
//   - clock paused → simCb never fires → broadcast() never runs
//   - bar.onSelect(1) → Session.submit(time-control(normal)) queues
//   - …no clock fire ever drains the queue → deadlock
//
// The clock doesn't halt simCb at multiplier=0 (galaxy-commands.md) — it
// paces at base rate, so the gate keeps draining `localPending`. The
// "pause" effect lives in the galaxy reducer, which skips every
// time-stepping pass when its tracked timeMultiplier is 0. SP and MP
// behave identically; no per-topology bypass.
//
// What this test pins (using a no-op SimAdapter that stands in for
// the galaxy reducer): a `time-control` command submitted at any
// time round-trips through the gate within inputDelay ticks. The
// canonical commit cadence is unchanged whether the producer is
// "paused" or running.
describe('bootstrapSinglePlayerSession — pause/unpause via Session does not deadlock', () => {
  // Map the four player-facing multipliers to their wire-payload
  // mode strings (mirror of main.ts's `multiplierToMode`). Kept
  // inline so this test owns its assertion surface end-to-end and
  // doesn't depend on main.ts wiring.
  const multiplierToMode = (m: SpeedMultiplier): TimeControlMode => {
    if (m === 0) return 'pause';
    if (m === 1) return '1x';
    if (m === 2) return '2x';
    if (m === 4) return '4x';
    throw new Error(`unsupported multiplier ${m}`);
  };

  test('time-control command submitted while sim-paused commits within inputDelay ticks', async () => {
    // Pause is a matter of the reducer: the clock paces simCb at base
    // rate even when the tracked sim multiplier is 0. So a time-control
    // command submitted "during pause" reaches the gate at the same
    // cadence as any other command — there is no gate-starvation. This
    // test stands the SimAdapter in for the galaxy reducer (just
    // records ticks + observed time-control commits) so we can pin the
    // gate-level contract independent of the reducer's pause branch.
    const driver = createFakeDriver();
    const clock = makeClock(driver);

    // Recording adapter: track every committed time-control payload
    // and the tick it landed on. We don't simulate the reducer's
    // pause branch here — `tick.test.ts` covers that surface
    // directly. What we want to pin is "Session.submit during a
    // notional pause still reaches the gate."
    const observed: Array<{ tick: number; mode: string }> = [];
    const ticks: number[] = [];
    const adapter: SimAdapter = {
      onTick(tick, routed) {
        ticks.push(tick);
        for (const rc of routed.galaxy) {
          if (rc.command.type === 'time-control') {
            observed.push({
              tick,
              mode: (rc.command.payload as { mode: TimeControlMode }).mode,
            });
          }
        }
      },
    };

    const session = bootstrapSinglePlayerSession({
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      aiPeer: makeTestAiPeer({
        cadenceK: 1,
        inputDelay: 2,
        rngLabel: 'pause-unpause-once',
      }),
      inputDelay: 2,
    });

    // Mirror of main.ts's submitTimeControl: pure Session.submit, no
    // local clock bypass (the clock keeps pacing the gate at base rate
    // regardless of multiplier).
    const submitTimeControl = (m: SpeedMultiplier): void => {
      session.submit({
        scope: { kind: 'galaxy' },
        type: 'time-control',
        payload: { mode: multiplierToMode(m) },
      });
    };

    session.start();
    await flushMicrotasks();
    clock.start();

    // Baseline: a few frames before any pause noise.
    await tickFrames(driver, 5);
    const ticksBeforePause = ticks.length;
    expect(ticksBeforePause).toBeGreaterThan(0);

    // Submit pause. With the new contract the clock is unaffected
    // (it's the reducer that would no-op on pause, but our adapter
    // doesn't model that — gate cadence is what we're verifying).
    submitTimeControl(0);
    await tickFrames(driver, 5);

    // The pause command must have reached the gate within
    // inputDelay (=2) ticks of its submit. A clock that stops on
    // multiplier=0 would never commit it (no broadcast → command stuck
    // in localPending).
    const pauseObserved = observed.some((o) => o.mode === 'pause');
    expect(pauseObserved).toBe(true);

    // Submit unpause. Same expectation: it commits within the
    // following inputDelay ticks.
    const observedBeforeUnpause = observed.length;
    submitTimeControl(1);
    await tickFrames(driver, 5);

    const unpauseObserved = observed.slice(observedBeforeUnpause).some((o) => o.mode === '1x');
    expect(unpauseObserved).toBe(true);

    session.stop();
  });

  test('repeated pause/unpause cycles all round-trip through the gate', async () => {
    // Catch a subtler regression where the first cycle works but
    // subsequent ones leak state (e.g. stuck queue entry, scheduler
    // counter desync). Three full cycles confirm the gate cadence is
    // stable across multiplier transitions.
    const driver = createFakeDriver();
    const clock = makeClock(driver);

    const observed: string[] = [];
    const adapter: SimAdapter = {
      onTick(_tick, routed) {
        for (const rc of routed.galaxy) {
          if (rc.command.type === 'time-control') {
            observed.push((rc.command.payload as { mode: TimeControlMode }).mode);
          }
        }
      },
    };

    const session = bootstrapSinglePlayerSession({
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      aiPeer: makeTestAiPeer({
        cadenceK: 1,
        inputDelay: 2,
        rngLabel: 'pause-unpause-cycles',
      }),
      inputDelay: 2,
    });

    const submitTimeControl = (m: SpeedMultiplier): void => {
      session.submit({
        scope: { kind: 'galaxy' },
        type: 'time-control',
        payload: { mode: multiplierToMode(m) },
      });
    };

    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);

    for (let cycle = 0; cycle < 3; cycle++) {
      const beforeCycle = observed.length;

      submitTimeControl(0);
      await tickFrames(driver, 5);
      submitTimeControl(1);
      await tickFrames(driver, 5);

      const cycleObserved = observed.slice(beforeCycle);
      expect(cycleObserved).toContain('pause');
      expect(cycleObserved).toContain('1x');
    }

    session.stop();
  });
});
