// @vitest-environment node
//
// Mid-battle snapshot codec (persistence.md). Proves the inner `SavedBattle`
// shape round-trips a live battle ECS world and, crucially, that a rehydrated
// world is byte-identical to the one that was saved: load → tick once produces
// the same state as the same world ticked once WITHOUT saving (the
// resume-determinism regression contract).
//
// Pure Node — no scene/Session needed here; the world is driven through the
// battle systems directly. The scene/fresh-Session reconstruction is covered
// by battleResume.test.ts.

import { describe, expect, test } from 'vitest';

import { hullRadiusFor, weaponFor } from '@core/balance';
import { fnv1a64Hex } from '@core/replay/hash';
import { createClock } from '@core/clock';
import type { BattleConfig, FactionId, ShipClassId, ShipInstance } from '@core/types';

import { createBattleScene } from '@battle/scene';
import { materializeBattle } from '@battle/spawn';
import { movementSystem } from '@battle/systems/movement';
import { projectileSystem } from '@battle/systems/projectile';
import { targetingSystem } from '@battle/systems/targeting';
import { allSolventFactionStatus, weaponSystem } from '@battle/systems/weapon';
import { createBattleWorld, type BattleWorld } from '@battle/world';

import { rehydrateBattleWorld, serializeBattleWorld } from '../battleCodec';

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

const HP_BY_CLASS: Record<ShipClassId, number> = {
  frigate: 80,
  cruiser: 240,
  destroyer: 800,
};

function ship(id: string, shipClass: ShipClassId, xp = 0): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: HP_BY_CLASS[shipClass], max: HP_BY_CLASS[shipClass] },
    xp,
  };
}

function faction(id: FactionId, prefix: string, n: number) {
  const ships: ShipInstance[] = [];
  for (let i = 0; i < n; i++) {
    const cls: ShipClassId = i % 3 === 0 ? 'frigate' : i % 3 === 1 ? 'cruiser' : 'destroyer';
    // Distinct, non-zero xp per ship so the serialized xp surface is exercised.
    ships.push(ship(`${prefix}-${i.toString().padStart(2, '0')}`, cls, (i % 3) + 1));
  }
  return { id, ships };
}

// 12 v 12, mixed classes — runs hot enough that 40 ticks leaves a mid-battle
// world with survivors, in-flight projectiles, and at least one death (so the
// dangling-target path is exercised).
const CONFIG: BattleConfig = {
  seed: 0xdeadbeef,
  factions: [faction('charter', 'e', 12), faction('marshalate', 'r', 12)],
  systemContext: {
    hazards: [],
    bounds: { min: { x: -500, y: -500, z: -500 }, max: { x: 500, y: 500, z: 500 } },
  },
};

// Drive one tick through the canonical battle system order (battle.md),
// matching what `BattleScene.onTick` runs.
function tickWorld(world: BattleWorld, tick: number): void {
  targetingSystem(world, 1);
  movementSystem(world, 1);
  weaponSystem(world, 1, { currentTick: tick, factionStatus: allSolventFactionStatus });
  projectileSystem(world, 1, { currentTick: tick });
}

// A mid-battle world built via the canonical spawn + N ticks of combat.
function midBattleWorld(ticks: number): BattleWorld {
  const world = createBattleWorld();
  materializeBattle(world, CONFIG);
  for (let t = 0; t < ticks; t++) tickWorld(world, t);
  return world;
}

// The resume comparison "hash": a digest over the id-sorted serialized form.
// Insertion-order-independent (unlike the bucket-order replay canary hash), so
// it matches across a live world and a rehydrated one whose miniplex bucket
// order differs but whose ids + component state are identical.
function battleStateHash(world: BattleWorld): string {
  return fnv1a64Hex(JSON.stringify(serializeBattleWorld(world)));
}

// -----------------------------------------------------------------------------
// Round-trip
// -----------------------------------------------------------------------------

