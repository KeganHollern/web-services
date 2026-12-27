// `weapon.fired` → tier-routed Howl + 32-voice cap, and `ship.destroyed`
// → small/large explosion variants, uncapped.
//
// Coverage targets (audio.md):
//   - emit `weapon.fired { shipClass: 'frigate' }` plays the frigate Howl
//   - cruiser / destroyer routed to their own Howls (one Howl per tier)
//   - lazy-load: a tier whose event never fires does not allocate a Howl
//   - subsequent fires of the same tier reuse the same Howl
//     (one-Howl-per-asset rule, audio.md)
//   - 32 simultaneous voices stay alive; the 33rd evicts the oldest by
//     stopping its specific sound id
//   - natural end (no eviction) splices the voice out of the queue so
//     subsequent fires can occupy the slot without overshooting the cap
//   - dispose() drops the bus subscription so a later emit is a no-op
//   - emit `ship.destroyed { shipClass: 'frigate'|'cruiser' }` plays the
//     `small` explosion Howl
//   - emit `ship.destroyed { shipClass: 'destroyer' }` plays the `large`
//     explosion Howl
//   - lazy-load + Howl reuse mirror the weapon-fire route
//   - explosions do NOT contribute to the 32-voice cap (uncapped per
//     audio.md)
//   - dispose() drops the ship.destroyed subscription too

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus } from '../bus';
import {
  SHIP_EXPLOSION_VARIANT,
  WEAPON_FIRE_VOICE_CAP,
  type ProjectileSfxFactory,
  type ProjectileSfxHowl,
  type ProjectileSfxVariant,
  type ShipExplosionFactory,
  type ShipExplosionHowl,
  type ShipExplosionVariant,
  type WeaponFireFactory,
  type WeaponFireHowl,
  bootstrapBattleSfx,
  getActiveWeaponFireVoiceCount,
  resetBattleSfx,
} from '../battleSfx';
import { setActiveAudioCamera, type AudioCamera } from '../spatial';

import type { ShipClassId } from '@core/types';
import { Matrix4 } from 'three';

// Recording stub — captures play / stop / once calls so tests can
// assert which sound id was triggered, evicted, or naturally ended. The
// real Howl always returns a fresh integer sound id per play(); this
// stub does the same so the cap path can address voices uniquely.
class StubHowl implements WeaponFireHowl {
  public readonly shipClass: ShipClassId;
  public playCalls = 0;
  public stoppedSoundIds: number[] = [];
  // Map from soundId → end-handler so a test can fire the natural-end
  // callback for a specific voice (mirrors Howler's per-id 'end' event).
  public endHandlers = new Map<number, () => void>();
  // Recorded `pos()` calls of the spatial-pan helper. Each entry is the
  // tuple Howler would have written to the panner (camera-local x/y/z plus
  // the sound id), so tests can assert "the pan landed on the right voice."
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextSoundId = 1;

  constructor(shipClass: ShipClassId) {
    this.shipClass = shipClass;
  }

  play(): number {
    const id = this.nextSoundId++;
    this.playCalls += 1;
    return id;
  }

  stop(id?: number): void {
    if (id !== undefined) this.stoppedSoundIds.push(id);
  }

  once(event: 'end', handler: () => void, id?: number): void {
    expect(event).toBe('end');
    expect(id).toBeDefined();
    if (id !== undefined) this.endHandlers.set(id, handler);
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }

  // Test helper: simulate Howler firing 'end' for the given sound id.
  fireEnd(id: number): void {
    const handler = this.endHandlers.get(id);
    if (handler) {
      this.endHandlers.delete(id);
      handler();
    }
  }
}

type Recording = {
  factory: WeaponFireFactory;
  howls: Partial<Record<ShipClassId, StubHowl>>;
};

function recordingFactory(): Recording {
  const howls: Recording['howls'] = {};
  const factory: WeaponFireFactory = {
    load(shipClass) {
      const stub = new StubHowl(shipClass);
      howls[shipClass] = stub;
      return stub;
    },
  };
  return { factory, howls };
}

