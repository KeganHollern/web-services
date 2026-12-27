// @vitest-environment node
//
// End-to-end spatial-pan smoke test for the canonical firing pair: two
// ships, one shot, one impact, every resulting audio voice routed through
// `Howl.pos()` with camera-relative coords (audio.md).
//
// Why this test lives in `src/audio/__tests__/` rather than `src/battle/`:
//   The seam under test is the audio adapter — we want to drive a real
//   `WeaponSystem` + `ProjectileSystem` (so the bus emits the actual
//   payload shapes the production sim emits) but assert against the
//   recording stubs in `battleSfx.ts`. The battle-side regression
//   coverage (sphere-vs-sphere hit detection, cooldown decrement, etc.)
//   already lives in `src/battle/systems/__tests__/projectile.test.ts`
//   and `weapon.test.ts`; this suite is specifically the audio-side
//   contract.
//
// Coverage:
//   - `weapon.fired` → weapon-fire Howl `play()` then `pos(x, y, z, id)`
//     called with the firer's camera-local position, on the same sound
//     id Howler returned (the per-voice-id pan path that lets concurrent
//     voices on one Howl pan independently).
//   - `projectile.hit` → projectile-impact Howl `play()` then `pos()`
//     called with the projectile's camera-local position at impact.
//   - Camera transform actually applies (translated camera shifts
//     positions by the inverse), not a passthrough by accident — a
//     regression where someone removes the `applyMatrix4` call would be
//     caught here as "the recorded x is the world x, not world.x -
//     camera.x".
//
// Determinism note:
//   The systems under test are part of `battle/`, which is on the
//   determinism side — but audio events are excluded from the per-tick
//   state hash, so this test does not run inside the determinism CI
//   suite. It is a unit test of the audio adapter, not the sim.

