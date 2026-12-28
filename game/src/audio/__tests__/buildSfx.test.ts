// `build.queued` / `build.complete` → build-chime router (audio.md).
//
// Coverage targets:
//   - build.queued plays the build-queued Howl (lazy-load — complete
//     variant is not loaded by a queued-only run, and vice versa)
//   - build.complete plays the build-complete Howl
//   - repeat emits of the same variant reuse the same Howl (one Howl
//     per asset, audio.md)
//   - dispose() drops every subscription
//   - repeated bootstrap is a no-op — only one subscription is active
//   - resetBuildSfx() drops the subscription

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus } from '../bus';
import {
  type BuildSfxFactory,
  type BuildSfxHowl,
  type BuildSfxVariant,
  bootstrapBuildSfx,
  resetBuildSfx,
} from '../buildSfx';

class StubBuildSfxHowl implements BuildSfxHowl {
  public readonly variant: BuildSfxVariant;
  public playCalls = 0;
  private nextSoundId = 1;

  constructor(variant: BuildSfxVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }
}

type Recording = {
  factory: BuildSfxFactory;
  howls: Partial<Record<BuildSfxVariant, StubBuildSfxHowl>>;
};

function recordingFactory(): Recording {
  const howls: Recording['howls'] = {};
  const factory: BuildSfxFactory = {
    load(variant) {
      const stub = new StubBuildSfxHowl(variant);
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
  resetBuildSfx();
});

describe('buildSfx — build.queued / build.complete routing', () => {
  test('build.queued plays the build-queued Howl (lazy-load)', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();

    audioBus.emit('build.queued', { planetId: 'p-1', shipClass: 'frigate' });

    expect(rec.howls.queued).toBeDefined();
    expect(rec.howls.queued!.playCalls).toBe(1);
    // Lazy-load — complete variant is not loaded by a queued-only run.
    expect(rec.howls.complete).toBeUndefined();
  });

  test('build.complete plays the build-complete Howl (lazy-load)', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();

    audioBus.emit('build.complete', { planetId: 'p-1', shipClass: 'cruiser' });

    expect(rec.howls.complete!.playCalls).toBe(1);
    expect(rec.howls.queued).toBeUndefined();
  });

  test('repeat emits of the same variant reuse the same Howl', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();

    // The build queue emits one `build.queued` per appended
    // `BuildOrder`, so a `quantity: 5` enqueue lands as five distinct
    // events. The subscriber must play exactly five chimes through the
    // same Howl.
    for (let i = 0; i < 5; i += 1) {
      audioBus.emit('build.queued', {
        planetId: 'p-1',
        shipClass: 'frigate',
      });
    }

    expect(rec.howls.queued!.playCalls).toBe(5);
    const queuedHowls = Object.values(rec.howls).filter((h) => h?.variant === 'queued');
    expect(queuedHowls).toHaveLength(1);
  });

  test('queued and complete fire independent Howls (no cross-talk)', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();

    audioBus.emit('build.queued', { planetId: 'p-1', shipClass: 'frigate' });
    audioBus.emit('build.complete', {
      planetId: 'p-1',
      shipClass: 'frigate',
    });
    audioBus.emit('build.queued', { planetId: 'p-2', shipClass: 'destroyer' });

    expect(rec.howls.queued!.playCalls).toBe(2);
    expect(rec.howls.complete!.playCalls).toBe(1);
  });
});

describe('buildSfx — bootstrap / dispose', () => {
  test('dispose() removes the subscriptions — later emits are ignored', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    const handle = bootstrapBuildSfx();

    audioBus.emit('build.queued', { planetId: 'p-1', shipClass: 'frigate' });
    audioBus.emit('build.complete', {
      planetId: 'p-1',
      shipClass: 'frigate',
    });
    expect(rec.howls.queued!.playCalls).toBe(1);
    expect(rec.howls.complete!.playCalls).toBe(1);

    handle.dispose();
    audioBus.emit('build.queued', { planetId: 'p-2', shipClass: 'cruiser' });
    audioBus.emit('build.complete', {
      planetId: 'p-2',
      shipClass: 'cruiser',
    });

    // Counts unchanged after dispose.
    expect(rec.howls.queued!.playCalls).toBe(1);
    expect(rec.howls.complete!.playCalls).toBe(1);
  });

  test('repeated bootstrap is a no-op — only one subscription is active', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();
    bootstrapBuildSfx();

    audioBus.emit('build.queued', { planetId: 'p-1', shipClass: 'frigate' });

    // If we double-subscribed, play() would be called twice for one event.
    expect(rec.howls.queued!.playCalls).toBe(1);
  });

  test('resetBuildSfx() drops the subscription', () => {
    const rec = recordingFactory();
    resetBuildSfx({ factory: rec.factory });
    bootstrapBuildSfx();

    audioBus.emit('build.queued', { planetId: 'p-1', shipClass: 'frigate' });
    expect(rec.howls.queued!.playCalls).toBe(1);

    resetBuildSfx({ factory: rec.factory });

    audioBus.emit('build.queued', { planetId: 'p-2', shipClass: 'frigate' });
    expect(rec.howls.queued!.playCalls).toBe(1);
  });
});