// Recording stub for the explosion route — narrower than `StubHowl`
// because the route is uncapped, so we don't need stop / once here.
// Each instance counts play()s so tests can assert on per-variant
// playback frequency without coupling to Howler's id-handout sequence.
class StubExplosionHowl implements ShipExplosionHowl {
  public readonly variant: ShipExplosionVariant;
  public playCalls = 0;
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextSoundId = 1;

  constructor(variant: ShipExplosionVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }
}

type ExplosionRecording = {
  factory: ShipExplosionFactory;
  howls: Partial<Record<ShipExplosionVariant, StubExplosionHowl>>;
};

function explosionRecordingFactory(): ExplosionRecording {
  const howls: ExplosionRecording['howls'] = {};
  const factory: ShipExplosionFactory = {
    load(variant) {
      const stub = new StubExplosionHowl(variant);
      howls[variant] = stub;
      return stub;
    },
  };
  return { factory, howls };
}

function emitFire(shipClass: ShipClassId): void {
  audioBus.emit('weapon.fired', {
    shipClass,
    position: { x: 0, y: 0, z: 0 },
  });
}

function emitDestroyed(shipClass: ShipClassId): void {
  audioBus.emit('ship.destroyed', {
    shipClass,
    position: { x: 0, y: 0, z: 0 },
  });
}

function emitProjectileHit(position = { x: 0, y: 0, z: 0 }): void {
  audioBus.emit('projectile.hit', { position });
}

function emitProjectileNearMiss(position = { x: 0, y: 0, z: 0 }): void {
  audioBus.emit('projectile.nearMiss', { position });
}

beforeEach(() => {
  audioBus.all.clear();
  // The spatial-pan helper holds a module-scoped active-camera registry
  // (audio/spatial.ts) — clear it between tests so a test that registers
  // a camera does not bleed into the next case's posCalls assertions.
  setActiveAudioCamera(null);
});

afterEach(() => {
  // Clear bus + tear down any subscription installed by the test. Do not
  // rely on order: resetBattleSfx() also drops the subscription, but
  // belt-and-braces against a test that bootstraps without disposing.
  audioBus.all.clear();
  resetBattleSfx();
  setActiveAudioCamera(null);
});

// Recording stub for the projectile-impact / near-miss-whoosh route.
// Same shape as the explosion stub — uncapped, only `play` and `pos`
// are exercised.
class StubProjectileSfxHowl implements ProjectileSfxHowl {
  public readonly variant: ProjectileSfxVariant;
  public playCalls = 0;
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextSoundId = 1;

  constructor(variant: ProjectileSfxVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }
}

type ProjectileSfxRecording = {
  factory: ProjectileSfxFactory;
  howls: Partial<Record<ProjectileSfxVariant, StubProjectileSfxHowl>>;
};

function projectileSfxRecordingFactory(): ProjectileSfxRecording {
  const howls: ProjectileSfxRecording['howls'] = {};
  const factory: ProjectileSfxFactory = {
    load(variant) {
      const stub = new StubProjectileSfxHowl(variant);
      howls[variant] = stub;
      return stub;
    },
  };
  return { factory, howls };
}

// Identity-matrix camera stub — the spatial helper applies
// `worldPosition.applyMatrix4(camera.matrixWorldInverse)`, so an identity
// matrix turns the call into a passthrough (camera-local == world). Tests
// that want a non-trivial transform can build a Matrix4 with translate /
// rotate via Three's API.
function identityAudioCamera(): AudioCamera {
  return { matrixWorldInverse: new Matrix4() };
}

describe('battleSfx — tier routing', () => {
  test('weapon.fired { frigate } loads + plays the frigate Howl', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    emitFire('frigate');

    expect(rec.howls.frigate).toBeDefined();
    expect(rec.howls.frigate!.playCalls).toBe(1);
    // Cruiser / destroyer were never loaded (lazy).
    expect(rec.howls.cruiser).toBeUndefined();
    expect(rec.howls.destroyer).toBeUndefined();
  });

  test('cruiser and destroyer fires route to their own Howls', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    emitFire('cruiser');
    emitFire('destroyer');

    expect(rec.howls.cruiser!.playCalls).toBe(1);
    expect(rec.howls.destroyer!.playCalls).toBe(1);
    expect(rec.howls.frigate).toBeUndefined();
  });

  test('repeat fires of the same tier reuse the same Howl (no per-shot allocation)', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    emitFire('frigate');
    emitFire('frigate');
    emitFire('frigate');

    // Exactly one Howl was loaded; play() was called three times on it.
    const frigateHowls = Object.values(rec.howls).filter((h) => h?.shipClass === 'frigate');
    expect(frigateHowls).toHaveLength(1);
    expect(rec.howls.frigate!.playCalls).toBe(3);
  });
});

