// Battle-SFX subscriber — owns every battle-side audio bus event:
// `weapon.fired`, `ship.destroyed`, `projectile.hit`, `projectile.nearMiss`
// (audio.md).
//
// What this module owns:
//   Weapon-fire:
//     - One `Howl` per ship tier (frigate / cruiser / destroyer per
//       economy.md), constructed lazily at first fire so a session that
//       never enters a battle pays no decode cost. Each Howl is registered
//       with the `sfx-battle` channel via `makeChannelHowl` (channels.ts),
//       so slider / mute changes flow to it.
//     - A FIFO voice queue of every currently-playing weapon-fire sound
//       id. Capped at WEAPON_FIRE_VOICE_CAP (32 per audio.md). When a 33rd
//       fire arrives, the oldest voice is `stop()`-ed before the new voice
//       is `play()`-ed — strict cap, no overshoot.
//     - Self-cleanup on natural end: each `play()` registers a one-shot
//       'end' handler tied to the returned sound id; when Howler emits
//       'end' for that id, the entry is spliced out of the queue. This
//       is also why eviction stops the *exact* sound id rather than the
//       whole Howl — concurrent voices on the same Howl share the
//       instance but have distinct ids.
//     - `panToCamera(howl, position, soundId)` is called *per voice*
//       immediately after `play()`, so the per-voice camera-relative
//       position lands on the same sound id Howler just handed back. Pan is
//       a no-op when no active camera is registered (lobby / galaxy view /
//       headless test).
//   Ship-destroyed:
//     - Two `Howl`s — `small` (frigate / cruiser) and `large` (destroyer)
//       per audio.md. Lazily loaded on first death of each variant (a
//       destroyer-free session never decodes the large explosion).
//     - **Uncapped**: the 32-voice cap is for weapon fire, and deaths are
//       rarer. Each death calls `play()` directly; Howler's internal voice
//       pool handles concurrency.
//     - `panToCamera(howl, position, soundId)` is called per voice; the
//       per-voice id from `play()` is passed so concurrent deaths at
//       different positions don't collapse onto a single Howl-wide pan
//       setting.
//   Projectile-impact and near-miss-whoosh:
//     - One `Howl` per variant (`projectile.hit` and `projectile.nearMiss`),
//       lazily loaded the same way as the explosions. Both routed through
//       `sfx-battle` so the existing slider / mute affordance covers them.
//       **Uncapped** in v1 — same rationale as ship-destroyed (audio.md:
//       rarer events, Howler's voice pool handles them).
//     - Each emit triggers a single `play()` followed by a per-voice
//       `panToCamera(howl, position, soundId)` so the impact / fly-by reads
//       at the projectile's world position.
//
// Determinism boundary:
//   This module is render-side and never read by `core/`, `galaxy/`, or
//   `battle/`. The import-graph test enforces the inverse — sim layers
//   must not import `howler`. Eviction order is FIFO on emission order,
//   which is deterministic at the bus level (the sim emits in
//   `world.id`-ascending order, audio.md + battle.md) — but even an
//   audio-side reordering would not affect the sim because there is no
//   return channel.

import { SOUNDS } from '@content/sounds';
import type { ShipClassId } from '@core/types';

import { audioBus, type AudioEvents } from './bus';
import { makeChannelHowl } from './howl';
import { panToCamera } from './spatial';

// 32-voice cap per audio.md. Exported so the unit tests can drive the
// cap-overflow path against a stable constant rather than re-deriving 32
// in every call site.
export const WEAPON_FIRE_VOICE_CAP = 32;

// Two `ship.destroyed` size variants per audio.md. The mapping from ship
// class to variant is fixed in v1 (frigate / cruiser → small, destroyer
// → large) and exported so tests can assert against a single source of
// truth instead of re-deriving the mapping in fixtures. If a future ship
// class lands (e.g., `corvette`), it gets a default-to-small
// classification at the same point in the same table.
export type ShipExplosionVariant = 'small' | 'large';

export const SHIP_EXPLOSION_VARIANT: Readonly<Record<ShipClassId, ShipExplosionVariant>> = {
  frigate: 'small',
  cruiser: 'small',
  destroyer: 'large',
};

// Structural subset of `Howl` we drive. `play()` returns the integer
// sound id Howler hands out so the caller can stop a specific voice; the
// concurrent-voice cap depends on this id-granularity. `once('end', fn,
// id)` ties the cleanup handler to a specific voice — Howler fires 'end'
// per voice, including for voices we explicitly `stop()` (the eviction
// path), so the splice handler must guard with indexOf to avoid
// double-removal. `pos(x, y, z, id)` is the spatial-pan call: per-voice
// so concurrent voices at different positions don't collapse onto a
// single Howl-wide pan.
export interface WeaponFireHowl {
  play(): number;
  stop(id?: number): unknown;
  once(event: 'end', handler: () => void, id?: number): unknown;
  pos(x: number, y: number, z: number, id?: number): unknown;
}

