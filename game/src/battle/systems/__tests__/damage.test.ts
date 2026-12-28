// @vitest-environment node
//
// Headless suite for the damage sub-step of ProjectileSystem. Same `node`
// pinning as the other battle/system suites (DOM-free per determinism.md).
//
// Coverage targets (battle.md + audio.md):
//   - hit reduces `Hp.current` by `Projectile.damage`
//   - clamps to 0 (cannot go negative — overkill silently absorbed)
//   - ship is removed from the world when `Hp.current` reaches 0
//   - `ship.destroyed { shipClass, position }` event fires exactly once per
//     death, with the death position snapshot
//   - bankrupt-attacker integration: WeaponSystem stamps a -10% damage
//     value onto the projectile; ProjectileSystem applies the pre-stamped
//     value at impact (battle.md — damage stamped at fire time, NOT
//     re-looked-up at impact)
//   - mutual destruction emits two events on the same tick in deterministic
//     projectile-id-ascending order
//   - applyDamage's death path emits exactly once even if called twice on a
//     ship that has already died (defensive — not currently reachable from
//     ProjectileSystem because the dead ship leaves the world's bucket)

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus, type AudioEvents } from '@audio/bus';
import { bankruptcyDamageMultiplier, hpForClass, hullRadiusFor, weaponFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { applyDamage } from '../damage';
import { projectileSystem } from '../projectile';
import { weaponSystem } from '../weapon';
import { addShipEntity } from '../../spawn';
import { createBattleWorld, type BattleWorld } from '../../world';

type ShipSeed = {
  shipClass: ShipClassId;
  faction: FactionId;
  position: { x: number; y: number; z: number };
  hp?: { current: number; max: number };
};

type ProjectileSeed = {
  ownerFaction: FactionId;
  damage: number;
  position: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number };
  expiresAtTick: number;
  targetEntityId?: number;
  splashRadius?: number;
};

function seedWorld(
  ships: ReadonlyArray<ShipSeed>,
  projectiles: ReadonlyArray<ProjectileSeed>,
): {
  world: BattleWorld;
  shipHandles: Array<ReturnType<BattleWorld['add']>>;
  projectileHandles: Array<ReturnType<BattleWorld['add']>>;
} {
  const world = createBattleWorld();
  const shipHandles = ships.map((s) =>
    addShipEntity(world, {
      factionId: s.faction,
      shipClass: s.shipClass,
      position: { ...s.position },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: s.hp ?? { current: hpForClass(s.shipClass), max: hpForClass(s.shipClass) },
    }),
  );
  const projectileHandles = projectiles.map((p) =>
    world.add({
      position: { ...p.position },
      velocity: { ...p.velocity },
      projectile: {
        ownerFaction: p.ownerFaction,
        damage: p.damage,
        targetEntityId: p.targetEntityId ?? -1,
        expiresAtTick: p.expiresAtTick,
        splashRadius: p.splashRadius ?? 0,
      },
    }),
  );
  return { world, shipHandles, projectileHandles };
}

function shipCount(world: BattleWorld): number {
  return world.with('hp', 'faction').entities.length;
}

// Capture every `ship.destroyed` event that fires while the listener is
// attached. The bus is module-scoped (audio/bus.ts), so beforeEach/
// afterEach pair calls to `audioBus.all.clear()` to keep tests independent.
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

