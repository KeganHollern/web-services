/// <reference lib="webworker" />
//
// Background keep-alive ticker for the MP sim loop.
//
// Browsers pause `requestAnimationFrame` (and clamp main-thread timers to ~1 Hz)
// in a backgrounded tab. A Web Worker's `setInterval` is NOT subject to that
// throttling, so this worker posts a bare message every ~dtMs while the host
// tab is hidden. The main thread (keepAliveScheduler.ts) treats each message as
// a frame and runs the clock's pending frame callback, keeping the lockstep
// broadcast alive so the remote peer doesn't stall.
//
// Determinism note: this carries NO sim state and NO timestamps — it only nudges
// the main thread to run a frame. The clock derives tick count from its own
// accumulator + `performance.now()`, exactly as it does under rAF.

const ctx = self as unknown as DedicatedWorkerGlobalScope;

// ~30 Hz. Matches SIM_TICK_HZ closely enough; the clock's accumulator absorbs
// any jitter and its MAX_FRAME_MS cap bounds a slow worse case to slow-motion
// rather than a tick burst.
const TICK_MS = 16;

let intervalId: ReturnType<typeof setInterval> | undefined;

ctx.onmessage = (e: MessageEvent): void => {
  if (e.data === 'start') {
    if (intervalId === undefined) {
      intervalId = setInterval(() => ctx.postMessage(0), TICK_MS);
    }
  } else if (e.data === 'stop') {
    if (intervalId !== undefined) {
      clearInterval(intervalId);
      intervalId = undefined;
    }
  }
};
