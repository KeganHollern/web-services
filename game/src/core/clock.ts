// Canonical fixed-step sim loop for galaxy and battle, at 30 Hz for both.
//
// One sim-tick rate constant — SIM_TICK_HZ — is the single source of truth.
// There is no separate galaxy/battle tick rate. The constructor accepts a
// tick-rate parameter so tests can run a clock at a different rate; runtime
// code creates one canonical clock at SIM_TICK_HZ.
//
// Determinism contract:
//   - The sim callback receives a monotonic integer `simTick`, never a delta
//     and never wall-clock time. Sim code derives everything from tick count.
//   - The fixed sim step (1 / tickHz) is constant. Speed multipliers scale
//     the wall-clock delta fed into the accumulator — at 4× we run four
//     times as many fixed-size steps per wall-clock second, we do not enlarge
//     the step. Enlarging the step would diverge floating-point arithmetic
//     across multipliers and break replay.
//   - `multiplier = 0` is "sim paused" but **the clock keeps pacing simCb at
//     base rate** (1× equivalent). Pause is a reducer-level concept per
//     `docs/galaxy-commands.md`: the reducer reads the current multiplier and
//     skips every time-stepping pass when 0, while the Session's gate keeps
//     advancing on simCb fires. Halting simCb at the clock would starve the
//     lockstep gate — the unpause command needs simCb to fire so its
//     broadcast() can drain `localPending`. Render still runs regardless of
//     multiplier; `stop()` halts the rAF loop entirely (used by the
//     visibilitychange handler) and is distinct from any multiplier value.
//   - `step()` injects exactly one sim tick out-of-band (currentTick++ +
//     simCb fire). Designed for the lil-gui debug panel's "step one tick"
//     button. (Paused also fires simCb at base rate.) The accumulator is
//     untouched.

export const SIM_TICK_HZ = 30;

const MAX_FRAME_MS = 250;

export type SimCallback = (simTick: number) => void;
export type RenderCallback = () => void;

// 0.2× is a slow-motion debug aid for visually tracking projectile travel
// and hit resolution; sim ticks fire 5× less often per wall-clock second
// but each tick is still the canonical fixed `dtMs` step, so the determinism
// contract is preserved (multiplier scales pacing, not the step size).
export type SpeedMultiplier = 0 | 0.2 | 1 | 2 | 4;

export type ClockDeps = {
  now: () => number;
  schedule: (cb: () => void) => void;
};

export type ClockOptions = Partial<ClockDeps> & {
  tickHz?: number;
};

export type Clock = {
  setSimCallback(cb: SimCallback | null): void;
  setRenderCallback(cb: RenderCallback | null): void;
  start(): void;
  stop(): void;
  isRunning(): boolean;
  setMultiplier(m: SpeedMultiplier): void;
  getMultiplier(): SpeedMultiplier;
  getTick(): number;
  // Out-of-band single sim tick. Fires `simCb(currentTick)` exactly once
  // and increments `currentTick`. Intended for the dev debug panel's
  // "step one tick" button while the sim is paused.
  step(): void;
};

// The clock is the boundary between wall-clock time and the deterministic
// integer tick counter. These two lines are the *only* place core/ touches
// real time — tests inject a fake `ClockDeps`, and sim callbacks receive the
// tick number, never a delta. The eslint-disable comments make the exception
// audible at the source.
const browserDeps: ClockDeps = {
  // eslint-disable-next-line no-restricted-properties, no-restricted-globals
  now: () => performance.now(),
  schedule: (cb) => {
    requestAnimationFrame(() => cb());
  },
};

export function createClock(options: ClockOptions = {}): Clock {
  const tickHz = options.tickHz ?? SIM_TICK_HZ;
  const dtMs = 1000 / tickHz;
  const now = options.now ?? browserDeps.now;
  const schedule = options.schedule ?? browserDeps.schedule;

  let running = false;
  let lastTime = 0;
  let accumulator = 0;
  let multiplier: SpeedMultiplier = 1;
  let currentTick = 0;
  let simCb: SimCallback | null = null;
  let renderCb: RenderCallback | null = null;

  const frame = (): void => {
    if (!running) return;
    const t = now();
    let frameMs = t - lastTime;
    lastTime = t;
    if (frameMs > MAX_FRAME_MS) frameMs = MAX_FRAME_MS;
    // multiplier=0 paces simCb at base rate (1× equivalent) so the
    // lockstep gate keeps advancing while the reducer is paused
    // (galaxy-commands.md). 0.2 / 1 / 2 / 4 retain their direct-scaling
    // semantics.
    const pacingMultiplier = multiplier === 0 ? 1 : multiplier;
    accumulator += frameMs * pacingMultiplier;
    while (accumulator >= dtMs) {
      simCb?.(currentTick);
      currentTick++;
      accumulator -= dtMs;
    }
    renderCb?.();
    schedule(frame);
  };

  return {
    setSimCallback(cb) {
      simCb = cb;
    },
    setRenderCallback(cb) {
      renderCb = cb;
    },
    start() {
      if (running) return;
      running = true;
      lastTime = now();
      accumulator = 0;
      schedule(frame);
    },
    stop() {
      running = false;
    },
    isRunning() {
      return running;
    },
    setMultiplier(m) {
      multiplier = m;
    },
    getMultiplier() {
      return multiplier;
    },
    getTick() {
      return currentTick;
    },
    step() {
      simCb?.(currentTick);
      currentTick++;
    },
  };
}