describe('battleSfx — 32-voice cap', () => {
  test('32 concurrent voices stay alive; voice count equals fire count', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    for (let i = 0; i < WEAPON_FIRE_VOICE_CAP; i++) emitFire('frigate');

    expect(rec.howls.frigate!.playCalls).toBe(WEAPON_FIRE_VOICE_CAP);
    expect(rec.howls.frigate!.stoppedSoundIds).toEqual([]);
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);
  });

  test('33rd fire evicts the oldest voice by stopping its specific sound id', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    // Fire 32 frigates; record the first sound id (the one that should be
    // evicted on overflow). StubHowl hands out ids 1, 2, 3, ... in order.
    for (let i = 0; i < WEAPON_FIRE_VOICE_CAP; i++) emitFire('frigate');
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);

    // 33rd fire — must stop sound id 1 (the oldest).
    emitFire('frigate');

    expect(rec.howls.frigate!.playCalls).toBe(WEAPON_FIRE_VOICE_CAP + 1);
    expect(rec.howls.frigate!.stoppedSoundIds).toEqual([1]);
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);
  });

  test('cap evicts FIFO across tiers — oldest voice wins regardless of class', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    // First fire is a cruiser — the eldest voice for cap purposes.
    emitFire('cruiser');
    for (let i = 0; i < WEAPON_FIRE_VOICE_CAP - 1; i++) emitFire('frigate');
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);

    // Overflow with another frigate — the cruiser's voice is the eldest
    // and must be the one stopped, even though it's on a different Howl.
    emitFire('frigate');

    expect(rec.howls.cruiser!.stoppedSoundIds).toEqual([1]);
    expect(rec.howls.frigate!.stoppedSoundIds).toEqual([]);
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);
  });

  test('natural end frees the slot — next fire does not evict', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    for (let i = 0; i < WEAPON_FIRE_VOICE_CAP; i++) emitFire('frigate');

    // Voice 1 finishes naturally — splice removes it from the queue.
    rec.howls.frigate!.fireEnd(1);
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP - 1);

    // Next fire fits in the freed slot; no stop() should be called.
    emitFire('frigate');

    expect(rec.howls.frigate!.stoppedSoundIds).toEqual([]);
    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);
  });

  test('eviction-induced end fires safely — splice guard prevents re-removal', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    for (let i = 0; i < WEAPON_FIRE_VOICE_CAP; i++) emitFire('frigate');
    emitFire('frigate'); // overflow → evicts soundId 1

    // Howler fires 'end' for the stopped voice. Our handler should
    // indexOf-guard and no-op. Voice count must remain at the cap, NOT
    // drop because of an erroneous splice on a -1 index (which would
    // remove the LAST element).
    rec.howls.frigate!.fireEnd(1);

    expect(getActiveWeaponFireVoiceCount()).toBe(WEAPON_FIRE_VOICE_CAP);
  });
});

describe('battleSfx — bootstrap / dispose', () => {
  test('dispose() removes the bus subscription — later emits are ignored', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    const handle = bootstrapBattleSfx();

    emitFire('frigate');
    expect(rec.howls.frigate!.playCalls).toBe(1);

    handle.dispose();
    emitFire('frigate');

    // No additional play — handler unsubscribed.
    expect(rec.howls.frigate!.playCalls).toBe(1);
  });

  test('repeated bootstrap() is a no-op — only one subscription is active', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();
    bootstrapBattleSfx();

    emitFire('frigate');

    // If we double-subscribed, play() would be called twice for one event.
    expect(rec.howls.frigate!.playCalls).toBe(1);
  });

  test('resetBattleSfx() stops in-flight voices and drops the subscription', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();

    emitFire('frigate');
    emitFire('cruiser');
    expect(getActiveWeaponFireVoiceCount()).toBe(2);

    resetBattleSfx({ factory: rec.factory });

    // Both prior voices were stopped on reset.
    expect(rec.howls.frigate!.stoppedSoundIds).toEqual([1]);
    expect(rec.howls.cruiser!.stoppedSoundIds).toEqual([1]);
    expect(getActiveWeaponFireVoiceCount()).toBe(0);

    // And the subscription is gone — emits go nowhere until next bootstrap.
    emitFire('frigate');
    expect(rec.howls.frigate!.playCalls).toBe(1);
  });
});

