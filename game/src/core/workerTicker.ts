// Real Web Worker ticker for the keep-alive scheduler (keepAliveScheduler.ts).
//
// Kept in its own module — imported ONLY by the app entry (main.ts) — so the
// `new Worker(new URL(...))` Vite worker pattern never reaches the Node test
// runner or Vite's worker transform via a test import. keepAliveScheduler.ts
// stays Worker-free and fully unit-testable; the scheduler takes this in as its
// injected `createTicker`.

import type { Ticker } from './keepAliveScheduler';

// Build a worker-backed ticker. `onTick` fires once per worker message.
// `typeof Worker` guards environments without the constructor (Node/Vitest),
// where this falls back to a no-op — the scheduler then degrades to plain rAF.
export function createWorkerTicker(onTick: () => void): Ticker {
  if (typeof Worker === 'undefined') {
    return { start: () => {}, stop: () => {}, dispose: () => {} };
  }
  const worker = new Worker(new URL('./tickWorker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (): void => onTick();
  return {
    start: () => worker.postMessage('start'),
    stop: () => worker.postMessage('stop'),
    dispose: () => worker.terminate(),
  };
}
