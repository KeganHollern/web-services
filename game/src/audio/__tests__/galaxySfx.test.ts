// `selection.planet` / `selection.fleet` / `route.confirmed` → galaxy-SFX
// router (audio.md).
//
// Coverage targets:
//   - selection.planet plays the planet-select Howl (lazy-load — fleet
//     and route variants are not loaded by a planet-only run)
//   - selection.fleet plays the fleet-select Howl, regardless of the
//     payload's `fleetIds.length` (one chime per emit, NOT per id —
//     a 12-fleet marquee must not stack 12 chimes)
//   - route.confirmed plays the fleet-route-confirm Howl
//   - repeat emits of the same variant reuse the same Howl (one Howl
//     per asset, audio.md)
//   - dispose() drops every subscription
//   - repeated bootstrap is a no-op — only one subscription is active

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus } from '../bus';
import {
  type GalaxySfxFactory,
  type GalaxySfxHowl,
  type GalaxySfxVariant,
  bootstrapGalaxySfx,
  resetGalaxySfx,
} from '../galaxySfx';

class StubGalaxySfxHowl implements GalaxySfxHowl {
  public readonly variant: GalaxySfxVariant;
  public playCalls = 0;
  private nextSoundId = 1;

  constructor(variant: GalaxySfxVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }
}

type Recording = {
  factory: GalaxySfxFactory;
  howls: Partial<Record<GalaxySfxVariant, StubGalaxySfxHowl>>;
};

function recordingFactory(): Recording {
  const howls: Recording['howls'] = {};
  const factory: GalaxySfxFactory = {
    load(variant) {
      const stub = new StubGalaxySfxHowl(variant);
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
  resetGalaxySfx();
});

describe('galaxySfx — selection.planet / selection.fleet / route.confirmed routing', () => {
  test('selection.planet plays the planet-select Howl (lazy-load)', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    audioBus.emit('selection.planet', { planetId: 'p-1' });

    expect(rec.howls.planetSelect).toBeDefined();
    expect(rec.howls.planetSelect!.playCalls).toBe(1);
    // Lazy-load — fleet / route variants not loaded by a planet-only run.
    expect(rec.howls.fleetSelect).toBeUndefined();
    expect(rec.howls.routeConfirm).toBeUndefined();
  });

  test('selection.fleet (single id) plays the fleet-select Howl', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    audioBus.emit('selection.fleet', { fleetIds: ['f-1'] });

    expect(rec.howls.fleetSelect!.playCalls).toBe(1);
    expect(rec.howls.planetSelect).toBeUndefined();
  });

  test('selection.fleet with N ids plays exactly ONE chime, not N', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    // 12-fleet marquee — one event with twelve ids. The router must
    // collapse to a single play, not stack twelve chimes into a wash.
    const fleetIds = Array.from({ length: 12 }, (_, i) => `f-${i}`);
    audioBus.emit('selection.fleet', { fleetIds });

    expect(rec.howls.fleetSelect!.playCalls).toBe(1);
  });

  test('route.confirmed plays the fleet-route-confirm Howl', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    audioBus.emit('route.confirmed', {
      fleetIds: ['f-1'],
      targetSystemId: 'sys-7',
    });

    expect(rec.howls.routeConfirm!.playCalls).toBe(1);
    expect(rec.howls.planetSelect).toBeUndefined();
    expect(rec.howls.fleetSelect).toBeUndefined();
  });

  test('repeat emits of the same variant reuse the same Howl', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    audioBus.emit('selection.planet', { planetId: 'p-1' });
    audioBus.emit('selection.planet', { planetId: 'p-2' });
    audioBus.emit('selection.planet', { planetId: 'p-3' });

    expect(rec.howls.planetSelect!.playCalls).toBe(3);
    // Exactly one Howl was loaded, not three.
    const planetHowls = Object.values(rec.howls).filter((h) => h?.variant === 'planetSelect');
    expect(planetHowls).toHaveLength(1);
  });
});

describe('galaxySfx — bootstrap / dispose', () => {
  test('dispose() removes the subscriptions — later emits are ignored', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    const handle = bootstrapGalaxySfx();

    audioBus.emit('selection.planet', { planetId: 'p-1' });
    audioBus.emit('selection.fleet', { fleetIds: ['f-1'] });
    audioBus.emit('route.confirmed', {
      fleetIds: ['f-1'],
      targetSystemId: 'sys-1',
    });
    expect(rec.howls.planetSelect!.playCalls).toBe(1);
    expect(rec.howls.fleetSelect!.playCalls).toBe(1);
    expect(rec.howls.routeConfirm!.playCalls).toBe(1);

    handle.dispose();
    audioBus.emit('selection.planet', { planetId: 'p-2' });
    audioBus.emit('selection.fleet', { fleetIds: ['f-2'] });
    audioBus.emit('route.confirmed', {
      fleetIds: ['f-2'],
      targetSystemId: 'sys-2',
    });

    // Counts unchanged after dispose.
    expect(rec.howls.planetSelect!.playCalls).toBe(1);
    expect(rec.howls.fleetSelect!.playCalls).toBe(1);
    expect(rec.howls.routeConfirm!.playCalls).toBe(1);
  });

  test('repeated bootstrap is a no-op — only one subscription is active', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();
    bootstrapGalaxySfx();

    audioBus.emit('selection.planet', { planetId: 'p-1' });

    // If we double-subscribed, play() would be called twice for one event.
    expect(rec.howls.planetSelect!.playCalls).toBe(1);
  });

  test('resetGalaxySfx() drops the subscription', () => {
    const rec = recordingFactory();
    resetGalaxySfx({ factory: rec.factory });
    bootstrapGalaxySfx();

    audioBus.emit('selection.planet', { planetId: 'p-1' });
    expect(rec.howls.planetSelect!.playCalls).toBe(1);

    resetGalaxySfx({ factory: rec.factory });

    // Subscription is gone; emit goes nowhere until next bootstrap.
    // The previously-loaded stub survives in `rec.howls` (the recording
    // dict is the *test's* state, not the runtime's), so we assert
    // playCalls is unchanged rather than that the howl is undefined.
    audioBus.emit('selection.planet', { planetId: 'p-2' });
    expect(rec.howls.planetSelect!.playCalls).toBe(1);
  });
});
