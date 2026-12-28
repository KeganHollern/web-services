// Battle-world projection + rehydration (persistence.md, Running battles).
// `types.ts` declares the wire shapes; this module is the encoding boundary
// that turns a live miniplex `BattleWorld` into plain `SerializedEntity[]` and
// reconstructs a byte-identical world from them.
//
// Why this lives in `persistence/` (not `battle/`):
//   The dependency direction is persistence → battle. persistence owns the save
//   format and reaches DOWN into the battle ECS to snapshot it; battle stays
//   unaware of saves. Pure + Node-runnable (miniplex + `@core/balance` only —
//   no three / DOM), so the determinism regression test runs headless.
//
// Determinism + faithfulness contract:
//   - Static per-class fields (Weapon — incl. splashRadius, hullRadius, armor,
//     hp.max, the Renderable mirror) are NOT serialized — they are rederived at
//     load from `shipClass` + `core/balance.ts`. Only mutable per-entity state
//     rides in the save. (A projectile's `splashRadius` is the exception: it
//     carries no `shipClass`, so it IS serialized alongside its damage.)
//   - `entities[]` is sorted by miniplex entity id ascending at save time.
//   - The exact miniplex ids are reproduced on load. Every battle system sorts
//     by `world.id` and resolves cross-references (`Target.entityId`,
//     `Projectile.targetEntityId`) by it, so reproducing ids verbatim is what
//     makes resume + one tick bit-identical to a never-saved continuation. The
//     id high-water mark (`nextEntityId`) is restored too, so projectiles
//     spawned after load receive the same ids.
//
// miniplex internals: miniplex 2.0 exposes `world.id(entity)` (lazy, monotonic)
// and `world.entity(id)` but NO id setter, so reproducing arbitrary ids
// requires writing the library's private id maps. That write is isolated to
// `forceEntityIds` below, guarded by a public-API self-check that throws loudly
// if the internal shape ever changes (so a miniplex upgrade can't silently
// break resume — see `battleCodec.test.ts`).

import { armorFor, hpForClass, hullRadiusFor, weaponFor } from '@core/balance';
import type { ShipClassId } from '@core/types';

import { createBattleWorld, type BattleEntity, type BattleWorld } from '@battle/world';

import type { SerializedComponents, SerializedEntity } from './types';

// -----------------------------------------------------------------------------
// miniplex id-map shim (the one place we touch library internals)
// -----------------------------------------------------------------------------

// The private id bookkeeping miniplex 2.0's `World` carries. Reproduced here as
// a typed view so the writes in `forceEntityIds` are not a bare `any` cast.
type MiniplexIdInternals = {
  entityToId: Map<object, number>;
  idToEntity: Map<number, object>;
  nextId: number;
};

function idInternals(world: BattleWorld): MiniplexIdInternals {
  return world as unknown as MiniplexIdInternals;
}

// Read the world's entity-id high-water mark without mutating it. Falls back to
// `max(assigned id) + 1` if the internal field is ever renamed (the public-API
// guard in `forceEntityIds` is the load-side tripwire; this keeps save robust).
function readNextEntityId(world: BattleWorld, maxAssignedId: number): number {
  const next = idInternals(world).nextId;
  return typeof next === 'number' ? next : maxAssignedId + 1;
}

// Pin each entity's miniplex id to its saved value, then restore the id
// counter. Validates via the PUBLIC api (`world.id`) so a changed internal
// shape surfaces as a thrown error rather than silent divergence.
function forceEntityIds(
  world: BattleWorld,
  pairs: ReadonlyArray<{ readonly entity: BattleEntity; readonly id: number }>,
  nextEntityId: number,
): void {
  const internals = idInternals(world);
  for (const { entity, id } of pairs) {
    internals.entityToId.set(entity, id);
    internals.idToEntity.set(id, entity);
  }
  internals.nextId = nextEntityId;

  for (const { entity, id } of pairs) {
    if (world.id(entity) !== id) {
      throw new Error(
        'rehydrateIntoWorld: miniplex id forcing failed — the library id-map ' +
          'shape changed; update MiniplexIdInternals in persistence/battleCodec.ts',
      );
    }
  }
}

// -----------------------------------------------------------------------------
// Serialize (live world → SerializedEntity[])
// -----------------------------------------------------------------------------

export type SerializedBattleWorld = {
  readonly entities: readonly SerializedEntity[];
  // Set by `serializeBattleWorld`; optional on the way back in so a save lacking
  // it (hand-built) rehydrates with a `max(id) + 1` fallback.
  readonly nextEntityId?: number;
};

/**
 * Project a live `BattleWorld` into plain, JSON-safe `SerializedEntity[]`
 * (persistence.md). Walks every entity, keeps only mutable per-entity state,
 * sorts by miniplex id ascending, and records the id high-water mark.
 *
 * Reading `world.id(e)` finalizes any still-lazy id (in practice only a
 * single-projectile world that never hit miniplex's id-assigning sort). That
 * assignment is the same id the entity would receive on its next tick, so it
 * does not perturb the sim — it just pins the value the save round-trips.
 */
export function serializeBattleWorld(world: BattleWorld): SerializedBattleWorld {
  const entities: SerializedEntity[] = [];
  let maxId = -1;
  for (const e of world.with('position').entities) {
    const id = world.id(e) ?? 0;
    if (id > maxId) maxId = id;
    entities.push({ id, components: projectComponents(e) });
  }
  entities.sort((a, b) => a.id - b.id);
  return { entities, nextEntityId: readNextEntityId(world, maxId) };
}

