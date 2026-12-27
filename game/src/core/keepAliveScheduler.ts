// Adaptive frame scheduler for the sim clock.
//
// The clock (clock.ts) re-invokes its `frame()` once per scheduled tick via the
// injected `schedule(cb)`. The browser default has always been
// `requestAnimationFrame`, which the browser PAUSES ENTIRELY in a backgrounded
// tab. In multiplayer that's fatal: the host's `frame()` stops firing, so its
// per-tick lockstep broadcast stops, and the remote peer's gate stalls — the
// other player sees a frozen / laggy game (see main.ts visibilitychange wiring).
//
// This scheduler keeps the loop alive while hidden by handing the driving role
// to a Web Worker ticker (worker timers aren't throttled like rAF). It drives
// from rAF while the tab is VISIBLE (vsync-aligned, idle worker) and from the
// worker while HIDDEN. The clock's `frame()` still early-returns on `!running`,
// so single-player — which stops the clock on hide — naturally lets the
// worker-driven frame bail; only MP keeps `running` true while hidden.
//
// All real-time/DOM access is injectable so the scheduling logic is unit-tested
// in Node (mirrors how clock.ts tests its `browserDeps`). The real Web Worker
// lives in workerTicker.ts (imported only by the app entry) so neither Node test
// runs nor Vite's worker transform ever touch a `new Worker(...)`.

export type Ticker = {
  // Begin posting ticks (each invokes the scheduler's `onTick`).
  start: () => void;
  // Stop posting ticks.
  stop: () => void;
  // Tear down the underlying worker/timer.
  dispose: () => void;
};

export type KeepAliveSchedulerDeps = {
  // One-shot "run this next frame" — the browser default is rAF.
  requestFrame: (cb: () => void) => void;
  // Is the document currently backgrounded?
  isHidden: () => boolean;
  // Subscribe to visibility changes; returns an unsubscribe.
  addVisibilityListener: (cb: () => void) => () => void;
  // Build the background ticker. `onTick` fires once per worker message.
  createTicker: (onTick: () => void) => Ticker;
};

export type FrameScheduler = {
  schedule: (cb: () => void) => void;
  dispose: () => void;
};

// --- Browser defaults (lazy: globals are touched only when invoked, so this
// module is safe to import under Node/Vitest where the fakes are injected). ---

const browserRequestFrame = (cb: () => void): void => {
  requestAnimationFrame(() => cb());
};

const browserIsHidden = (): boolean => typeof document !== 'undefined' && document.hidden;

const browserAddVisibilityListener = (cb: () => void): (() => void) => {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', cb);
  return () => document.removeEventListener('visibilitychange', cb);
};

// Default ticker is a no-op: keep-alive only engages when the app injects a real
// worker-backed ticker (workerTicker.ts). Without it the scheduler degrades to
// plain rAF — i.e. the game pauses while the tab is hidden.
const noopTicker = (): Ticker => ({
  start: () => {},
  stop: () => {},
  dispose: () => {},
});

export function createKeepAliveScheduler(
  deps: Partial<KeepAliveSchedulerDeps> = {},
): FrameScheduler {
  const requestFrame = deps.requestFrame ?? browserRequestFrame;
  const isHidden = deps.isHidden ?? browserIsHidden;
  const addVisibilityListener = deps.addVisibilityListener ?? browserAddVisibilityListener;
  const createTicker = deps.createTicker ?? noopTicker;

  // Single self-healing slot for the next frame callback. Both rAF and the
  // worker race to consume it; the null check makes a stale paused-rAF callback
  // (queued just before the tab hid) idempotent.
  let pending: (() => void) | null = null;
  let hidden = isHidden();

  const tryRun = (): void => {
    const cb = pending;
    if (cb) {
      pending = null;
      cb();
    }
  };

  // The worker drives frames ONLY while hidden; ignore any stray foreground tick
  // (the worker is stopped in the foreground, but guard defensively).
  const ticker = createTicker(() => {
    if (hidden) tryRun();
  });

  // If we somehow boot already-hidden, spin the worker so a running clock keeps
  // ticking from the first frame.
  if (hidden) ticker.start();

  const removeListener = addVisibilityListener(() => {
    const wasHidden = hidden;
    hidden = isHidden();
    if (wasHidden === hidden) return;
    if (hidden) {
      // Backgrounded: rAF is about to pause, so the worker takes over driving.
      // The frame queued by the last `schedule()` is still in `pending`; the
      // worker's next tick consumes it.
      ticker.start();
    } else {
      // Foregrounded: idle the worker and re-arm rAF for any frame the worker
      // was mid-cycle on, so the loop resumes without waiting on a worker tick.
      ticker.stop();
      if (pending) requestFrame(tryRun);
    }
  });

  return {
    schedule(cb) {
      pending = cb;
      // While visible, rAF consumes `pending`. While hidden, rAF is paused, so
      // the worker's next tick consumes it instead — don't arm rAF (it would
      // just sit paused and fire a redundant, idempotent `tryRun` on resume).
      if (!hidden) requestFrame(tryRun);
    },
    dispose() {
      removeListener();
      ticker.stop();
      ticker.dispose();
      pending = null;
    },
  };
}
