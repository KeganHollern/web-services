// `capture.progress` (throttled per planet) / `planet.captured`
// (uncapped) → capture-chime router. Per audio.md.
//
// Coverage targets:
//   - `capture.progress` plays the capture-tick Howl on the very first
//     emission for a planet (lazy-load — complete variant is not loaded
//     by a progress-only run).
//   - Throttle: 5 events in 5 ticks for the same planet → 1 sound played
//     (the first; the next 4 are within the default 30-tick window).
//   - Throttle is per-planet: two planets capturing simultaneously each
//     get their own first-emit chime.
//   - After `throttleWindow` events for a planet, the next emission
//     plays again (window boundary verified at a small test window).
//   - `planet.captured` plays the capture-complete Howl on every emit
//     (uncapped — no throttle, regardless of how many fire in a row).
//   - Lazy-load isolation: a complete-only run does not load the tick
//     Howl, and vice versa.
//   - dispose() drops every subscription; later emits are ignored.
//   - Repeated bootstrap is a no-op — only one subscription is active.
//   - resetCaptureSfx() drops the subscription and clears throttle state.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus } from '../bus';
import {
  CAPTURE_PROGRESS_THROTTLE_TICKS,
  type CaptureSfxFactory,
  type CaptureSfxHowl,
  type CaptureSfxVariant,
  bootstrapCaptureSfx,
  resetCaptureSfx,
} from '../captureSfx';

class StubCaptureSfxHowl implements CaptureSfxHowl {
  public readonly variant: CaptureSfxVariant;
  public playCalls = 0;
  private nextSoundId = 1;

  constructor(variant: CaptureSfxVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }
}

type Recording = {
  factory: CaptureSfxFactory;
  howls: Partial<Record<CaptureSfxVariant, StubCaptureSfxHowl>>;
};

function recordingFactory(): Recording {
  const howls: Recording['howls'] = {};
  const factory: CaptureSfxFactory = {
    load(variant) {
      const stub = new StubCaptureSfxHowl(variant);
      howls[variant] = stub;
      return stub;
    },
  };
  return { factory, howls };
}

beforeEach(() => {
  audioBus.all.clear();
});

afterEach(() => {
  audioBus.all.clear();
  resetCaptureSfx();
});

describe('captureSfx — capture.progress throttling', () => {
  test('first capture.progress for a planet plays the tick Howl (lazy-load)', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.05 });

    expect(rec.howls.tick).toBeDefined();
    expect(rec.howls.tick!.playCalls).toBe(1);
    // Lazy-load — complete variant is not loaded by a progress-only run.
    expect(rec.howls.complete).toBeUndefined();
  });

  test('5 capture.progress events in 5 ticks for one planet → 1 sound played', () => {
    // The audio.md invariant: per-planet throttle of 30 sim ticks
    // (default). 5 < 30, so only the first event in a burst plays.
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    for (let i = 0; i < 5; i += 1) {
      audioBus.emit('capture.progress', {
        planetId: 'p-1',
        progress: (i + 1) * 0.01,
      });
    }

    expect(rec.howls.tick!.playCalls).toBe(1);
  });

  test('throttle is per-planet: two planets each play once in the same window', () => {
    // A 12-event interleave across planets p-1 / p-2 yields 1 chime per
    // planet, not 1 chime total — regression guard against one throttle
    // shared by every planet.
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    for (let i = 0; i < 6; i += 1) {
      audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.1 });
      audioBus.emit('capture.progress', { planetId: 'p-2', progress: 0.1 });
    }

    expect(rec.howls.tick!.playCalls).toBe(2);
  });

  test('after throttleWindow events for a planet, the next emit plays again', () => {
    // Drop the window to a small value so the test doesn't have to drive
    // 30 events to verify the window boundary. 30 ticks is the default
    // and 15 a possible fallback — using 3 here exercises the same code
    // path.
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory, throttleWindow: 3 });
    bootstrapCaptureSfx();

    // Event 1: plays (since = window initially).
    // Event 2: throttled (since = 1).
    // Event 3: throttled (since = 2).
    // Event 4: plays (since = 3, hits window).
    for (let i = 0; i < 4; i += 1) {
      audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.1 });
    }

    expect(rec.howls.tick!.playCalls).toBe(2);
  });

  test('default throttle window is 30 — gap between plays is exactly 30 events', () => {
    // Pinning the documented audio.md default at the public surface.
    expect(CAPTURE_PROGRESS_THROTTLE_TICKS).toBe(30);

    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    // Events 1..30 — only event 1 plays. The 30th event is exactly the
    // last "throttled" event in the first window: at 30 events seen,
    // the next emit is the one that crosses the 30-tick gap.
    for (let i = 0; i < 30; i += 1) {
      audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.01 });
    }
    expect(rec.howls.tick!.playCalls).toBe(1);

    // Event 31 → second play. The gap is exactly 30 events, matching at
    // most one tick sound every 30 sim ticks.
    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.3 });
    expect(rec.howls.tick!.playCalls).toBe(2);
  });
});

