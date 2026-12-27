// Battle world component types — v1 set per docs/battle.md. Components are
// flat objects with a single distinct key per component so miniplex archetypes
// can intersect them cleanly.
//
// This module defines the v1 component surface for the battle ECS:
//   - Kinematics + identity: Position, Velocity, Heading, Hp, Faction,
//     Renderable, Target.
//   - Combat (this file): Weapon, Cooldown, Projectile. Pure-data shapes only
//     — WeaponSystem firing, ProjectileSystem hit detection, DamageSystem, and
//     BattleScene seeding are out of scope here.
//
// No runtime imports from three, the DOM, or any browser-only API —
// battle/shares the determinism contract with core/ (determinism.md).

import type { FactionId, ShipClassId, ShipInstanceId } from '@core/types';

// Mutable Vec3 used by the sim's kinematic components. Battle entities are
// integrated in place each tick (`position += velocity`, `heading` rotated)
// so the type is intentionally not `readonly`. Structurally compatible with
// Three.js `Vector3` instances for render-side ops.
//
// The type is local to battle/, because nothing else needs it.
export type Vec3 = { x: number; y: number; z: number };

// World-space position. Updated by MovementSystem as `position += velocity`.
export type Position = { position: Vec3 };

// Units-per-tick (battle.md) — there is no `dt` multiplication in the sim, so
// "speed" is integer-tick-aligned by construction.
export type Velocity = { velocity: Vec3 };

// Forward unit vector. Stored as a Vec3, NOT an angle, to keep `Math.atan2`
// out of the sim hot path (battle.md).
export type Heading = { heading: Vec3 };

// Both fields are integers; `current` is clamped to [0, max] by
// DamageSystem. Integer per the determinism contract — battle.md.
export type Hp = { hp: { current: number; max: number } };

export type Faction = { faction: { id: FactionId } };

// Reference to a render-side mesh template; `render/` resolves
// `meshTemplateId`. Render is not part of the determinism hash
// (battle.md / determinism.md).
export type Renderable = { renderable: { meshTemplateId: ShipClassId } };

// `entityId` is the miniplex entity id of the chosen target, or null when
// no live enemy exists. NOT a `ShipInstanceId` — survivor fold-back keys off
// `ShipInstanceId` separately (battle.md).
export type Target = { target: { entityId: number | null } };

// Weapon — fired by ships per WeaponSystem (out of scope here). The
// per-class numbers live in core/balance.ts (battle.md); this is the
// per-entity component shape those numbers populate at materialise time.
//
// `damage`, `baseCooldownTicks`, `projectileLifetimeTicks` are integers
// (battle.md — integer math, single `Math.floor` rounding rule). `range` is
// a float — the squared-distance check `sqDist <= range²` in WeaponSystem
// does not round. `projectileSpeed` is a float: 8.3 / 6.7 for cruiser /
// destroyer.
export type Weapon = {
  weapon: {
    damage: number; // integer; pre-bankruptcy base damage
    range: number; // units; fire iff sqDist(target) <= range²
    baseCooldownTicks: number; // integer ticks; pre-bankruptcy
    projectileSpeed: number; // units / tick (float)
    projectileLifetimeTicks: number; // integer ticks; despawn fuse
    splashRadius: number; // units; 0 = single-target. Stamped onto Projectile
    // at fire time; on impact ProjectileSystem applies the shot to every
    // other enemy within `splashRadius` of the impact point (battle.md).
  };
};

// Cooldown — countdown of ticks until the ship may fire again. WeaponSystem
// (battle.md) decrements this with a floor of 0 each tick, and resets it to
// `floor(baseCooldownTicks * bankruptcyMultiplier)` immediately after a
// successful fire. Integer per the determinism contract — battle.md.
export type Cooldown = { cooldown: { ticksRemaining: number } };