describe('battleCodec — serialize / rehydrate round-trip', () => {
  test('a JSON round-trip rehydrates a structurally-identical world', () => {
    const world = midBattleWorld(40);
    const snapshot = serializeBattleWorld(world);

    // Through the JSON boundary (which the real save uses).
    const decoded = JSON.parse(JSON.stringify(snapshot));
    const rehydrated = rehydrateBattleWorld(decoded);

    // The id-sorted serialized form of the rehydrated world equals the original
    // snapshot (statics rederived, ids + counter reproduced).
    expect(serializeBattleWorld(rehydrated)).toEqual(snapshot);
  });

  test('entities are sorted by id ascending', () => {
    const snapshot = serializeBattleWorld(midBattleWorld(25));
    const ids = snapshot.entities.map((e) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  test('static per-class fields are NOT serialized but ARE rederived', () => {
    const snapshot = serializeBattleWorld(midBattleWorld(20));
    // No serialized ship carries weapon / hullRadius / hp.max / renderable.
    for (const e of snapshot.entities) {
      const c = e.components as Record<string, unknown>;
      expect(c).not.toHaveProperty('weapon');
      expect(c).not.toHaveProperty('hullRadius');
      expect(c).not.toHaveProperty('renderable');
      if (c.hp !== undefined) {
        expect(c.hp).not.toHaveProperty('hp.max');
        expect((c.hp as { hp: Record<string, unknown> }).hp).not.toHaveProperty('max');
      }
    }
    // After rehydration the statics are back, rederived from shipClass.
    const world = rehydrateBattleWorld(snapshot);
    const someShip = world.with('shipInstanceLink', 'weapon', 'hullRadius', 'hp', 'renderable')
      .entities[0];
    expect(someShip).toBeDefined();
    const shipClass = someShip!.renderable!.meshTemplateId;
    expect(someShip!.weapon).toEqual(weaponFor(shipClass));
    expect(someShip!.hullRadius).toBe(hullRadiusFor(shipClass));
    expect(someShip!.hp!.max).toBe(HP_BY_CLASS[shipClass]);
  });

  test('miniplex entity ids are reproduced verbatim on rehydration', () => {
    const snapshot = serializeBattleWorld(midBattleWorld(30));
    const world = rehydrateBattleWorld(snapshot);
    for (const se of snapshot.entities) {
      const entity = world.entity(se.id);
      expect(entity).toBeDefined();
      expect(world.id(entity!)).toBe(se.id);
    }
    // The id high-water mark is restored so new entities get the same next id.
    const fresh = world.add({ position: { x: 0, y: 0, z: 0 } });
    expect(world.id(fresh)).toBe(snapshot.nextEntityId);
  });

  test('forces arbitrary, NON-contiguous ids (gaps a naive re-add could not reproduce)', () => {
    // Hand-built snapshot with deliberate gaps in the id space — the shape a
    // mid-battle world has after ships die and free their ids. Sequential
    // re-insertion would assign 0,1,2,…; only id forcing can reproduce these.
    const snapshot = {
      nextEntityId: 50,
      entities: [
        {
          id: 3,
          components: {
            position: { position: { x: 1, y: 0, z: 2 } },
            velocity: { velocity: { x: 0, y: 0, z: 0 } },
            heading: { heading: { x: 1, y: 0, z: 0 } },
            hp: { hp: { current: 40 } },
            faction: { faction: 'charter' as FactionId },
            target: { target: { entityId: 17 } },
            cooldown: { cooldown: { ticksRemaining: 2 } },
            shipInstanceId: 'e-00',
            shipInstanceXp: 1,
            shipClass: 'frigate' as ShipClassId,
          },
        },
        {
          id: 17,
          components: {
            position: { position: { x: -1, y: 0, z: -2 } },
            velocity: { velocity: { x: 0, y: 0, z: 0 } },
            heading: { heading: { x: -1, y: 0, z: 0 } },
            hp: { hp: { current: 200 } },
            faction: { faction: 'marshalate' as FactionId },
            target: { target: { entityId: 3 } },
            cooldown: { cooldown: { ticksRemaining: 0 } },
            shipInstanceId: 'r-00',
            shipInstanceXp: 2,
            shipClass: 'cruiser' as ShipClassId,
          },
        },
        {
          id: 42,
          components: {
            position: { position: { x: 0, y: 0, z: 0 } },
            velocity: { velocity: { x: 4, y: 0, z: 0 } },
            projectile: {
              ownerFaction: 'charter' as FactionId,
              damage: 12,
              targetEntityId: 17,
              expiresAtTick: 99,
            },
          },
        },
      ],
    };
    const world = rehydrateBattleWorld(JSON.parse(JSON.stringify(snapshot)));
    expect(world.id(world.entity(3)!)).toBe(3);
    expect(world.id(world.entity(17)!)).toBe(17);
    expect(world.id(world.entity(42)!)).toBe(42);
    // Both ships' targets resolve (both are live), preserved through the gap.
    expect(world.entity(3)!.target!.entityId).toBe(17);
    expect(world.entity(17)!.target!.entityId).toBe(3);
    // Round-trips back to the exact same id-sorted form.
    expect(serializeBattleWorld(world)).toEqual(snapshot);
  });

  test('id forcing self-validates against the miniplex internal shape (guard)', () => {
    // `rehydrateIntoWorld` writes miniplex's private id maps and then verifies
    // the result through the PUBLIC api (`world.id`). If a miniplex upgrade ever
    // renames those internals, that self-check throws here rather than silently
    // letting resume diverge. This test pins that tripwire.
    const snapshot = serializeBattleWorld(midBattleWorld(15));
    expect(() => rehydrateBattleWorld(snapshot)).not.toThrow();
  });
});

// -----------------------------------------------------------------------------
// Resume determinism (persistence.md)
// -----------------------------------------------------------------------------

describe('battleCodec — resume determinism', () => {
  test('load → tick once equals the same state ticked once without saving', () => {
    const RESUME_TICK = 40;

    // The world at tick T, snapshotted.
    const world = midBattleWorld(RESUME_TICK);
    const snapshot = JSON.parse(JSON.stringify(serializeBattleWorld(world)));

    // Baseline: the never-saved world ticked once more.
    tickWorld(world, RESUME_TICK);
    const baseline = battleStateHash(world);

    // Resumed: rehydrate the snapshot and tick once with the identical inputs.
    const rehydrated = rehydrateBattleWorld(snapshot);
    tickWorld(rehydrated, RESUME_TICK);
    const resumed = battleStateHash(rehydrated);

    expect(resumed).toBe(baseline);
    // And byte-identical structurally (stronger than the digest alone).
    expect(serializeBattleWorld(rehydrated)).toEqual(serializeBattleWorld(world));
  });

  test('determinism holds across several resume ticks', () => {
    const world = midBattleWorld(35);
    const snapshot = JSON.parse(JSON.stringify(serializeBattleWorld(world)));
    const rehydrated = rehydrateBattleWorld(snapshot);

    for (let t = 35; t < 45; t++) {
      tickWorld(world, t);
      tickWorld(rehydrated, t);
    }
    expect(serializeBattleWorld(rehydrated)).toEqual(serializeBattleWorld(world));
  });

  test('a dangling ship target is dropped to null on rehydration', () => {
    // Build a snapshot, then hand-craft a dangling target: point a ship at an
    // entity id that is not present in the snapshot. The rehydrated ship must
    // come back with target null rather than a phantom reference.
    const snapshot = serializeBattleWorld(midBattleWorld(20));
    const shipIdx = snapshot.entities.findIndex((e) => e.components.target !== undefined);
    expect(shipIdx).toBeGreaterThanOrEqual(0); // the fixture has live ships with targets
    const shipEntity = snapshot.entities[shipIdx]!;
    const missingId = Math.max(...snapshot.entities.map((e) => e.id)) + 999;
    const withDangling = {
      ...snapshot,
      entities: snapshot.entities.map((e, i) =>
        i === shipIdx
          ? { ...e, components: { ...e.components, target: { target: { entityId: missingId } } } }
          : e,
      ),
    };
    const world = rehydrateBattleWorld(JSON.parse(JSON.stringify(withDangling)));
    const ship = world.entity(shipEntity.id);
    expect(ship).toBeDefined();
    expect(ship!.target).toBeDefined();
    expect(ship!.target!.entityId).toBeNull();
  });
});

// -----------------------------------------------------------------------------
// Smoke: drives a real BattleScene to be sure the codec sees a production-shaped
// world (the scene path is what `collectActiveBattles` snapshots).
// -----------------------------------------------------------------------------

describe('battleCodec — over a live BattleScene world', () => {
  test('snapshots a scene world and rehydrates it deterministically', () => {
    const clock = createClock({ now: () => 0, schedule: () => {}, tickHz: 100 });
    const scene = createBattleScene({ config: CONFIG, clock });
    for (let t = 0; t < 30; t++) scene.tick(t);

    const snapshot = serializeBattleWorld(scene.world);
    expect(snapshot.entities.length).toBe(scene.world.size);
    expect(snapshot.nextEntityId).toBeGreaterThan(0);

    const rehydrated = rehydrateBattleWorld(JSON.parse(JSON.stringify(snapshot)));
    expect(serializeBattleWorld(rehydrated)).toEqual(snapshot);
    scene.dispose();
  });
});
