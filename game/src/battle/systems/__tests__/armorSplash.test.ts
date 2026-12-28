// @vitest-environment node
//
// Headless suite for the armor + capital-splash combat mechanics (battle.md,
// Shots and damage). Same `node` pinning as the other battle/system suites
// (DOM-free per determinism.md).
//
// What this covers:
//   Armor (DamageSystem, ./damage.ts):
//     - a flat per-hit threshold subtracted from incoming damage
//     - the `minHitDamage` floor (armor never confers full immunity)
//     - frigate (armor 0) takes full damage; capital hulls shrug off chip
//   Splash (ProjectileSystem, ./projectile.ts):
//     - a capital shot lands on every other enemy within `splashRadius` of
//       the impact point (the anti-swarm counter)
//     - own-faction ships are never splashed (matches the primary hit test)
//     - ships outside the radius are untouched
//     - each splash victim's own armor is applied independently
//     - a single-target weapon (`splashRadius === 0`) hits only the primary
//
// Values are pulled from `core/balance.ts` (armorFor / minHitDamage /
// weaponFor) rather than hardcoded, so a future rebalance of the ladders
// doesn't silently invalidate these assertions — they assert the *mechanic*,
// not a frozen number.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus, type AudioEvents } from '@audio/bus';
import { armorFor, minHitDamage, weaponFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { applyDamage } from '../damage';
import { projectileSystem } from '../projectile';
import { addShipEntity } from '../../spawn';
import { createBattleWorld, type BattleWorld } from '../../world';

// Returns the entity narrowed to the `applyDamage` target shape (it always
// has position/hp/renderable via `addShipEntity`) so the armor tests can pass
// the handle straight into `applyDamage` and read `.hp.current` without a
// per-call cast — same `Parameters<typeof applyDamage>[1]` cast the sibling
// damage suite uses for direct applyDamage calls.
function addShip(
  world: BattleWorld,
  shipClass: ShipClassId,
  faction: FactionId,
  position: { x: number; y: number; z: number },
  hp?: { current: number; max: number },
): Parameters<typeof applyDamage>[1] {
  return addShipEntity(world, {
    factionId: faction,
    shipClass,
    position,
    heading: { x: 1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: hp ?? { current: 100000, max: 100000 }, // large so it survives to inspect hp
  }) as Parameters<typeof applyDamage>[1];
}

// Spawn a projectile already sitting on top of `target` so it resolves a hit
// on the first ProjectileSystem pass (hull spheres include distance 0).
function addProjectile(
  world: BattleWorld,
  ownerFaction: FactionId,
  damage: number,
  splashRadius: number,
  position: { x: number; y: number; z: number },
): void {
  world.add({
    position: { ...position },
    velocity: { x: 0, y: 0, z: 0 },
    projectile: {
      ownerFaction,
      damage,
      targetEntityId: -1,
      expiresAtTick: 100,
      splashRadius,
    },
  });
}

function captureDestroyed(): {
  events: Array<AudioEvents['ship.destroyed']>;
  detach(): void;
} {
  const events: Array<AudioEvents['ship.destroyed']> = [];
  const handler = (e: AudioEvents['ship.destroyed']): void => {
    events.push(e);
  };
  audioBus.on('ship.destroyed', handler);
  return {
    events,
    detach() {
      audioBus.off('ship.destroyed', handler);
    },
  };
}

beforeEach(() => {
  audioBus.all.clear();
});
afterEach(() => {
  audioBus.all.clear();
});

describe('battle/systems/damage — armor mitigation', () => {
  test('armor is subtracted from each incoming hit (capital shrugs off chip)', () => {
    const world = createBattleWorld();
    const destroyer = addShip(world, 'destroyer', 'marshalate', { x: 0, y: 0, z: 0 });
    const frigateDamage = weaponFor('frigate').damage;
    const before = destroyer.hp!.current;

    applyDamage(world, destroyer, frigateDamage);

    // effective = max(minHitDamage, frigateDamage - destroyerArmor)
    const expected = Math.max(minHitDamage, frigateDamage - armorFor('destroyer'));
    expect(destroyer.hp!.current).toBe(before - expected);
    // With the shipped ladder (8 dmg vs 8 armor) the capital takes only the
    // floor — the swarm's DPS collapses against armor.
    expect(expected).toBe(minHitDamage);
  });

  test('frigate (armor 0) takes full damage', () => {
    const world = createBattleWorld();
    const frigate = addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 });
    expect(armorFor('frigate')).toBe(0);
    const before = frigate.hp!.current;

    applyDamage(world, frigate, 30);
    expect(frigate.hp!.current).toBe(before - 30);
  });

  test('heavier shot still bites through armor (cruiser vs destroyer)', () => {
    const world = createBattleWorld();
    const destroyer = addShip(world, 'destroyer', 'marshalate', { x: 0, y: 0, z: 0 });
    const cruiserDamage = weaponFor('cruiser').damage;
    const before = destroyer.hp!.current;

    applyDamage(world, destroyer, cruiserDamage);
    const expected = Math.max(minHitDamage, cruiserDamage - armorFor('destroyer'));
    expect(destroyer.hp!.current).toBe(before - expected);
    expect(expected).toBeGreaterThan(minHitDamage); // not floored — it bites
  });

  test('minHitDamage floor — armor never confers full immunity', () => {
    const world = createBattleWorld();
    const destroyer = addShip(world, 'destroyer', 'marshalate', { x: 0, y: 0, z: 0 });
    const before = destroyer.hp!.current;

    // Damage strictly below armor would clamp to <=0 without the floor.
    applyDamage(world, destroyer, armorFor('destroyer') - 1);
    expect(destroyer.hp!.current).toBe(before - minHitDamage);
  });

  test('armor applies through the full ProjectileSystem hit path', () => {
    const world = createBattleWorld();
    const destroyer = addShip(world, 'destroyer', 'marshalate', { x: 0, y: 0, z: 0 });
    const frigateDamage = weaponFor('frigate').damage;
    const before = destroyer.hp!.current;

    addProjectile(world, 'charter', frigateDamage, 0, { x: 0, y: 0, z: 0 });
    projectileSystem(world, 1, { currentTick: 0 });

    const expected = Math.max(minHitDamage, frigateDamage - armorFor('destroyer'));
    expect(destroyer.hp!.current).toBe(before - expected);
  });
});