import { Matrix4 } from 'three';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { weaponFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { addShipEntity } from '@battle/spawn';
import { projectileSystem } from '@battle/systems/projectile';
import { weaponSystem, allSolventFactionStatus } from '@battle/systems/weapon';
import { createBattleWorld, type BattleWorld } from '@battle/world';

import { audioBus } from '../bus';
import {
  bootstrapBattleSfx,
  resetBattleSfx,
  type ProjectileSfxFactory,
  type ProjectileSfxHowl,
  type ProjectileSfxVariant,
  type ShipExplosionFactory,
  type ShipExplosionHowl,
  type ShipExplosionVariant,
  type WeaponFireFactory,
  type WeaponFireHowl,
} from '../battleSfx';
import { setActiveAudioCamera, type AudioCamera } from '../spatial';

// --- Recording stubs ----------------------------------------------------
//
// Same structural shape as the stubs in `battleSfx.test.ts`, duplicated
// here rather than exported because that file's stubs are private to its
// suite (vitest does not expose test-only modules). Production paths
// share the *interfaces*; the recording shape can diverge per suite to
// match the assertions each suite cares about.

class StubWeaponFireHowl implements WeaponFireHowl {
  public readonly shipClass: ShipClassId;
  public playedSoundIds: number[] = [];
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextId = 1;

  constructor(shipClass: ShipClassId) {
    this.shipClass = shipClass;
  }

  play(): number {
    const id = this.nextId++;
    this.playedSoundIds.push(id);
    return id;
  }

  stop(): void {
    /* uncalled in this suite — voice cap not exercised */
  }

  once(): void {
    /* uncalled in assertions, but the production handler registers the
       'end' callback; the no-op implementation is fine because we never
       fire the natural-end path */
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }
}

class StubProjectileSfxHowl implements ProjectileSfxHowl {
  public readonly variant: ProjectileSfxVariant;
  public playedSoundIds: number[] = [];
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextId = 1;

  constructor(variant: ProjectileSfxVariant) {
    this.variant = variant;
  }

  play(): number {
    const id = this.nextId++;
    this.playedSoundIds.push(id);
    return id;
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }
}

class StubShipExplosionHowl implements ShipExplosionHowl {
  public readonly variant: ShipExplosionVariant;
  public playedSoundIds: number[] = [];
  public posCalls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  private nextId = 1;

  constructor(variant: ShipExplosionVariant) {
    this.variant = variant;
  }

  play(): number {
    const id = this.nextId++;
    this.playedSoundIds.push(id);
    return id;
  }

  pos(x: number, y: number, z: number, id?: number): void {
    this.posCalls.push({ x, y, z, id });
  }
}

type FullRecording = {
  weaponFireFactory: WeaponFireFactory;
  weaponFireHowls: Partial<Record<ShipClassId, StubWeaponFireHowl>>;
  projectileSfxFactory: ProjectileSfxFactory;
  projectileSfxHowls: Partial<Record<ProjectileSfxVariant, StubProjectileSfxHowl>>;
  explosionFactory: ShipExplosionFactory;
  explosionHowls: Partial<Record<ShipExplosionVariant, StubShipExplosionHowl>>;
};

function fullRecording(): FullRecording {
  const wfHowls: FullRecording['weaponFireHowls'] = {};
  const psHowls: FullRecording['projectileSfxHowls'] = {};
  const seHowls: FullRecording['explosionHowls'] = {};
  return {
    weaponFireFactory: {
      load(shipClass) {
        const stub = new StubWeaponFireHowl(shipClass);
        wfHowls[shipClass] = stub;
        return stub;
      },
    },
    weaponFireHowls: wfHowls,
    projectileSfxFactory: {
      load(variant) {
        const stub = new StubProjectileSfxHowl(variant);
        psHowls[variant] = stub;
        return stub;
      },
    },
    projectileSfxHowls: psHowls,
    explosionFactory: {
      load(variant) {
        const stub = new StubShipExplosionHowl(variant);
        seHowls[variant] = stub;
        return stub;
      },
    },
    explosionHowls: seHowls,
  };
}

function identityCamera(): AudioCamera {
  return { matrixWorldInverse: new Matrix4() };
}

// Translated camera at world (cx, cy, cz). `matrixWorldInverse` is the
// inverse of the camera's world matrix, so for a translate-only camera
// at (cx, cy, cz) it is `translate(-cx, -cy, -cz)` — applying it to a
// world point produces (worldX - cx, worldY - cy, worldZ - cz).
function translatedCamera(cx: number, cy: number, cz: number): AudioCamera {
  const m = new Matrix4().makeTranslation(cx, cy, cz).invert();
  return { matrixWorldInverse: m };
}

// Stage exactly two ships in range of each other so the next weaponSystem
// tick fires for both. Frigate vs frigate at points along the +x axis,
// well inside the frigate range (200) and far enough apart that one
// weaponSystem tick produces a projectile that needs a few projectileSystem
// ticks to land. Returns the firer / target world positions for assertion.
function stageFiringPair(world: BattleWorld): {
  firerPos: { x: number; y: number; z: number };
  targetPos: { x: number; y: number; z: number };
  firerId: number;
  targetId: number;
} {
  const firerPos = { x: 0, y: 0, z: 0 };
  const targetPos = { x: 50, y: 0, z: 0 };
  const charter: FactionId = 'charter';
  const marshalate: FactionId = 'marshalate';

  // Charter frigate at firerPos heading +x toward target.
  const firer = addShipEntity(world, {
    factionId: charter,
    shipClass: 'frigate',
    position: { ...firerPos },
    heading: { x: 1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: { current: 80, max: 80 },
    initialCooldownTicks: 0,
  });
  const target = addShipEntity(world, {
    factionId: marshalate,
    shipClass: 'frigate',
    position: { ...targetPos },
    heading: { x: -1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: { current: 80, max: 80 },
    // Pin the target's cooldown to MAX so it does NOT counter-fire during
    // the windows under test — keeps the assertion surface "exactly one
    // weapon-fire voice on tick 0" clean.
    initialCooldownTicks: 10_000,
  });
  const firerId = world.id(firer)!;
  const targetId = world.id(target)!;
  // Wire the firer's target so weaponSystem doesn't depend on a separate
  // targetingSystem pass for this test.
  firer.target!.entityId = targetId;
  return { firerPos, targetPos, firerId, targetId };
}

beforeEach(() => {
  audioBus.all.clear();
  setActiveAudioCamera(null);
});

afterEach(() => {
  audioBus.all.clear();
  resetBattleSfx();
  setActiveAudioCamera(null);
});

describe('single firing pair → spatial-panned weapon + impact (identity camera)', () => {
  test('Howl.pos called per shot at firer position, per impact at projectile position', () => {
    const rec = fullRecording();
    resetBattleSfx({
      factory: rec.weaponFireFactory,
      explosionFactory: rec.explosionFactory,
      projectileSfxFactory: rec.projectileSfxFactory,
    });
    bootstrapBattleSfx();
    setActiveAudioCamera(identityCamera());

    const world = createBattleWorld();
    const { firerPos, targetPos } = stageFiringPair(world);

    // Tick 0 — weapon fires; ship.fired emits with firer's position.
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    // Drive projectileSystem until either the projectile lands or its
    // lifetime expires. Frigate projectileSpeed = 10 u/tick, distance =
    // 50 - hullRadius(8) = 42 u → ~5 ticks to first contact. Cap the
    // loop at the projectile lifetime (60 ticks) so a regression that
    // breaks hit detection fails fast rather than hanging.
    const projectileLifetime = weaponFor('frigate').projectileLifetimeTicks;
    let landedAtTick = -1;
    for (let t = 1; t <= projectileLifetime; t++) {
      const beforeCount = world.with('projectile').entities.length;
      projectileSystem(world, 1, { currentTick: t });
      const afterCount = world.with('projectile').entities.length;
      // The projectile despawns either by hit (we fired it on tick 0 with
      // expiresAtTick = 0 + 60 = 60) or by expiry. The hit must land
      // before expiry for this test to be meaningful, so capture the
      // first tick the count drops and break.
      if (beforeCount > afterCount) {
        landedAtTick = t;
        break;
      }
    }
    expect(landedAtTick).toBeGreaterThan(0);

    // --- weapon-fire side -----------------------------------------------
    const wf = rec.weaponFireHowls.frigate;
    expect(wf, 'weapon-fire frigate Howl was loaded').toBeDefined();
    // Exactly one play() — stage staged a single firer with cooldown 0.
    expect(wf!.playedSoundIds).toHaveLength(1);
    // Exactly one pos() call, on the same sound id play() returned.
    expect(wf!.posCalls).toHaveLength(1);
    expect(wf!.posCalls[0]!.id).toBe(wf!.playedSoundIds[0]);
    // Identity camera → camera-local == world. Pan landed at the firer's
    // position at fire time.
    expect(wf!.posCalls[0]!.x).toBe(firerPos.x);
    expect(wf!.posCalls[0]!.y).toBe(firerPos.y);
    expect(wf!.posCalls[0]!.z).toBe(firerPos.z);

    // --- projectile-impact side -----------------------------------------
    const hit = rec.projectileSfxHowls.hit;
    expect(hit, 'projectile-impact Howl was loaded').toBeDefined();
    expect(hit!.playedSoundIds).toHaveLength(1);
    expect(hit!.posCalls).toHaveLength(1);
    expect(hit!.posCalls[0]!.id).toBe(hit!.playedSoundIds[0]);
    // Sanity-check the impact x — should be ≤ targetPos.x (50) and
    // ≥ targetPos.x - hullRadius (50 - 8 = 42), since the projectile
    // intersects the target's hull sphere as it crosses the +x axis.
    const x = hit!.posCalls[0]!.x;
    expect(x).toBeLessThanOrEqual(targetPos.x);
    expect(x).toBeGreaterThanOrEqual(targetPos.x - 8);
    // Frigate vs frigate at y/z = 0 → impact stays on the x-axis line.
    expect(hit!.posCalls[0]!.y).toBe(0);
    expect(hit!.posCalls[0]!.z).toBe(0);

    // The near-miss whoosh and ship-explosion paths were NOT triggered
    // here — single-shot kill takes 80 / 8 = 10 hits to drop a frigate,
    // and we modeled exactly one hit. Lazy-load means the Howls were
    // never loaded.
    expect(rec.projectileSfxHowls.nearMiss).toBeUndefined();
    expect(rec.explosionHowls.small).toBeUndefined();
    expect(rec.explosionHowls.large).toBeUndefined();
  });
});

describe('camera transform applied (translated camera)', () => {
  test('weapon-fire pos is camera-local: world position offset by -cameraPosition', () => {
    const rec = fullRecording();
    resetBattleSfx({
      factory: rec.weaponFireFactory,
      explosionFactory: rec.explosionFactory,
      projectileSfxFactory: rec.projectileSfxFactory,
    });
    bootstrapBattleSfx();
    // Camera at (10, 0, 0) — matrixWorldInverse translates by -10.
    setActiveAudioCamera(translatedCamera(10, 0, 0));

    const world = createBattleWorld();
    const { firerPos } = stageFiringPair(world);

    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });

    const wf = rec.weaponFireHowls.frigate!;
    expect(wf.posCalls).toHaveLength(1);
    // Camera-local x = world x - 10. Firer at world (0, 0, 0) → camera
    // local (-10, 0, 0). A regression where applyMatrix4 is removed
    // would return (0, 0, 0) here.
    expect(wf.posCalls[0]!.x).toBeCloseTo(firerPos.x - 10);
    expect(wf.posCalls[0]!.y).toBeCloseTo(firerPos.y);
    expect(wf.posCalls[0]!.z).toBeCloseTo(firerPos.z);
  });
});

describe('no active camera → pos is a no-op', () => {
  test('SFX still play, but Howl.pos is never called', () => {
    const rec = fullRecording();
    resetBattleSfx({
      factory: rec.weaponFireFactory,
      explosionFactory: rec.explosionFactory,
      projectileSfxFactory: rec.projectileSfxFactory,
    });
    bootstrapBattleSfx();
    // No setActiveAudioCamera() — registry stays null.

    const world = createBattleWorld();
    stageFiringPair(world);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });

    const wf = rec.weaponFireHowls.frigate!;
    // Played, just unpanned — exactly the graceful-degradation
    // contract the spatial helper documents.
    expect(wf.playedSoundIds).toHaveLength(1);
    expect(wf.posCalls).toHaveLength(0);
  });
});
