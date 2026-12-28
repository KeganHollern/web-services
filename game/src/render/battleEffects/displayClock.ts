// The time everything short-lived in a battle is drawn at, in simulation ticks.
//
// The simulation moves in steps, 30 a second at normal speed. This clock runs
// smoothly between the steps, up to one step behind. It stops with the simulation, runs faster
// with it, and never feeds anything back. A battle that wasn't on screen for a
// while continues at its current tick, so what happened meanwhile looks as old as
// it is.

const NORMAL_TICKS_PER_MS = 30 / 1000;
/** A longer pause between two frames means the battle was out of view. */
const GAP_MS = 400;
/** How fast the measured speed follows a change, per millisecond. */
const FOLLOW = 1 / 150;

export type DisplayClock = {
  /** Call once a frame with the battle's current tick. Returns the time to draw. */
  advance(tick: number): number;
  /** Speed of the simulation: 1 is normal, 4 is the fastest. */
  speed(): number;
};

export function createDisplayClock(now: () => number = () => performance.now()): DisplayClock {
  let last = -Infinity;
  let lastTick = 0;
  let shown = 0;
  let rate = NORMAL_TICKS_PER_MS;

  return {
    advance(tick) {
      const t = now();
      const ms = t - last;
      last = t;
      const steps = tick - lastTick;
      lastTick = tick;
      if (!(ms < GAP_MS) || steps < 0) {
        shown = tick;
        return shown;
      }
      if (ms > 0) rate += (steps / ms - rate) * Math.min(1, ms * FOLLOW);
      // Never ahead of the simulation. While it stands still, wait at its tick.
      const behind = Math.max(1, steps);
      shown = Math.min(tick, Math.max(shown + rate * ms, tick - behind));
      return shown;
    },
    speed: () => rate / NORMAL_TICKS_PER_MS,
  };
}