function projectComponents(e: BattleEntity): SerializedComponents {
  const c: Mutable<SerializedComponents> = {};
  if (e.position !== undefined) c.position = { position: { ...e.position } };
  if (e.velocity !== undefined) c.velocity = { velocity: { ...e.velocity } };
  if (e.heading !== undefined) c.heading = { heading: { ...e.heading } };
  if (e.hp !== undefined) c.hp = { hp: { current: e.hp.current } }; // .max rederived from shipClass
  if (e.faction !== undefined) c.faction = { faction: e.faction.id };
  if (e.target !== undefined) c.target = { target: { entityId: e.target.entityId } };
  if (e.cooldown !== undefined) {
    c.cooldown = { cooldown: { ticksRemaining: e.cooldown.ticksRemaining } };
  }
  if (e.shipInstanceLink !== undefined) {
    c.shipInstanceId = e.shipInstanceLink.id;
    c.shipInstanceXp = e.shipInstanceLink.xp;
  }
  if (e.renderable !== undefined) c.shipClass = e.renderable.meshTemplateId;
  if (e.projectile !== undefined) {
    c.projectile = {
      ownerFaction: e.projectile.ownerFaction,
      damage: e.projectile.damage,
      targetEntityId: e.projectile.targetEntityId,
      expiresAtTick: e.projectile.expiresAtTick,
      splashRadius: e.projectile.splashRadius,
      ...(e.projectile.nearMissEmitted !== undefined
        ? { nearMissEmitted: e.projectile.nearMissEmitted }
        : {}),
    };
  }
  return c;
}

// Local mutable-builder alias — the wire shape is deeply `readonly`, but we
// assemble it field-by-field before freezing it into the return type.
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

// -----------------------------------------------------------------------------
// Rehydrate (SerializedEntity[] → live world)
// -----------------------------------------------------------------------------

/**
 * Reconstruct a fresh `BattleWorld` from a serialized snapshot
 * (persistence.md). Static per-class fields are rederived from `shipClass`;
 * the exact miniplex ids + id counter are reproduced so the world is
 * byte-identical to the one that was saved.
 */
export function rehydrateBattleWorld(serialized: SerializedBattleWorld): BattleWorld {
  const world = createBattleWorld();
  rehydrateIntoWorld(world, serialized);
  return world;
}

/**
 * Populate an EXISTING (empty) world from a serialized snapshot. Used by the
 * `BattleScene` resume path so the scene's internally-created world is the one
 * that gets the saved entities (no world swap needed).
 */
export function rehydrateIntoWorld(world: BattleWorld, serialized: SerializedBattleWorld): void {
  const { entities } = serialized;
  // Set of ids that survived into the snapshot — used to drop dangling ship
  // targets to null (persistence.md: the next TargetingSystem tick
  // re-acquires from scratch). Projectile `targetEntityId` is left verbatim:
  // its recorded target may have died, exactly as in the live world, and the
  // ProjectileSystem near-miss scan already tolerates a no-match id.
  const liveIds = new Set(entities.map((e) => e.id));
  const pairs: Array<{ entity: BattleEntity; id: number }> = [];
  let maxId = -1;
  for (const se of entities) {
    if (se.id > maxId) maxId = se.id;
    const entity = buildEntity(se.components, liveIds);
    pairs.push({ entity: world.add(entity), id: se.id });
  }
  // Fallback when a save predates `nextEntityId`: one past the highest id is
  // collision-free and deterministic from the saved entities.
  forceEntityIds(world, pairs, serialized.nextEntityId ?? maxId + 1);
}

function buildEntity(c: SerializedComponents, liveIds: ReadonlySet<number>): BattleEntity {
  const entity: Mutable<BattleEntity> = {};
  if (c.position !== undefined) entity.position = { ...c.position.position };
  if (c.velocity !== undefined) entity.velocity = { ...c.velocity.velocity };
  if (c.heading !== undefined) entity.heading = { ...c.heading.heading };

  // Ship: rederive the static per-class fields from `shipClass` + balance.
  if (c.shipClass !== undefined) {
    const shipClass: ShipClassId = c.shipClass;
    entity.renderable = { meshTemplateId: shipClass };
    entity.hullRadius = hullRadiusFor(shipClass);
    entity.armor = armorFor(shipClass); // static per-class — rederived, not serialized
    const w = weaponFor(shipClass);
    entity.weapon = {
      damage: w.damage,
      range: w.range,
      baseCooldownTicks: w.baseCooldownTicks,
      projectileSpeed: w.projectileSpeed,
      projectileLifetimeTicks: w.projectileLifetimeTicks,
      splashRadius: w.splashRadius,
    };
    if (c.hp !== undefined) {
      entity.hp = { current: c.hp.hp.current, max: hpForClass(shipClass) };
    }
  }

  if (c.faction !== undefined) entity.faction = { id: c.faction.faction };
  if (c.target !== undefined) {
    const tid = c.target.target.entityId;
    // Drop a dangling target (its ship died this snapshot) to null.
    entity.target = { entityId: tid !== null && liveIds.has(tid) ? tid : null };
  }
  if (c.cooldown !== undefined) {
    entity.cooldown = { ticksRemaining: c.cooldown.cooldown.ticksRemaining };
  }
  if (c.shipInstanceId !== undefined) {
    entity.shipInstanceLink = { id: c.shipInstanceId, xp: c.shipInstanceXp ?? 0 };
  }

  // Projectile: only the mutable payload (position/velocity already set above).
  if (c.projectile !== undefined) {
    entity.projectile = {
      ownerFaction: c.projectile.ownerFaction,
      damage: c.projectile.damage,
      targetEntityId: c.projectile.targetEntityId,
      expiresAtTick: c.projectile.expiresAtTick,
      splashRadius: c.projectile.splashRadius,
      ...(c.projectile.nearMissEmitted !== undefined
        ? { nearMissEmitted: c.projectile.nearMissEmitted }
        : {}),
    };
  }
  return entity;
}
