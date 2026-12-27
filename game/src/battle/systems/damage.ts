// Damage application — sub-step of ProjectileSystem (docs/battle.md, Shots
// and damage).
//
// What this module owns:
//   1. Reduce `target.hp.current` by `projectile.damage`, clamped to 0.
//      Overkill is silently absorbed — v1 has no overkill statistic.
//   2. When `hp.current` reaches 0, remove the ship entity from the world
//      and emit `ship.destroyed { shipClass, position }` onto the audio
//      mitt bus (audio.md; consumed by `audio/battleSfx.ts`).
//   3. Single rounding rule: integer arithmetic only. The projectile's
//      `damage` value is already an integer because WeaponSystem
//      `Math.floor`-ed it at fire time. No rounding happens here.
//
// What this module does NOT own:
//   - The bankruptcy multiplier itself. battle.md fixes the multiplier at
//     fire time inside WeaponSystem and stamps the resulting damage onto
//     `Projectile.damage`. The damage system applies the pre-stamped value
//     verbatim — it does NOT re-look-up the firer's solvency at impact (and
//     indeed cannot, because the firing ship may have been destroyed before
//     its own shot lands). The "bankrupt-attacker does -10% damage" test
//     exercises the full pipeline (WeaponSystem stamps `floor(8 * 0.9) =
//     7`; this system applies 7) — see damage.test.ts.
//   - Hit detection (sphere-vs-sphere; ProjectileSystem owns it,
//     battle.md).
//   - Projectile despawn on hit (also ProjectileSystem — kept on the same
//     side of the seam so a single `world.remove(projectile)` covers both
//     hit-resolved and lifetime-expired despawns).
//   - BattleResult emission when a side is wiped.
//   - The `weapon.fired` / `projectile.hit` audio events.
//
// Why this is a function and not a `damageSystem(world, dt, ctx)` system:
//   There is no separate per-tick pass that walks ships looking for damage
//   to apply. Keeping the apply-damage step inside the projectile loop
//   avoids an extra entity iteration and keeps the audio event granularity
//   correct (one `ship.destroyed` per actual death).
//
// Determinism notes:
//   - No `Math.random`, no wall-clock, no transcendentals — just
//     `Math.max(0, …)` and integer subtraction.
//   - Audio events are excluded from the per-tick state hash. The
//     `ship.destroyed` emission is therefore observable on the render side
//     without breaking lockstep.
//   - The order events fire across the tick is determined by the caller's
//     iteration order. ProjectileSystem walks projectiles in `world.id`
//     ascending order, so two deaths in the same tick emit `ship.destroyed`
//     events in deterministic projectile-id order.

import { audioBus } from '@audio/bus';
import { minHitDamage } from '@core/balance';
import type { ShipClassId } from '@core/types';
import type { With } from 'miniplex';

import type { BattleEntity } from '../types';
import type { BattleWorld } from '../world';

// The minimum entity shape the damage step needs from a hit target. A ship
// entity narrowed via `world.with('position', 'hp', 'renderable')` already
// satisfies this — that's how ProjectileSystem hands targets in.
//
// `renderable` carries the `ShipClassId` (stored as `meshTemplateId` —
// battle/types.ts) which the audio event needs to pick a small/large
// explosion variant (audio.md). It is non-optional here because the
// canonical entity factory `addShipEntity` (battle/spawn.ts) always sets
// it; tests that want to skip renderable should not be poking the damage
// system directly.
//
// `armor` is read but NOT required in this shape: it stays optional on
// `BattleEntity` (the partial union), and the apply step reads it as
// `target.armor ?? 0`. `addShipEntity` always sets it for materialised
// ships; a bare test/debug entity without it is simply unmitigated.
export type DamageTarget = With<BattleEntity, 'position' | 'hp' | 'renderable'>;

// Apply pre-stamped damage to a hit ship. Returns true iff the ship died
// on this hit (so the caller can branch on "did this hit kill"); returns
// false otherwise. The boolean is convenience — all side effects (hp
// mutation, ship removal, audio emission) happen inside this function.
export function applyDamage(world: BattleWorld, target: DamageTarget, damage: number): boolean {
  // Apply the target's armor as a flat damage threshold (battle.md, Shots
  // and damage): `effective = max(minHitDamage, incoming - armor)`. Armor
  // is a property of the *target* (read here at impact), unlike the
  // firer-side bankruptcy multiplier already folded into `damage`. The `??
  // 0` keeps bare debug-spawn / test entities (which may omit `armor`)
  // unmitigated; `addShipEntity` always sets it for materialised ships.
  // `minHitDamage` floor guarantees armor never confers full immunity, so a
  // big-enough swarm still chips through. All integer — the subtraction and
  // both `Math.max` clamps stay exact across engines.
  const armor = target.armor ?? 0;
  const effective = Math.max(minHitDamage, damage - armor);

  // Clamp `Hp.current` to 0 from below per battle.md. Integer arithmetic —
  // `target.hp.current` is integer, `effective` is integer (integer `damage` −
  // integer `armor`, floored at `minHitDamage`).
  const next = Math.max(0, target.hp.current - effective);
  target.hp.current = next;

  if (next > 0) return false;

  // Death path. Snapshot the position **before** removing the entity from
  // the world — `world.remove` does not zero the entity object, but later
  // ticks may reuse the underlying memory and the audio subscriber may
  // process the event asynchronously (rAF is render-side, not in-tick).
  const shipClass: ShipClassId = target.renderable.meshTemplateId;
  audioBus.emit('ship.destroyed', {
    shipClass,
    position: {
      x: target.position.x,
      y: target.position.y,
      z: target.position.z,
    },
  });

  world.remove(target);
  return true;
}