describe('battleSfx — ship.destroyed variant routing', () => {
  test('SHIP_EXPLOSION_VARIANT pins the v1 mapping (audio.md)', () => {
    expect(SHIP_EXPLOSION_VARIANT.frigate).toBe('small');
    expect(SHIP_EXPLOSION_VARIANT.cruiser).toBe('small');
    expect(SHIP_EXPLOSION_VARIANT.destroyer).toBe('large');
  });

  test('frigate death plays the small explosion Howl', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    bootstrapBattleSfx();

    emitDestroyed('frigate');

    expect(exp.howls.small).toBeDefined();
    expect(exp.howls.small!.playCalls).toBe(1);
    expect(exp.howls.large).toBeUndefined();
  });

  test('cruiser death plays the small explosion Howl (frigate / cruiser → small)', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    bootstrapBattleSfx();

    emitDestroyed('cruiser');

    expect(exp.howls.small!.playCalls).toBe(1);
    expect(exp.howls.large).toBeUndefined();
  });

  test('destroyer death plays the large explosion Howl', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    bootstrapBattleSfx();

    emitDestroyed('destroyer');

    expect(exp.howls.large).toBeDefined();
    expect(exp.howls.large!.playCalls).toBe(1);
    // Small variant was never loaded — strict lazy-load.
    expect(exp.howls.small).toBeUndefined();
  });

  test('repeat deaths reuse the same per-variant Howl (one Howl per asset)', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    bootstrapBattleSfx();

    emitDestroyed('frigate');
    emitDestroyed('cruiser');
    emitDestroyed('frigate');

    // Three small-variant deaths land on a single Howl.
    expect(exp.howls.small!.playCalls).toBe(3);
    expect(exp.howls.large).toBeUndefined();
  });

  test('explosion route is uncapped — does not contribute to the weapon-fire 32-voice queue', () => {
    const rec = recordingFactory();
    const exp = explosionRecordingFactory();
    resetBattleSfx({ factory: rec.factory, explosionFactory: exp.factory });
    bootstrapBattleSfx();

    // 100 destroyer deaths in a row — none of them touch the weapon-fire
    // queue, and none of them get evicted (uncapped per audio.md).
    for (let i = 0; i < 100; i++) emitDestroyed('destroyer');

    expect(exp.howls.large!.playCalls).toBe(100);
    expect(getActiveWeaponFireVoiceCount()).toBe(0);
  });

  test('dispose() removes the ship.destroyed subscription', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    const handle = bootstrapBattleSfx();

    emitDestroyed('destroyer');
    expect(exp.howls.large!.playCalls).toBe(1);

    handle.dispose();
    emitDestroyed('destroyer');

    // No additional play — handler unsubscribed.
    expect(exp.howls.large!.playCalls).toBe(1);
  });
});