// Test seam: tests pass a fake factory whose `load()` returns a
// recording stub. Production binds the default that goes through
// `makeChannelHowl` so the new Howl auto-registers with `sfx-battle`
// (mirrors the pattern in `music.ts`).
export interface WeaponFireFactory {
  load(shipClass: ShipClassId): WeaponFireHowl;
}

// Structural subset of `Howl` for ship-destroyed playback. Narrower than
// `WeaponFireHowl` because the explosion path doesn't need stop/once —
// it's uncapped, and we let Howler garbage-collect inactive voices on
// the internal pool. Includes `pos` for the per-voice spatial pan, fed
// the same sound id `play()` returns.
export interface ShipExplosionHowl {
  play(): number;
  pos(x: number, y: number, z: number, id?: number): unknown;
}

export interface ShipExplosionFactory {
  load(variant: ShipExplosionVariant): ShipExplosionHowl;
}

// Structural subset for the projectile-impact and near-miss-whoosh
// routes. Same shape as `ShipExplosionHowl` — uncapped one-shots with
// per-voice spatial pan. Kept on its own interface name so tests can
// inject a separate recording stub per route without conflating the
// ship-destroyed factory's call log.
export interface ProjectileSfxHowl {
  play(): number;
  pos(x: number, y: number, z: number, id?: number): unknown;
}

export type ProjectileSfxVariant = 'hit' | 'nearMiss';

export interface ProjectileSfxFactory {
  load(variant: ProjectileSfxVariant): ProjectileSfxHowl;
}

const WEAPON_FIRE_SOURCES: Readonly<Record<ShipClassId, string>> = {
  frigate: SOUNDS.battle.weaponFrigate.file,
  cruiser: SOUNDS.battle.weaponCruiser.file,
  destroyer: SOUNDS.battle.weaponDestroyer.file,
};

const SHIP_EXPLOSION_SOURCES: Readonly<Record<ShipExplosionVariant, string>> = {
  small: SOUNDS.battle.explosionSmall.file,
  large: SOUNDS.battle.explosionLarge.file,
};

const PROJECTILE_SFX_SOURCES: Readonly<Record<ProjectileSfxVariant, string>> = {
  hit: SOUNDS.battle.impact.file,
  nearMiss: SOUNDS.battle.flyBy.file,
};

// Spatial-falloff tuning for every battle-side Howl. The planar battle
// camera sits ~1100-1300 units from the action at default framing
// (`BATTLE_CAMERA_OFFSET` in main.ts); under Howler's defaults
// (`refDistance: 1, rolloffFactor: 1`) that yields gain ≈ 1/1273 ≈ 0.08%
// — basically inaudible. Bumping `refDistance` to 100 keeps gain at 1.0
// for the closest zoom-in (camera distance ~190 at zoom min), and the
// 0.5 rolloff has the gain land at ~15% at default framing — quiet but
// clearly audible. The values can be tuned per event later.
//
// Every field is set explicitly even though most just restate the
// Howler defaults. `Howl.prototype.pannerAttr` re-derives every panner
// field from the supplied object; for fields we omit, its fallback path
// reads `self._coneInnerAngle` etc., which Howler never actually
// populates (the constructor only initialises `self._pannerAttr.*`,
// see howler.js v2.2.x). That stale fallback emits `undefined`, which
// then propagates into the PannerNode setter and throws "non-finite
// double value." Spelling the defaults out (cone fields, distance /
// panning models, max distance) keeps the call safe regardless of which
// Howler internal branch runs.
const BATTLE_PANNER_ATTR = {
  coneInnerAngle: 360,
  coneOuterAngle: 360,
  coneOuterGain: 0,
  distanceModel: 'inverse',
  maxDistance: 10000,
  panningModel: 'HRTF',
  refDistance: 100,
  rolloffFactor: 0.5,
} as const;

const defaultFactory: WeaponFireFactory = {
  load: (shipClass): WeaponFireHowl =>
    // The cast is structural — `Howl` satisfies `WeaponFireHowl` (its
    // play/stop/once are present on the prototype with compatible
    // signatures). Declaring our own narrow interface keeps the test
    // factory free of the Howl runtime dependency.
    makeChannelHowl({
      src: [WEAPON_FIRE_SOURCES[shipClass]],
      channel: 'sfx-battle',
      preload: true,
      pannerAttr: BATTLE_PANNER_ATTR,
    }) as unknown as WeaponFireHowl,
};

