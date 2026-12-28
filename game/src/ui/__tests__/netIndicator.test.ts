// @vitest-environment jsdom
//
// MP connection-quality pill (netIndicator.ts) — plain-DOM component, so
// jsdom covers it fully: state transitions (hidden / stalled / catching-up),
// the fire-count → wall-clock threshold conversion, the session-supplied
// lag threshold, the show/hide HYSTERESIS (no blinking on noisy lag), and
// idempotent dispose.

import { afterEach, describe, expect, test } from 'vitest';

import { LINK } from '@content/text/connection';
import type { SessionNetStats } from '@session/session';

import {
  createNetIndicator,
  SCORE_CAP_FRAMES,
  SHOW_SCORE_FRAMES,
  STALL_THRESHOLD_SECONDS,
  type NetIndicator,
} from '../netIndicator';

const TICK_HZ = 30;
const STALL_FIRES = Math.round(STALL_THRESHOLD_SECONDS * TICK_HZ);

function stats(partial: Partial<SessionNetStats>): SessionNetStats {
  return {
    stalledFires: 0,
    lagTicks: 0,
    lagThresholdTicks: 2,
    inputDelayTicks: 3,
    ...partial,
  };
}

function harness(): {
  indicator: NetIndicator;
  set(next: SessionNetStats): void;
  updates(n: number): void;
} {
  let current: SessionNetStats = stats({});
  const indicator = createNetIndicator({
    getStats: () => current,
    tickHz: TICK_HZ,
  });
  return {
    indicator,
    set(next) {
      current = next;
    },
    updates(n) {
      for (let i = 0; i < n; i++) indicator.update();
    },
  };
}

let active: NetIndicator | null = null;
afterEach(() => {
  active?.dispose();
  active = null;
});

describe('createNetIndicator', () => {
  test('hidden while the gate is healthy', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    set(stats({}));
    updates(SHOW_SCORE_FRAMES * 2);
    expect(indicator.element.style.display).toBe('none');
  });

  test('shows "awaiting peer" after a sustained stall', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    set(stats({ stalledFires: STALL_FIRES, lagTicks: 5 }));
    updates(SHOW_SCORE_FRAMES);
    expect(indicator.element.style.display).toBe('flex');
    expect(indicator.element.textContent).toBe(LINK.stalled);
  });

  test('shows "synchronizing" only past the SESSION-supplied lag threshold', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    // Lag 5 under a (multiplier-scaled) threshold of 8: healthy.
    set(stats({ lagTicks: 5, lagThresholdTicks: 8 }));
    updates(SHOW_SCORE_FRAMES * 2);
    expect(indicator.element.style.display).toBe('none');
    // Same lag with threshold 2: synchronizing.
    set(stats({ lagTicks: 5, lagThresholdTicks: 2 }));
    updates(SHOW_SCORE_FRAMES);
    expect(indicator.element.style.display).toBe('flex');
    expect(indicator.element.textContent).toBe(LINK.catchingUp);
  });

  test('HYSTERESIS: lag flapping across the threshold never blinks the pill', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    // Alternate at/under the threshold every frame for a long stretch —
    // the raw state flips constantly but neither candidate survives its
    // hold window, so the pill stays hidden throughout.
    for (let i = 0; i < SHOW_SCORE_FRAMES * 6; i++) {
      set(stats({ lagTicks: i % 2 === 0 ? 2 : 1 }));
      updates(1);
      expect(indicator.element.style.display).toBe('none');
    }
  });

  test('HYSTERESIS: a brief recovery does not hide an established pill', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    // Long-standing problem: the badness score saturates at the cap.
    set(stats({ lagTicks: 4 }));
    updates(SCORE_CAP_FRAMES * 2);
    expect(indicator.element.style.display).toBe('flex');
    // A healthy dip shorter than the accumulated score stays shown…
    set(stats({ lagTicks: 0 }));
    updates(SCORE_CAP_FRAMES / 2);
    expect(indicator.element.style.display).toBe('flex');
    // …lag returns: still shown, no flicker.
    set(stats({ lagTicks: 4 }));
    updates(5);
    expect(indicator.element.style.display).toBe('flex');
    // A SUSTAINED recovery drains the score to zero and clears it.
    set(stats({ lagTicks: 0 }));
    updates(SCORE_CAP_FRAMES);
    expect(indicator.element.style.display).toBe('none');
  });

  test('a SHORT problem clears proportionally fast (leaky score, not a fixed window)', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    // Just enough badness to show…
    set(stats({ lagTicks: 4 }));
    updates(SHOW_SCORE_FRAMES);
    expect(indicator.element.style.display).toBe('flex');
    // …then full health: the small score drains in ~SHOW frames, not the
    // full cap.
    set(stats({ lagTicks: 0 }));
    updates(SHOW_SCORE_FRAMES + 2);
    expect(indicator.element.style.display).toBe('none');
  });

  test('stalled and synchronizing switch quickly between each other once visible', () => {
    const { indicator, set, updates } = harness();
    active = indicator;
    set(stats({ stalledFires: STALL_FIRES, lagTicks: 9 }));
    updates(SHOW_SCORE_FRAMES);
    expect(indicator.element.textContent).toBe(LINK.stalled);
    // Commits resume (stall counter resets) but the backlog remains:
    // visible→visible transitions don't wait for the show window.
    set(stats({ stalledFires: 0, lagTicks: 9 }));
    updates(2);
    expect(indicator.element.textContent).toBe(LINK.catchingUp);
  });

  test('the status diamond pulses with wall-clock (presentation only)', () => {
    let now = 0;
    const current = stats({ stalledFires: STALL_FIRES });
    const indicator = createNetIndicator({
      getStats: () => current,
      tickHz: TICK_HZ,
      now: () => now,
    });
    active = indicator;
    for (let i = 0; i < SHOW_SCORE_FRAMES; i++) indicator.update();
    const dot = indicator.element.firstElementChild as HTMLElement;
    const opacityAt0 = dot.style.opacity;
    now = 300; // quarter period — peak of the sine
    indicator.update();
    expect(dot.style.opacity).not.toBe(opacityAt0);
  });

  test('mounts on the given parent and dispose removes it (idempotent)', () => {
    const parent = document.createElement('div');
    const indicator = createNetIndicator({ getStats: () => stats({}), parent });
    expect(parent.contains(indicator.element)).toBe(true);
    indicator.dispose();
    indicator.dispose();
    expect(parent.contains(indicator.element)).toBe(false);
    expect(() => indicator.update()).not.toThrow();
  });
});
