// FPS averager covers both sim FPS and render FPS in the debug HUD. The
// HUD itself (Solid components) is exempt from coverage thresholds
// (vite.config.ts), but the rate-counter math is pure and easy to pin so
// the HUD's headline numbers can't silently regress.

import { describe, expect, test } from 'vitest';

import { createFpsAverager } from '../fps';

describe('createFpsAverager', () => {
  test('reports 0 with no samples', () => {
    let now = 0;
    const fps = createFpsAverager({ now: () => now });
    expect(fps.value()).toBe(0);
    now = 1000;
    expect(fps.value()).toBe(0);
  });

  test('one frame per 16.67ms ≈ 60 fps over a 1s window', () => {
    let now = 0;
    const fps = createFpsAverager({ now: () => now });
    // Pump 60 frames at ~16.67ms apart over the most recent second.
    for (let i = 0; i < 60; i++) {
      now += 1000 / 60;
      fps.frame();
    }
    expect(fps.value()).toBeGreaterThan(58);
    expect(fps.value()).toBeLessThan(62);
  });

  test('addTicks aggregates batched sim ticks', () => {
    let now = 0;
    const fps = createFpsAverager({ now: () => now });
    // 30 sim ticks evenly across 1s — should read ~30/s.
    for (let i = 0; i < 30; i++) {
      now += 1000 / 30;
      fps.addTicks(1);
    }
    expect(fps.value()).toBeGreaterThan(28);
    expect(fps.value()).toBeLessThan(32);
  });

  test('addTicks ignores non-positive counts', () => {
    let now = 0;
    const fps = createFpsAverager({ now: () => now });
    fps.addTicks(0);
    fps.addTicks(-5);
    now = 100;
    expect(fps.value()).toBe(0);
  });

  test('drops samples older than the window', () => {
    let now = 0;
    const fps = createFpsAverager({ windowMs: 1000, now: () => now });
    // 30 frames in the first half-second.
    for (let i = 0; i < 30; i++) {
      now += 1000 / 60;
      fps.frame();
    }
    // Jump 5 seconds forward — every previous sample is now outside the
    // 1-second window. Reads 0.
    now += 5000;
    expect(fps.value()).toBe(0);
  });

  test('reset clears state', () => {
    let now = 0;
    const fps = createFpsAverager({ now: () => now });
    for (let i = 0; i < 10; i++) {
      now += 16;
      fps.frame();
    }
    expect(fps.value()).toBeGreaterThan(0);
    fps.reset();
    expect(fps.value()).toBe(0);
  });
});