describe('battleSfx — projectile.hit / projectile.nearMiss routing', () => {
  test('projectile.hit loads + plays the projectile-impact Howl', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();

    emitProjectileHit({ x: 1, y: 2, z: 3 });

    expect(ps.howls.hit).toBeDefined();
    expect(ps.howls.hit!.playCalls).toBe(1);
    // Lazy-load — near-miss variant must not be loaded by a hit-only run.
    expect(ps.howls.nearMiss).toBeUndefined();
  });

  test('projectile.nearMiss loads + plays the near-miss-whoosh Howl', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();

    emitProjectileNearMiss({ x: 4, y: 5, z: 6 });

    expect(ps.howls.nearMiss).toBeDefined();
    expect(ps.howls.nearMiss!.playCalls).toBe(1);
    expect(ps.howls.hit).toBeUndefined();
  });

  test('repeat hits reuse the same Howl (one Howl per asset)', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();

    emitProjectileHit();
    emitProjectileHit();
    emitProjectileHit();

    expect(ps.howls.hit!.playCalls).toBe(3);
  });

  test('projectile.hit / .nearMiss are uncapped — do not touch the weapon-fire queue', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();

    for (let i = 0; i < 100; i++) emitProjectileHit();
    for (let i = 0; i < 100; i++) emitProjectileNearMiss();

    expect(ps.howls.hit!.playCalls).toBe(100);
    expect(ps.howls.nearMiss!.playCalls).toBe(100);
    expect(getActiveWeaponFireVoiceCount()).toBe(0);
  });

  test('with active camera, pos() is called on the same sound id play() returned', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();
    setActiveAudioCamera(identityAudioCamera());

    emitProjectileHit({ x: 7, y: 8, z: 9 });

    const hit = ps.howls.hit!;
    expect(hit.playCalls).toBe(1);
    expect(hit.posCalls).toHaveLength(1);
    // Identity camera → world == camera-local. The pan id must be the
    // sound id play() handed back; if it's not, two concurrent voices
    // would share a single pan setting.
    expect(hit.posCalls[0]!.x).toBe(7);
    expect(hit.posCalls[0]!.y).toBe(8);
    expect(hit.posCalls[0]!.z).toBe(9);
    expect(hit.posCalls[0]!.id).toBeDefined();
  });

  test('without active camera, pos() is not called (graceful degradation)', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    bootstrapBattleSfx();
    // No setActiveAudioCamera() — registry stays null.

    emitProjectileNearMiss({ x: 1, y: 1, z: 1 });

    expect(ps.howls.nearMiss!.playCalls).toBe(1);
    expect(ps.howls.nearMiss!.posCalls).toEqual([]);
  });

  test('dispose() removes the projectile.hit / projectile.nearMiss subscriptions', () => {
    const ps = projectileSfxRecordingFactory();
    resetBattleSfx({ projectileSfxFactory: ps.factory });
    const handle = bootstrapBattleSfx();

    emitProjectileHit();
    emitProjectileNearMiss();
    expect(ps.howls.hit!.playCalls).toBe(1);
    expect(ps.howls.nearMiss!.playCalls).toBe(1);

    handle.dispose();
    emitProjectileHit();
    emitProjectileNearMiss();

    // No additional play — handlers unsubscribed.
    expect(ps.howls.hit!.playCalls).toBe(1);
    expect(ps.howls.nearMiss!.playCalls).toBe(1);
  });
});

describe('battleSfx — weapon-fire / ship-destroyed spatial pan', () => {
  test('weapon.fired with active camera pans the per-voice sound id', () => {
    const rec = recordingFactory();
    resetBattleSfx({ factory: rec.factory });
    bootstrapBattleSfx();
    setActiveAudioCamera(identityAudioCamera());

    audioBus.emit('weapon.fired', {
      shipClass: 'frigate',
      position: { x: 11, y: 22, z: 33 },
    });

    const wf = rec.howls.frigate!;
    expect(wf.playCalls).toBe(1);
    expect(wf.posCalls).toHaveLength(1);
    expect(wf.posCalls[0]!.x).toBe(11);
    expect(wf.posCalls[0]!.y).toBe(22);
    expect(wf.posCalls[0]!.z).toBe(33);
    // Per-voice pan: id must be defined so concurrent voices on one Howl
    // can pan independently. A regression that calls `howl.pos(x, y, z)`
    // without the id would set the pan globally for the Howl.
    expect(wf.posCalls[0]!.id).toBeDefined();
  });

  test('ship.destroyed with active camera pans per voice', () => {
    const exp = explosionRecordingFactory();
    resetBattleSfx({ explosionFactory: exp.factory });
    bootstrapBattleSfx();
    setActiveAudioCamera(identityAudioCamera());

    audioBus.emit('ship.destroyed', {
      shipClass: 'destroyer',
      position: { x: -5, y: 0, z: 12 },
    });

    const large = exp.howls.large!;
    expect(large.playCalls).toBe(1);
    expect(large.posCalls).toHaveLength(1);
    expect(large.posCalls[0]!.x).toBe(-5);
    expect(large.posCalls[0]!.z).toBe(12);
    expect(large.posCalls[0]!.id).toBeDefined();
  });
});