describe('battle/systems/projectile — capital splash', () => {
  const DESTROYER_SPLASH = weaponFor('destroyer').splashRadius;

  test('a capital shot clears a clustered enemy swarm', () => {
    const world = createBattleWorld();
    // Real frigate HP (80) so the destroyer's 80-damage shot one-shots each.
    const frigateHp = (): { current: number; max: number } => ({ current: 80, max: 80 });
    // Primary at origin; two more enemy frigates inside the blast; one well
    // outside it.
    addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 }, frigateHp()); // primary
    addShip(world, 'frigate', 'marshalate', { x: DESTROYER_SPLASH * 0.3, y: 0, z: 0 }, frigateHp());
    addShip(world, 'frigate', 'marshalate', { x: DESTROYER_SPLASH * 0.6, y: 0, z: 0 }, frigateHp());
    const farFrigate = addShip(
      world,
      'frigate',
      'marshalate',
      { x: DESTROYER_SPLASH + 50, y: 0, z: 0 },
      frigateHp(),
    );

    const capture = captureDestroyed();
    addProjectile(world, 'charter', weaponFor('destroyer').damage, DESTROYER_SPLASH, {
      x: 0,
      y: 0,
      z: 0,
    });
    projectileSystem(world, 1, { currentTick: 0 });

    // Primary + the two in-radius frigates die; the far one survives untouched.
    expect(capture.events).toHaveLength(3);
    expect(farFrigate.hp!.current).toBe(80);
    capture.detach();
  });

  test('splash never hits own-faction ships', () => {
    const world = createBattleWorld();
    addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 }); // primary (enemy)
    const friendly = addShip(world, 'frigate', 'charter', {
      x: DESTROYER_SPLASH * 0.4,
      y: 0,
      z: 0,
    });
    const friendlyBefore = friendly.hp!.current;

    addProjectile(world, 'charter', weaponFor('destroyer').damage, DESTROYER_SPLASH, {
      x: 0,
      y: 0,
      z: 0,
    });
    projectileSystem(world, 1, { currentTick: 0 });

    expect(friendly.hp!.current).toBe(friendlyBefore); // untouched
  });

  test('ships outside the blast radius are untouched', () => {
    const world = createBattleWorld();
    addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 }); // primary
    const outside = addShip(world, 'frigate', 'marshalate', {
      x: DESTROYER_SPLASH + 1,
      y: 0,
      z: 0,
    });
    const outsideBefore = outside.hp!.current;

    addProjectile(world, 'charter', weaponFor('destroyer').damage, DESTROYER_SPLASH, {
      x: 0,
      y: 0,
      z: 0,
    });
    projectileSystem(world, 1, { currentTick: 0 });

    expect(outside.hp!.current).toBe(outsideBefore);
  });

  test("each splash victim's own armor is applied independently", () => {
    const world = createBattleWorld();
    const damage = weaponFor('destroyer').damage;
    addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 }); // primary
    const cruiser = addShip(world, 'cruiser', 'marshalate', {
      x: DESTROYER_SPLASH * 0.5,
      y: 0,
      z: 0,
    });
    const cruiserBefore = cruiser.hp!.current;

    addProjectile(world, 'charter', damage, DESTROYER_SPLASH, { x: 0, y: 0, z: 0 });
    projectileSystem(world, 1, { currentTick: 0 });

    const expected = Math.max(minHitDamage, damage - armorFor('cruiser'));
    expect(cruiser.hp!.current).toBe(cruiserBefore - expected);
  });

  test('a single-target weapon (splashRadius 0) hits only the primary', () => {
    const world = createBattleWorld();
    addShip(world, 'frigate', 'marshalate', { x: 0, y: 0, z: 0 }); // primary
    const neighbour = addShip(world, 'frigate', 'marshalate', { x: 5, y: 0, z: 0 });
    const neighbourBefore = neighbour.hp!.current;

    // Frigate weapon — splashRadius 0. Even a point-blank neighbour is spared.
    expect(weaponFor('frigate').splashRadius).toBe(0);
    addProjectile(world, 'charter', weaponFor('frigate').damage, 0, { x: 0, y: 0, z: 0 });
    projectileSystem(world, 1, { currentTick: 0 });

    expect(neighbour.hp!.current).toBe(neighbourBefore);
  });
});