// Projectile — a separate entity (battle.md, Shots and damage). The archetype
// is `Position & Velocity & Projectile`: position and velocity are reused
// from the existing kinematic components, so this component only carries
// projectile-specific bookkeeping.
//
// `damage` is **stamped at fire time** with the bankruptcy multiplier already
// folded in. The impact-side ProjectileSystem does NOT re-look-up the firer's
// solvency, so an in-flight shot is not retroactively un-debuffed if the
// firing faction recovers — and survives even if the firer entity itself was
// destroyed before the projectile lands.
//
// `ownerFaction` is diagnostic only (replay tooling, future per-faction
// impact audio variants); it is NOT used to re-apply bankruptcy at impact.
// `targetEntityId` is the miniplex entity id at fire time, recorded so audio
// can synthesize a `projectile.nearMiss` event — projectiles are dumb-fire,
// this id does NOT steer them. `expiresAtTick` is the absolute tick the
// projectile despawns if no hit has resolved by then. `nearMissEmitted` is
// the single-emit guard for the `projectile.nearMiss` audio event (audio.md):
// set to `true` the first tick the projectile crosses inside the near-miss
// band of its recorded target without hitting (`hullRadius² < distSq <=
// (hullRadius + nearMissRadius)²`). Optional in the type so existing test
// fixtures and replay snapshots don't have to list it; the system reads as
// `?? false`. The flag is deterministic (depends only on positions + target
// hull radii), so its presence in the projectile struct does not violate the
// determinism contract — and audio events themselves are excluded from the
// per-tick state hash.
export type Projectile = {
  projectile: {
    ownerFaction: FactionId;
    damage: number; // integer; pre-stamped (bankruptcy already folded in)
    targetEntityId: number; // miniplex entity id at fire time
    expiresAtTick: number; // integer tick
    splashRadius: number; // units; stamped from the firer's Weapon at fire
    // time. 0 = single-target. On impact ProjectileSystem applies `damage`
    // (with per-target armor) to every other enemy within this radius of the
    // impact point — the anti-swarm half of the trinity (battle.md).
    nearMissEmitted?: boolean; // Single-emit guard (default: false)
  };
};

// Hull radius for sphere-vs-sphere hit detection (battle.md). Lives
// directly on the ship entity rather than inside a wrapper sub-object.
// Per-class numbers come from `core/balance.ts` (`hullRadiusFor`).
export type HullRadius = { hullRadius: number };

// Flat per-hit damage threshold for this ship (battle.md, Shots and damage).
// Lives directly on the ship entity like `HullRadius` rather than inside a
// wrapper. DamageSystem subtracts it from every incoming hit with a
// `minHitDamage` floor (`effective = max(minHitDamage, incoming - armor)`).
// Per-class numbers come from `core/balance.ts` (`armorFor`). Integer — keeps
// damage math exact.
export type Armor = { armor: number };

// Link back to the galaxy-side `ShipInstance` (fleets.md). Survivor
// fold-back at battle end (`applyBattleResult`) keys off `ShipInstance.id`
// per battle.md; the link carries that id plus the surviving `xp` the
// battle-end reducer increments per battle.md: +1 xp per surviving ship
// per battle. Entity-level `Hp` is the live combat HP and is what the
// survivor's `ShipInstance.hp.current` is reconstructed from at end time.
//
// The link is **optional** on `BattleEntity`: ships materialised from a
// real `BattleConfig` carry it (every `ShipInstance` in the config has an
// `id`); ships created via the lil-gui debug `spawnRandomShips` path do
// NOT (they exist only inside the battle world and have no galaxy-side
// counterpart to fold back into). End-condition detection counts every
// live ship for "faction wiped" purposes; survivor emission only includes
// entities that carry a `shipInstanceLink`.
export type ShipInstanceLink = {
  shipInstanceLink: { id: ShipInstanceId; xp: number };
};

// Presentation-only snapshot of one live battle ship, keyed back to its
// galaxy-side `ShipInstance.id`. Emitted by `BattleScene.sampleLiveShips`
// for the galaxy HUD to overlay in-progress combat HP onto fleets /
// garrisons WITHOUT touching sim state (the real fold-back is
// `applyBattleResult` at battle end). Render-side read only — excluded
// from the determinism surface. `current`/`max` are the live integer Hp.
export type LiveShipSample = {
  readonly id: ShipInstanceId;
  readonly current: number;
  readonly max: number;
};

// All v1 component fields are individually optional on a battle-world entity:
// the world stores both ship-shaped entities (kinematics + Hp + Faction +
// Target + Weapon + Cooldown + HullRadius + Armor + Renderable + optional
// ShipInstanceLink) and projectile-shaped entities (Position + Velocity +
// Projectile). Systems use miniplex's `world.with(...)` archetype queries to
// narrow back to required-field shapes.
export type BattleEntity = Partial<
  Position &
    Velocity &
    Heading &
    Hp &
    Faction &
    Renderable &
    Target &
    Weapon &
    Cooldown &
    HullRadius &
    Armor &
    ShipInstanceLink &
    Projectile
>;