const defaultExplosionFactory: ShipExplosionFactory = {
  load: (variant): ShipExplosionHowl =>
    makeChannelHowl({
      src: [SHIP_EXPLOSION_SOURCES[variant]],
      channel: 'sfx-battle',
      preload: true,
      pannerAttr: BATTLE_PANNER_ATTR,
    }) as unknown as ShipExplosionHowl,
};

const defaultProjectileSfxFactory: ProjectileSfxFactory = {
  load: (variant): ProjectileSfxHowl =>
    makeChannelHowl({
      src: [PROJECTILE_SFX_SOURCES[variant]],
      channel: 'sfx-battle',
      preload: true,
      pannerAttr: BATTLE_PANNER_ATTR,
    }) as unknown as ProjectileSfxHowl,
};

type Voice = { howl: WeaponFireHowl; soundId: number };

type BattleSfxRuntime = {
  factory: WeaponFireFactory;
  explosionFactory: ShipExplosionFactory;
  projectileSfxFactory: ProjectileSfxFactory;
  // Lazy per-tier weapon-fire Howl cache; populated on first
  // `weapon.fired` for that tier. A session that only spawns frigates
  // pays only one decode.
  howls: Partial<Record<ShipClassId, WeaponFireHowl>>;
  // Lazy per-variant explosion Howl cache; populated on first
  // `ship.destroyed` of that variant.
  explosionHowls: Partial<Record<ShipExplosionVariant, ShipExplosionHowl>>;
  // Lazy per-variant projectile-SFX Howl cache; populated on first
  // `projectile.hit` / `projectile.nearMiss` event.
  projectileSfxHowls: Partial<Record<ProjectileSfxVariant, ProjectileSfxHowl>>;
  // FIFO queue of in-flight weapon-fire voices — oldest at index 0.
  // Eviction shifts the front; natural end splices by reference
  // (indexOf-guarded so a stop()-evicted voice's deferred 'end' is a
  // no-op). The explosion route has no equivalent because it is
  // uncapped — Howler's internal pool handles those concurrency.
  voices: Voice[];
  // Set when bootstrapBattleSfx() has subscribed to the bus; cleared on
  // dispose. Used to make repeat bootstrap calls a no-op rather than
  // double-subscribing.
  unsubscribe: (() => void) | null;
};

let runtime: BattleSfxRuntime = bootRuntime();

function bootRuntime(
  factory: WeaponFireFactory = defaultFactory,
  explosionFactory: ShipExplosionFactory = defaultExplosionFactory,
  projectileSfxFactory: ProjectileSfxFactory = defaultProjectileSfxFactory,
): BattleSfxRuntime {
  return {
    factory,
    explosionFactory,
    projectileSfxFactory,
    howls: {},
    explosionHowls: {},
    projectileSfxHowls: {},
    voices: [],
    unsubscribe: null,
  };
}

// Tear everything down (stop in-flight voices, drop loaded Howls, drop
// the bus subscription) and re-bind to the supplied factories. Tests
// call this in `beforeEach`; production calls it once at audio bootstrap
// if it ever needs a clean slate (in practice, never — production runs
// once per session).
export function resetBattleSfx(deps?: {
  factory?: WeaponFireFactory;
  explosionFactory?: ShipExplosionFactory;
  projectileSfxFactory?: ProjectileSfxFactory;
}): void {
  if (runtime.unsubscribe !== null) runtime.unsubscribe();
  for (const v of runtime.voices) {
    v.howl.stop(v.soundId);
  }
  runtime = bootRuntime(
    deps?.factory ?? defaultFactory,
    deps?.explosionFactory ?? defaultExplosionFactory,
    deps?.projectileSfxFactory ?? defaultProjectileSfxFactory,
  );
}

function getOrLoad(shipClass: ShipClassId): WeaponFireHowl {
  let howl = runtime.howls[shipClass];
  if (howl === undefined) {
    howl = runtime.factory.load(shipClass);
    runtime.howls[shipClass] = howl;
  }
  return howl;
}

function getOrLoadExplosion(variant: ShipExplosionVariant): ShipExplosionHowl {
  let howl = runtime.explosionHowls[variant];
  if (howl === undefined) {
    howl = runtime.explosionFactory.load(variant);
    runtime.explosionHowls[variant] = howl;
  }
  return howl;
}

