import { describe, expect, test } from 'vitest';
import { createClock, SIM_TICK_HZ } from '../clock';

const SIM_DT_MS = 1000 / SIM_TICK_HZ;

// A fake driver: lets the test own virtual time and the frame queue, so we
// can exercise the accumulator without real timers.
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
    hasPending() {
      return pending !== null;
    },
    setNow(t: number) {
      now = t;
    },
  };
}

// Step the clock by `frames` frames each `frameMs` long. Using a uniform
// per-frame advance keeps accumulator arithmetic exact across multipliers.
function runFrames(
  driver: ReturnType<typeof createFakeDriver>,
  frames: number,
  frameMs: number,
): void {
  for (let i = 0; i < frames; i++) {
    driver.advance(frameMs);
    driver.fire();
  }
}

describe('clock', () => {
  test('SIM_TICK_HZ matches the architecture-mandated 30Hz', () => {
    expect(SIM_TICK_HZ).toBe(30);
  });

  test('accumulator advances sim N times across a simulated wall-clock window at 1×', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    let renderCalls = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.setRenderCallback(() => {
      renderCalls++;
    });

    clock.start();

    // 30 frames each one sim period long → exactly 30 sim ticks across
    // exactly 1 second of simulated wall time at the default 1× multiplier.
    const FRAMES = 30;
    for (let i = 0; i < FRAMES; i++) {
      driver.advance(SIM_DT_MS);
      driver.fire();
    }

    expect(simTicks).toBe(FRAMES);
    expect(renderCalls).toBe(FRAMES);
  });

  test('sim callback receives a monotonic integer tick number, never a delta', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    const ticks: number[] = [];
    clock.setSimCallback((t) => ticks.push(t));
    clock.start();

    // Irregular frame cadence — tick numbering must still be monotonic 0,1,2,…
    for (const f of [50, 12, 80, 5, 33]) {
      driver.advance(f);
      driver.fire();
    }

    expect(ticks.length).toBeGreaterThan(0);
    for (let i = 0; i < ticks.length; i++) {
      expect(Number.isInteger(ticks[i])).toBe(true);
      expect(ticks[i]).toBe(i);
    }
  });

  test('one slow frame catches the sim up via multiple sub-steps', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    // A single frame spanning ~3.5 sim periods should fire 3 sim ticks
    // and leave the rest in the accumulator for the next frame.
    driver.advance(SIM_DT_MS * 3.5);
    driver.fire();

    expect(simTicks).toBe(3);
  });

  test('stop halts further frames and sim ticks', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    driver.advance(100);
    driver.fire();
    const after = simTicks;

    clock.stop();
    driver.advance(500);
    driver.fire(); // queued callback bails because !running

    expect(simTicks).toBe(after);
    expect(driver.hasPending()).toBe(false);
    expect(clock.isRunning()).toBe(false);
  });

  test('a huge frame gap is clamped so the sim cannot spiral', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    // Simulate the tab being backgrounded for 60s. Without a clamp this
    // would fire ~1800 sim ticks in one frame.
    driver.advance(60_000);
    driver.fire();

    // 250ms / SIM_DT_MS == 7.5 → 7 ticks, never 1800.
    expect(simTicks).toBeLessThan(20);
    expect(simTicks).toBe(Math.floor(250 / SIM_DT_MS));
  });

  test('stop then start does not replay wall-clock time elapsed while stopped', () => {
    // Stand-in for the visibilitychange-pause case: tab is hidden for 30s,
    // then visible. On resume the sim must not fire a burst of ticks for the
    // background interval — lastTime resets and the accumulator is empty.
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });

    clock.start();
    driver.advance(SIM_DT_MS);
    driver.fire();
    expect(simTicks).toBe(1);

    clock.stop();
    driver.fire(); // drain the frame queued by the previous frame; bails on !running
    expect(driver.hasPending()).toBe(false);

    driver.advance(30_000); // 30s of "tab was hidden" wall time

    clock.start(); // visibilitychange→visible: resets lastTime + accumulator
    const ticksAtResume = simTicks;
    driver.advance(100); // ~3 sim periods of foreground time
    driver.fire();

    // Without the reset, the first frame after resume would see frameMs ≈ 30s
    // (clamped to MAX_FRAME_MS=250 → ~7 ticks). With the reset, we see only
    // the 100ms we actually spent foreground.
    const ticksAfterResume = simTicks - ticksAtResume;
    expect(ticksAfterResume).toBeLessThanOrEqual(4);
    expect(ticksAfterResume).toBeGreaterThanOrEqual(2);
  });

  test('start is idempotent while running', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    clock.start();
    expect(clock.isRunning()).toBe(true);
    expect(driver.hasPending()).toBe(true);

    clock.start(); // second call is a no-op; must not double-schedule
    driver.fire(); // drain the one queued frame
    expect(driver.hasPending()).toBe(true); // re-scheduled by frame, not by start
  });

  test('default multiplier is 1× and getMultiplier reports it', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);
    expect(clock.getMultiplier()).toBe(1);
  });

  test('multiplier=0 paces simCb at base rate so the lockstep gate keeps advancing', () => {
    // galaxy-commands.md: the clock does NOT halt simCb at
    // multiplier=0; it paces at 1× equivalent so the Session's
    // broadcast/tryAdvance loop keeps draining `localPending`. The
    // "pause" effect lives in the galaxy reducer (tick.ts), which skips
    // every time-stepping pass when its tracked timeMultiplier is 0. A
    // clock that halted simCb at multiplier=0 would starve the gate:
    // the unpause command queued in localPending would never reach the
    // wire.
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    let renderCalls = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.setRenderCallback(() => {
      renderCalls++;
    });

    clock.start();
    clock.setMultiplier(0);

    // SIM_TICK_HZ frames × SIM_DT_MS each = 1s at base rate → SIM_TICK_HZ
    // simCb fires (same count as multiplier=1; multiplier=0 paces
    // identically at the clock level, the reducer is what no-ops).
    for (let i = 0; i < SIM_TICK_HZ; i++) {
      driver.advance(SIM_DT_MS);
      driver.fire();
    }

    expect(simTicks).toBe(SIM_TICK_HZ);
    expect(renderCalls).toBe(SIM_TICK_HZ);
    expect(clock.getTick()).toBe(SIM_TICK_HZ);
  });

  test('1× multiplier produces tickHz ticks across tickHz frames of dt each', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    // SIM_TICK_HZ frames × SIM_DT_MS each = 1s at 1× → SIM_TICK_HZ ticks.
    runFrames(driver, SIM_TICK_HZ, SIM_DT_MS);
    expect(simTicks).toBe(SIM_TICK_HZ);
  });

  test('2× multiplier produces 2× tick rate over the same wall window', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();
    clock.setMultiplier(2);

    runFrames(driver, SIM_TICK_HZ, SIM_DT_MS);
    expect(simTicks).toBe(SIM_TICK_HZ * 2);
  });

  test('4× multiplier produces 4× tick rate over the same wall window', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();
    clock.setMultiplier(4);

    runFrames(driver, SIM_TICK_HZ, SIM_DT_MS);
    expect(simTicks).toBe(SIM_TICK_HZ * 4);
  });

  test('tick numbers stay monotonic across pause / resume / multiplier changes', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    const ticks: number[] = [];
    clock.setSimCallback((t) => ticks.push(t));
    clock.start();

    // 1×: 5 ticks.
    for (let i = 0; i < 5; i++) {
      driver.advance(SIM_DT_MS);
      driver.fire();
    }
    // Pause: clock paces simCb at base rate (1× equivalent) so 10
    // frames produces 10 simCb fires. The reducer is what no-ops on
    // pause (galaxy-commands.md) — at the clock layer there is no halt.
    clock.setMultiplier(0);
    for (let i = 0; i < 10; i++) {
      driver.advance(SIM_DT_MS);
      driver.fire();
    }
    // Resume at 4×: 5 frames × SIM_DT_MS × 4 = 20 ticks.
    clock.setMultiplier(4);
    for (let i = 0; i < 5; i++) {
      driver.advance(SIM_DT_MS);
      driver.fire();
    }

    // Each tick number must equal its index — strict monotonic 0,1,2,...
    expect(ticks).toEqual(Array.from({ length: ticks.length }, (_, i) => i));
    expect(ticks.length).toBe(5 + 10 + 20);
    expect(clock.getTick()).toBe(35);
  });

  test('changing multiplier mid-frame does not retroactively replay accumulated time', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    // Build accumulator to ~half a sim period at 1×.
    driver.advance(SIM_DT_MS / 2);
    driver.fire();
    expect(simTicks).toBe(0);

    // Switch to 4×. The next frame's wall delta — not the past — is scaled.
    clock.setMultiplier(4);
    driver.advance(SIM_DT_MS / 2);
    driver.fire();

    // accumulator was ~0.5*dt, plus 0.5*dt*4 = 2*dt added → 2.5*dt → 2 ticks.
    expect(simTicks).toBe(2);
  });

  test('tickHz parameter lets a clock run at a non-default rate', () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: 10 });

    let simTicks = 0;
    clock.setSimCallback(() => {
      simTicks++;
    });
    clock.start();

    // At 10 Hz, dt = 100ms. 1s of frames → 10 ticks.
    for (let i = 0; i < 10; i++) {
      driver.advance(100);
      driver.fire();
    }
    expect(simTicks).toBe(10);
  });

  test('step() injects one sim tick out-of-band, distinct from clock-driven fires', () => {
    // The debug panel's "Step one tick" injects one sim tick
    // out-of-band. multiplier=0 does not halt simCb at the clock — it
    // paces at base rate so the Session gate keeps draining. step()
    // remains a distinct, accumulator-bypassing surface: it fires simCb
    // exactly once and increments currentTick once, regardless of any
    // accumulator state. We verify it by stopping the clock entirely
    // (no rAF frames firing), which is what isolates step()'s effect.
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);

    const ticks: number[] = [];
    clock.setSimCallback((t) => ticks.push(t));
    // Don't start the clock — step() must work independent of rAF.
    expect(clock.isRunning()).toBe(false);

    clock.step();
    expect(ticks).toEqual([0]);
    expect(clock.getTick()).toBe(1);

    clock.step();
    clock.step();
    expect(ticks).toEqual([0, 1, 2]);
    expect(clock.getTick()).toBe(3);

    // No rAF frames have fired (clock not started), so the only ticks
    // are the three out-of-band step() calls.
    expect(driver.hasPending()).toBe(false);
  });

  test('step() with no sim callback set is a no-op except for the counter', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);
    // No setSimCallback. step() should still increment currentTick
    // exactly once even when running concurrently with the rAF loop.
    clock.start();
    // Drain the queued first frame so it doesn't bias the counter.
    driver.fire();
    const tickBefore = clock.getTick();
    clock.step();
    expect(clock.getTick()).toBe(tickBefore + 1);
  });

  test('step() preserves monotonic tick numbering when interleaved with frames', () => {
    // The dev panel might step-step-resume; the resulting tick stream
    // must still be a strictly monotonic 0,1,2,... regardless of which
    // path produced each tick.
    //
    // Why 30 frames here and not e.g. 3: at SIM_DT_MS each, IEEE-754
    // rounding on `now += SIM_DT_MS` accumulates one ULP of subtraction
    // error per frame, so 3 frames in a row sometimes produces 2 ticks
    // not 3. SIM_TICK_HZ frames hits exactly 1000ms — no FP residue —
    // and the existing 1× / 2× / 4× tests use the same window.
    //
    // Setup: clock not started during the step()s so they don't race
    // with rAF fires (multiplier=0 paces simCb at base rate, so a
    // started clock would interleave its own ticks with the explicit
    // step() calls).
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);
    const ticks: number[] = [];
    clock.setSimCallback((t) => ticks.push(t));

    // Two out-of-band steps before the rAF loop runs.
    clock.step();
    clock.step();
    // Now start the clock at 1× and run a SIM_TICK_HZ window.
    clock.setMultiplier(1);
    clock.start();
    runFrames(driver, SIM_TICK_HZ, SIM_DT_MS);
    // One more step on top.
    clock.step();

    const expectedLen = 2 + SIM_TICK_HZ + 1;
    expect(ticks).toEqual(Array.from({ length: expectedLen }, (_, i) => i));
    expect(clock.getTick()).toBe(expectedLen);
  });

  test('default deps wire to performance.now and requestAnimationFrame', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const originalRaf = globalThis.requestAnimationFrame as
      | typeof requestAnimationFrame
      | undefined;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;

    try {
      const clock = createClock(); // no deps → uses browser defaults
      let renderCalls = 0;
      clock.setRenderCallback(() => {
        renderCalls++;
      });

      clock.start();
      expect(rafQueue.length).toBe(1);

      // Drain a frame; this calls performance.now() under the hood.
      rafQueue.shift()?.(performance.now());
      expect(renderCalls).toBe(1);
      expect(rafQueue.length).toBe(1);

      clock.stop();
    } finally {
      if (originalRaf) {
        globalThis.requestAnimationFrame = originalRaf;
      } else {
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      }
    }
  });
});
