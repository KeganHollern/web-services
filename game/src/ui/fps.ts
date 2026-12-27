// Sliding-window rate counter shared by the HUD's sim FPS and render FPS
// readouts.
//
// The counter is wall-clock based by design: FPS is a render-side perf
// metric, not a sim-affecting value, so reading wall time here does not
// violate the determinism contract (determinism.md — that contract applies
// to core/, galaxy/, battle/, session/, never to ui/).
//
// Usage from a render-loop callback:
//   const renderFps = createFpsAverager();
//   ...each frame:
//     renderFps.frame();        // count one frame at the current wall-clock
//     hud.setRenderFps(renderFps.value());
//
// For sim FPS the host samples `battleScene.getCurrentTick()` each render
// frame and feeds the delta into `addTicks` — the sim's own callback runs
// inside Session and we don't want a hook there just to count.

const DEFAULT_WINDOW_MS = 1000;

export type FpsAverager = {
  // Record one render frame at `now` (defaults to `performance.now()`).
  frame(now?: number): void;
  // Record `n` newly-completed sim ticks at `now`.
  addTicks(n: number, now?: number): void;
  // Current rate in events / second over the configured window. Returns 0
  // until the window has accumulated enough samples (one tick past `now`).
  value(now?: number): number;
  // Reset state — used when the host pauses and resumes (visibilitychange).
  reset(): void;
};

export type FpsAveragerOptions = {
  windowMs?: number;
  // Wall-clock source. Tests inject a fake; runtime uses performance.now.
  // The HUD layer is allowed to read wall-clock — it sits outside the sim
  // determinism boundary (see header).
  now?: () => number;
};

export function createFpsAverager(opts: FpsAveragerOptions = {}): FpsAverager {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const nowFn = opts.now ?? ((): number => performance.now());

  // Ring of (timestampMs, count) buckets. We trim the front whenever a new
  // sample lands, so the ring length stays O(framesPerWindow).
  const samples: { t: number; n: number }[] = [];

  const trim = (now: number): void => {
    const cutoff = now - windowMs;
    while (samples.length > 0 && samples[0]!.t < cutoff) samples.shift();
  };

  return {
    frame(now = nowFn()): void {
      samples.push({ t: now, n: 1 });
      trim(now);
    },
    addTicks(n: number, now = nowFn()): void {
      if (n <= 0) return;
      samples.push({ t: now, n });
      trim(now);
    },
    value(now = nowFn()): number {
      trim(now);
      if (samples.length === 0) return 0;
      let total = 0;
      for (const s of samples) total += s.n;
      // Divide by the actual elapsed span when shorter than the window —
      // otherwise the first second of measurements reads artificially low.
      const span = Math.max(1, now - samples[0]!.t);
      const seconds = span / 1000;
      return total / seconds;
    },
    reset(): void {
      samples.length = 0;
    },
  };
}