describe('captureSfx — planet.captured (uncapped)', () => {
  test('planet.captured plays capture-complete once per emit (lazy-load)', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    audioBus.emit('planet.captured', {
      planetId: 'p-1',
      fromOwnerId: 'charter',
      toOwnerId: null,
    });

    expect(rec.howls.complete!.playCalls).toBe(1);
    // Lazy-load — tick variant is not loaded by a complete-only run.
    expect(rec.howls.tick).toBeUndefined();
  });

  test('planet.captured fires capture-complete once per transition (no throttle)', () => {
    // A Charter → Unowned → Marshalate flip emits two `planet.captured`
    // events across the two affected ticks. Both play, even back-to-back
    // — capture-complete is rare and audio.md marks it uncapped.
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    audioBus.emit('planet.captured', {
      planetId: 'p-1',
      fromOwnerId: 'charter',
      toOwnerId: null,
    });
    audioBus.emit('planet.captured', {
      planetId: 'p-1',
      fromOwnerId: null,
      toOwnerId: 'marshalate',
    });

    expect(rec.howls.complete!.playCalls).toBe(2);
  });

  test('progress and complete fire independent Howls (no cross-talk)', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.5 });
    audioBus.emit('planet.captured', {
      planetId: 'p-1',
      fromOwnerId: null,
      toOwnerId: 'marshalate',
    });
    audioBus.emit('capture.progress', { planetId: 'p-2', progress: 0.1 });

    expect(rec.howls.tick!.playCalls).toBe(2);
    expect(rec.howls.complete!.playCalls).toBe(1);
  });
});

describe('captureSfx — bootstrap / dispose', () => {
  test('dispose() removes the subscriptions — later emits are ignored', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    const handle = bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.05 });
    audioBus.emit('planet.captured', {
      planetId: 'p-1',
      fromOwnerId: null,
      toOwnerId: 'marshalate',
    });
    expect(rec.howls.tick!.playCalls).toBe(1);
    expect(rec.howls.complete!.playCalls).toBe(1);

    handle.dispose();
    audioBus.emit('capture.progress', { planetId: 'p-2', progress: 0.05 });
    audioBus.emit('planet.captured', {
      planetId: 'p-2',
      fromOwnerId: 'charter',
      toOwnerId: null,
    });

    // Counts unchanged after dispose.
    expect(rec.howls.tick!.playCalls).toBe(1);
    expect(rec.howls.complete!.playCalls).toBe(1);
  });

  test('repeated bootstrap is a no-op — only one subscription is active', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory });
    bootstrapCaptureSfx();
    bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.05 });

    // If we double-subscribed, play() would fire twice for one event.
    expect(rec.howls.tick!.playCalls).toBe(1);
  });

  test('resetCaptureSfx() drops the subscription and clears throttle state', () => {
    const rec = recordingFactory();
    resetCaptureSfx({ factory: rec.factory, throttleWindow: 3 });
    bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.05 });
    expect(rec.howls.tick!.playCalls).toBe(1);

    // Reset with a fresh recording — the previous subscription is gone
    // and the throttle counter is cleared (the new factory's first emit
    // for the same planet plays immediately).
    const rec2 = recordingFactory();
    resetCaptureSfx({ factory: rec2.factory, throttleWindow: 3 });
    bootstrapCaptureSfx();

    audioBus.emit('capture.progress', { planetId: 'p-1', progress: 0.05 });
    expect(rec.howls.tick!.playCalls).toBe(1); // unchanged
    expect(rec2.howls.tick!.playCalls).toBe(1);
  });
});