function getOrLoadProjectileSfx(variant: ProjectileSfxVariant): ProjectileSfxHowl {
  let howl = runtime.projectileSfxHowls[variant];
  if (howl === undefined) {
    howl = runtime.projectileSfxFactory.load(variant);
    runtime.projectileSfxHowls[variant] = howl;
  }
  return howl;
}

function handleWeaponFired(e: AudioEvents['weapon.fired']): void {
  const howl = getOrLoad(e.shipClass);

  // Strict cap (audio.md): evict the oldest voice BEFORE the new play()
  // so the queue never overshoots WEAPON_FIRE_VOICE_CAP. The stop() may
  // itself fire 'end' for the evicted sound id; the once-end handler
  // registered for that voice will see indexOf returning -1 (we already
  // shifted) and skip the splice — see the guard below.
  if (runtime.voices.length >= WEAPON_FIRE_VOICE_CAP) {
    const oldest = runtime.voices.shift();
    if (oldest !== undefined) oldest.howl.stop(oldest.soundId);
  }

  const soundId = howl.play();
  // Pan the freshly-spawned voice to the firer's camera-relative position.
  // `panToCamera` is a no-op when no active camera is registered (lobby /
  // galaxy view / headless test), so the call is unconditional.
  panToCamera(howl, e.position, soundId);
  const entry: Voice = { howl, soundId };
  runtime.voices.push(entry);

  howl.once(
    'end',
    () => {
      const idx = runtime.voices.indexOf(entry);
      // Guard: a -1 idx means the voice was evicted by the cap path and
      // already removed from the queue. `splice(-1, 1)` would remove
      // the *last* element (a real bug), so the explicit `>= 0` check
      // is required.
      if (idx >= 0) runtime.voices.splice(idx, 1);
    },
    soundId,
  );
}

function handleShipDestroyed(e: AudioEvents['ship.destroyed']): void {
  // Variant selection per audio.md — frigate / cruiser → small,
  // destroyer → large. Uncapped per audio.md.
  const variant = SHIP_EXPLOSION_VARIANT[e.shipClass];
  const howl = getOrLoadExplosion(variant);
  const soundId = howl.play();
  // Pan per-voice. Concurrent deaths at different positions don't collapse
  // onto a single Howl-wide pan because the sound id is supplied.
  panToCamera(howl, e.position, soundId);
}

function handleProjectileHit(e: AudioEvents['projectile.hit']): void {
  // Uncapped per audio.md. Single Howl shared across every impact (one
  // decode per session); per-voice spatial pan.
  const howl = getOrLoadProjectileSfx('hit');
  const soundId = howl.play();
  panToCamera(howl, e.position, soundId);
}

function handleProjectileNearMiss(e: AudioEvents['projectile.nearMiss']): void {
  // Uncapped per audio.md. Same shape as hit — one shared Howl, per-voice
  // pan. The sim emits at most once per projectile lifetime
  // (battle/systems/projectile.ts) so a single fly-by produces exactly one
  // whoosh even if the projectile lingers in the near-miss band for several
  // ticks.
  const howl = getOrLoadProjectileSfx('nearMiss');
  const soundId = howl.play();
  panToCamera(howl, e.position, soundId);
}

export type BattleSfx = {
  dispose(): void;
};

// Subscribe the SFX router to the audio bus. Call once at audio init
// (after channels.ts has been reset). Returns a `dispose()` for tests
// and shutdown paths. Calling bootstrap a second time before disposing
// is a no-op — the existing subscription is left in place and the
// returned `dispose()` removes it.
export function bootstrapBattleSfx(): BattleSfx {
  if (runtime.unsubscribe !== null) {
    return { dispose: runtime.unsubscribe };
  }
  audioBus.on('weapon.fired', handleWeaponFired);
  audioBus.on('ship.destroyed', handleShipDestroyed);
  audioBus.on('projectile.hit', handleProjectileHit);
  audioBus.on('projectile.nearMiss', handleProjectileNearMiss);
  const dispose = (): void => {
    audioBus.off('weapon.fired', handleWeaponFired);
    audioBus.off('ship.destroyed', handleShipDestroyed);
    audioBus.off('projectile.hit', handleProjectileHit);
    audioBus.off('projectile.nearMiss', handleProjectileNearMiss);
    runtime.unsubscribe = null;
  };
  runtime.unsubscribe = dispose;
  return { dispose };
}

// Test inspection — exposed so unit tests can assert the queue size at
// boundaries (31, 32, 33, post-end). Not part of the production API.
export function getActiveWeaponFireVoiceCount(): number {
  return runtime.voices.length;
}