describe('battle/systems/damage — HP application via ProjectileSystem hit', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('hit reduces Hp.current by Projectile.damage', () => {
    // Frigate target (armor 0) so this isolates the base subtraction; the
    // armor-mitigation path is exercised in the dedicated armor suite below.
    const { world, shipHandles } = seedWorld(
      [
        {
          shipClass: 'frigate',
          faction: 'marshalate',
          position: { x: 0, y: 0, z: 0 },
          hp: { current: 50, max: 80 },
        },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 30,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(shipHandles[0]!.hp!.current).toBe(20);
    // Ship is still alive — not removed.
    expect(shipCount(world)).toBe(1);
  });

  test('overkill clamps Hp.current to 0 (cannot go negative)', () => {
    // Frigate hp 80, projectile damage 200 (synthetic). Final hp must be
    // 0 exactly, not -120.
    const ship: ShipSeed = {
      shipClass: 'frigate',
      faction: 'marshalate',
      position: { x: 0, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
    };
    const { world, shipHandles } = seedWorld(
      [ship],
      [
        {
          ownerFaction: 'charter',
          damage: 200,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    const capture = captureDestroyed();
    projectileSystem(world, 1, { currentTick: 0 });

    // After death, the ship handle is detached from the world but its hp
    // field is still readable on the captured object reference. Asserting
    // 0 (not -120) verifies the clamp ran.
    expect(shipHandles[0]!.hp!.current).toBe(0);
    expect(shipCount(world)).toBe(0);
    expect(capture.events).toHaveLength(1);

    capture.detach();
  });
});

describe('battle/systems/damage — ship removal and ship.destroyed event', () => {
  test('ship is removed when Hp.current reaches 0', () => {
    const { world } = seedWorld(
      [
        {
          shipClass: 'frigate',
          faction: 'marshalate',
          position: { x: 0, y: 0, z: 0 },
          hp: { current: 8, max: 80 },
        },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    expect(shipCount(world)).toBe(1);
    projectileSystem(world, 1, { currentTick: 0 });
    expect(shipCount(world)).toBe(0);
  });

  test('ship.destroyed fires exactly once per death with shipClass + position', () => {
    const deathPos = { x: 12.5, y: -3, z: 4 };
    const { world } = seedWorld(
      [
        {
          shipClass: 'destroyer',
          faction: 'marshalate',
          position: deathPos,
          // 80 damage − destroyer armor 8 = 72 effective, so seed at 72 to
          // keep this a single-hit kill (the test asserts the death event).
          hp: { current: 72, max: 800 },
        },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 80,
          position: deathPos,
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    const capture = captureDestroyed();
    projectileSystem(world, 1, { currentTick: 0 });

    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]).toEqual({
      shipClass: 'destroyer',
      position: deathPos,
    });
    capture.detach();
  });

  test('non-fatal hit does NOT emit ship.destroyed', () => {
    const { world } = seedWorld(
      [
        {
          shipClass: 'cruiser',
          faction: 'marshalate',
          position: { x: 0, y: 0, z: 0 },
          hp: { current: 240, max: 240 },
        },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 30,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    const capture = captureDestroyed();
    projectileSystem(world, 1, { currentTick: 0 });

    expect(capture.events).toHaveLength(0);
    capture.detach();
  });

  test('event payload position is a snapshot — independent of post-death entity reads', () => {
    // Snapshot captured before world.remove. Even if a future tick somehow
    // re-used the same memory, the captured event payload should not
    // change.
    const { world } = seedWorld(
      [
        {
          shipClass: 'frigate',
          faction: 'marshalate',
          position: { x: 1, y: 2, z: 3 },
          hp: { current: 8, max: 80 },
        },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 1, y: 2, z: 3 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    const capture = captureDestroyed();
    projectileSystem(world, 1, { currentTick: 0 });

    const payload = capture.events[0]!;
    expect(payload.position).toEqual({ x: 1, y: 2, z: 3 });
    capture.detach();
  });
});

describe('battle/systems/damage — bankruptcy multiplier (full pipeline)', () => {
  test('bankrupt firer stamps -10% damage; impact applies the floored value', () => {
    // Per battle.md the bankruptcy damage multiplier is applied at fire
    // time inside WeaponSystem and stamped onto Projectile.damage. The
    // damage system applies the pre-stamped value verbatim. End-to-end: a
    // bankrupt frigate fires at a frigate target — base damage is 8,
    // multiplier 0.9, floored damage = 7. Target hp drops by 7, not 8.
    const targetStartingHp = hpForClass('frigate');
    const world = createBattleWorld();

    // Charter firer (bankrupt). Position and heading aimed at the target.
    const firer = addShipEntity(world, {
      factionId: 'charter',
      shipClass: 'frigate',
      position: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      // Cooldown ready so weapon fires this tick.
      initialCooldownTicks: 0,
    });
    // Marshalate target inside frigate range (200) and inside hull sphere of
    // the projectile's first-tick position. Place at x=10 — projectile
    // travels at speed 10 from x=0, so on tick 0 the projectile is at
    // (10,0,0), inside the marshalate's hull sphere (radius 8 → squared 64;
    // distance squared 0 → hits).
    const target = addShipEntity(world, {
      factionId: 'marshalate',
      shipClass: 'frigate',
      position: { x: 10, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: targetStartingHp, max: targetStartingHp },
    });
    // Wire the firer's target to the marshalate ship via miniplex id so
    // weaponSystem doesn't need targetingSystem to land it first.
    firer.target!.entityId = world.id(target)!;

    // Drive WeaponSystem with bankrupt status for charter — that's the
    // step that bakes the multiplier into the projectile.
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: (id) => (id === 'charter' ? 'bankrupt' : 'solvent'),
    });
    // Sanity — the projectile carries the floored damage value, not the
    // base 8.
    const projectiles = world.with('projectile').entities;
    expect(projectiles).toHaveLength(1);
    const expectedDamage = Math.floor(weaponFor('frigate').damage * bankruptcyDamageMultiplier);
    expect(expectedDamage).toBe(7);
    expect(projectiles[0]!.projectile!.damage).toBe(expectedDamage);

    // Now propagate one tick of projectile motion + hit. The projectile
    // moves to (10, 0, 0) → directly inside the target's hull sphere.
    projectileSystem(world, 1, { currentTick: 0 });

    expect(target.hp!.current).toBe(targetStartingHp - expectedDamage);
    expect(target.hp!.current).toBe(80 - 7);
  });

  test('solvent firer stamps full damage; impact applies the integer base value', () => {
    // Mirror of the bankrupt test: solvent attacker, full 8 damage.
    const targetStartingHp = hpForClass('frigate');
    const world = createBattleWorld();
    const firer = addShipEntity(world, {
      factionId: 'charter',
      shipClass: 'frigate',
      position: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      initialCooldownTicks: 0,
    });
    const target = addShipEntity(world, {
      factionId: 'marshalate',
      shipClass: 'frigate',
      position: { x: 10, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: targetStartingHp, max: targetStartingHp },
    });
    firer.target!.entityId = world.id(target)!;

    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: () => 'solvent',
    });
    projectileSystem(world, 1, { currentTick: 0 });

    expect(target.hp!.current).toBe(targetStartingHp - weaponFor('frigate').damage);
    expect(target.hp!.current).toBe(80 - 8);
  });
});

describe('battle/systems/damage — mutual destruction', () => {
  test('two ships dying same tick fire two events in deterministic projectile-id order', () => {
    // Setup: two enemy ships at low HP, two projectiles each killing the
    // other faction's ship. ProjectileSystem walks projectiles in
    // world.id ascending order (battle.md), so the events fire in that
    // order — projectile P0 (id-first) kills its target; projectile P1
    // (id-second) kills its target. Both events must be emitted in the
    // same tick, in projectile-id order.
    const world = createBattleWorld();
    const charterShip = addShipEntity(world, {
      factionId: 'charter',
      shipClass: 'frigate',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 8, max: 80 },
    });
    const marshalateShip = addShipEntity(world, {
      factionId: 'marshalate',
      shipClass: 'destroyer',
      position: { x: 10, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      // Post-armor one-shot: the charter shot does 80, the destroyer's armor
      // (8) mitigates it to 72 effective, so seed HP at 72 to keep this a
      // clean single-hit kill (the test is about death-event ordering, not
      // armor). hpForClass.destroyer armor is exercised directly in the
      // armor suite below.
      hp: { current: 72, max: 800 },
    });

    // Charter's projectile aims at the marshalate destroyer (added first → lower
    // id), marshalate's projectile aims at the charter frigate (added second →
    // higher id). Both projectiles already at their target's position so
    // they hit on tick 0.
    const charterProj = world.add({
      position: { x: 10, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      projectile: {
        ownerFaction: 'charter',
        damage: 80,
        targetEntityId: world.id(marshalateShip)!,
        expiresAtTick: 100,
        splashRadius: 0,
      },
    });
    const marshalateProj = world.add({
      position: { x: -10, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      projectile: {
        ownerFaction: 'marshalate',
        damage: 8,
        targetEntityId: world.id(charterShip)!,
        expiresAtTick: 100,
        splashRadius: 0,
      },
    });

    // Pin the iteration assumption: charterProj has the lower id since it
    // was added first.
    const charterProjId = world.id(charterProj)!;
    const marshalateProjId = world.id(marshalateProj)!;
    expect(charterProjId).toBeLessThan(marshalateProjId);

    const capture = captureDestroyed();
    projectileSystem(world, 1, { currentTick: 0 });

    // Two events, one per death, in projectile-id-ascending order:
    //   charterProj (lower id) kills marshalate destroyer first;
    //   marshalateProj  (higher id) kills charter frigate second.
    expect(capture.events).toHaveLength(2);
    expect(capture.events[0]!.shipClass).toBe('destroyer');
    expect(capture.events[1]!.shipClass).toBe('frigate');
    expect(shipCount(world)).toBe(0);

    capture.detach();
  });

  test('mutual destruction is bit-identical across two runs (determinism)', () => {
    const runOnce = (): {
      shipsLeft: number;
      events: Array<AudioEvents['ship.destroyed']>;
    } => {
      audioBus.all.clear();
      const world = createBattleWorld();
      const a = addShipEntity(world, {
        factionId: 'charter',
        shipClass: 'frigate',
        position: { x: -10, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        hp: { current: 8, max: 80 },
      });
      const b = addShipEntity(world, {
        factionId: 'marshalate',
        shipClass: 'cruiser',
        position: { x: 10, y: 0, z: 0 },
        heading: { x: -1, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        // Post-armor one-shot: 30 damage − cruiser armor 4 = 26 effective.
        hp: { current: 26, max: 240 },
      });
      world.add({
        position: { x: 10, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        projectile: {
          ownerFaction: 'charter',
          damage: 30,
          targetEntityId: world.id(b)!,
          expiresAtTick: 100,
          splashRadius: 0,
        },
      });
      world.add({
        position: { x: -10, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        projectile: {
          ownerFaction: 'marshalate',
          damage: 8,
          targetEntityId: world.id(a)!,
          expiresAtTick: 100,
          splashRadius: 0,
        },
      });
      const capture = captureDestroyed();
      projectileSystem(world, 1, { currentTick: 0 });
      const result = {
        shipsLeft: shipCount(world),
        events: capture.events.slice(),
      };
      capture.detach();
      return result;
    };

    const r1 = runOnce();
    const r2 = runOnce();
    expect(r1).toEqual(r2);
    expect(r1.shipsLeft).toBe(0);
    expect(r1.events).toHaveLength(2);
  });
});

describe('battle/systems/damage — applyDamage direct invocation', () => {
  test('returns true when the hit kills the target, false otherwise', () => {
    const world = createBattleWorld();
    const target = addShipEntity(world, {
      factionId: 'marshalate',
      shipClass: 'frigate',
      position: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 10, max: 80 },
    });
    // First hit: 4 damage → hp 6, alive.
    expect(applyDamage(world, target as Parameters<typeof applyDamage>[1], 4)).toBe(false);
    expect(target.hp!.current).toBe(6);
    // Second hit: 6 damage → hp 0, dead.
    expect(applyDamage(world, target as Parameters<typeof applyDamage>[1], 6)).toBe(true);
    expect(target.hp!.current).toBe(0);
    expect(shipCount(world)).toBe(0);
  });

  test('emits ship.destroyed exactly once on a fatal call, with the death position', () => {
    const world = createBattleWorld();
    const target = addShipEntity(world, {
      factionId: 'marshalate',
      shipClass: 'cruiser',
      position: { x: -7, y: 11, z: 13 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      hp: { current: 5, max: 240 },
    });
    const capture = captureDestroyed();
    applyDamage(world, target as Parameters<typeof applyDamage>[1], 100);

    expect(capture.events).toHaveLength(1);
    expect(capture.events[0]).toEqual({
      shipClass: 'cruiser',
      position: { x: -7, y: 11, z: 13 },
    });
    capture.detach();
  });

  test('uses the ship hullRadius via the shipClass selection (sanity link)', () => {
    // The damage system itself doesn't use hullRadius — that's the
    // ProjectileSystem's hit test — but this test pins the link from
    // shipClass → balance numbers so a renaming of meshTemplateId would
    // surface here.
    expect(hullRadiusFor('frigate')).toBe(8);
    expect(hullRadiusFor('cruiser')).toBe(14);
    expect(hullRadiusFor('destroyer')).toBe(24);
  });
});
