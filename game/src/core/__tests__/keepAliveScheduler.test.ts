import { describe, expect, test } from 'vitest';
import { createKeepAliveScheduler, type Ticker } from '../keepAliveScheduler';

// A fake harness owning visibility, the rAF queue, the visibility listeners, and
// the worker ticker — so we exercise the rAF↔worker swap without a real DOM or
// Worker (mirrors clock.test.ts's fake driver). `hidden` starts false unless set.
function createHarness(initialHidden = false) {
  let hidden = initialHidden;
  const rafQueue: Array<() => void> = [];
  const visibilityListeners: Array<() => void> = [];

  let tickerOnTick: (() => void) | null = null;
  let tickerRunning = false;
  let tickerDisposed = false;

  const ticker: Ticker = {
    start: () => {
      tickerRunning = true;
    },
    stop: () => {
      tickerRunning = false;
    },
    dispose: () => {
      tickerDisposed = true;
    },
  };

  const scheduler = createKeepAliveScheduler({
    requestFrame: (cb) => {
      rafQueue.push(cb);
    },
    isHidden: () => hidden,
    addVisibilityListener: (cb) => {
      visibilityListeners.push(cb);
      return () => {
        const i = visibilityListeners.indexOf(cb);
        if (i >= 0) visibilityListeners.splice(i, 1);
      };
    },
    createTicker: (onTick) => {
      tickerOnTick = onTick;
      return ticker;
    },
  });

  return {
    scheduler,
    // Number of rAF callbacks currently queued.
    rafCount: () => rafQueue.length,
    // Fire (and drain) the oldest queued rAF callback, like the browser would.
    fireRaf() {
      const cb = rafQueue.shift();
      cb?.();
    },
    // Simulate a worker tick (only meaningful while hidden + started).
    fireWorker() {
      tickerOnTick?.();
    },
    // Flip visibility and notify listeners, like a visibilitychange event.
    setHidden(next: boolean) {
      hidden = next;
      for (const cb of [...visibilityListeners]) cb();
    },
    isTickerRunning: () => tickerRunning,
    isTickerDisposed: () => tickerDisposed,
    listenerCount: () => visibilityListeners.length,
  };
}

describe('keepAliveScheduler', () => {
  test('while visible, frames are driven by requestAnimationFrame', () => {
    const h = createHarness();
    let runs = 0;
    const tick = (): void => {
      runs++;
    };

    h.scheduler.schedule(tick);
    expect(h.rafCount()).toBe(1); // armed rAF, not the worker
    expect(h.isTickerRunning()).toBe(false);

    h.fireRaf();
    expect(runs).toBe(1);
  });

  test('a worker tick does NOT run a frame while visible', () => {
    const h = createHarness();
    let runs = 0;
    h.scheduler.schedule(() => {
      runs++;
    });

    h.fireWorker(); // stray foreground tick — ignored
    expect(runs).toBe(0);
    expect(h.rafCount()).toBe(1); // still waiting on rAF
  });

  test('while hidden, frames are driven by the worker, not rAF', () => {
    const h = createHarness();
    // Become hidden: starts the worker, does not arm rAF.
    h.setHidden(true);
    expect(h.isTickerRunning()).toBe(true);

    let runs = 0;
    h.scheduler.schedule(() => {
      runs++;
    });
    expect(h.rafCount()).toBe(0); // rAF is paused in background — don't arm it

    h.fireWorker();
    expect(runs).toBe(1);
  });

  test('hide→show idles the worker and re-arms rAF for a pending frame', () => {
    const h = createHarness();
    h.setHidden(true);

    // A frame is scheduled but not yet consumed (worker mid-cycle).
    let runs = 0;
    h.scheduler.schedule(() => {
      runs++;
    });
    expect(h.rafCount()).toBe(0);

    // Foreground again: worker idles, rAF re-armed for the waiting frame.
    h.setHidden(false);
    expect(h.isTickerRunning()).toBe(false);
    expect(h.rafCount()).toBe(1);

    h.fireRaf();
    expect(runs).toBe(1);
  });

  test('a stale paused-rAF callback firing on resume is idempotent', () => {
    const h = createHarness();

    // Visible schedule arms rAF...
    let runs = 0;
    h.scheduler.schedule(() => {
      runs++;
    });
    expect(h.rafCount()).toBe(1);

    // ...then the tab hides before that rAF fired. The worker consumes pending.
    h.setHidden(true);
    h.fireWorker();
    expect(runs).toBe(1);

    // Now the stale rAF (queued pre-hide) finally fires on resume — pending is
    // already null, so it must be a no-op, not a double-run.
    h.fireRaf();
    expect(runs).toBe(1);
  });

  test('a typical visible loop re-arms rAF each frame', () => {
    const h = createHarness();
    let runs = 0;
    const loop = (): void => {
      runs++;
      h.scheduler.schedule(loop); // the clock's frame callback re-schedules itself
    };

    h.scheduler.schedule(loop);
    h.fireRaf();
    h.fireRaf();
    h.fireRaf();
    expect(runs).toBe(3);
  });

  test('booting already-hidden starts the worker immediately', () => {
    const h = createHarness(true);
    expect(h.isTickerRunning()).toBe(true);
  });

  test('dispose removes the listener and tears down the ticker', () => {
    const h = createHarness();
    expect(h.listenerCount()).toBe(1);

    h.scheduler.dispose();
    expect(h.listenerCount()).toBe(0);
    expect(h.isTickerRunning()).toBe(false);
    expect(h.isTickerDisposed()).toBe(true);
  });
});
