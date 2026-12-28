// Deterministic tactical director. Produces one immutable order per unit from
// the pre-tick world, then targeting and movement execute that same plan.
// Orders are derived state: save/load needs no hidden timers or AI memory.
// A future lockstep command reducer can replace individual orders here without
// creating a separate player-controlled combat or damage implementation.
import { armorFor, weaponFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import type { BattleEntity, Vec3 } from './types';
import type { BattleWorld } from './world';

export type TacticalManeuver = 'approach' | 'flank' | 'engage' | 'kite' | 'regroup';
export type TacticalOrder = {
  readonly targetEntityId: number;
  readonly maneuver: TacticalManeuver;
  readonly desiredRange: number;
  readonly strafeSign: -1 | 1;
};
export type TacticalOrders = ReadonlyMap<number, TacticalOrder>;

type Combatant = BattleEntity & {
  position: Vec3;
  hp: { current: number; max: number };
  faction: { id: FactionId };
  renderable: { meshTemplateId: ShipClassId };
};

function distanceSquared(a: Vec3, b: Vec3): number {
  const x = a.x - b.x;
  const y = a.y - b.y;
  const z = a.z - b.z;
  return x * x + y * y + z * z;
}

function effectiveDamage(attacker: Combatant, target: Combatant): number {
  const damage = (attacker.weapon ?? weaponFor(attacker.renderable.meshTemplateId)).damage;
  return Math.max(1, damage - (target.armor ?? armorFor(target.renderable.meshTemplateId)));
}

export function planBattleTactics(world: BattleWorld): TacticalOrders {
  const ships = world
    .with('position', 'hp', 'faction', 'renderable')
    .entities.filter((ship) => ship.hp.current > 0);
  // Pin lazy ids BEFORE sorting: a comparator must never assign identities
  // in engine-dependent comparison order. Normal spawns already assign ids.
  for (const ship of ships) world.id(ship);
  ships.sort((a, b) => world.id(a)! - world.id(b)!);
  const orders = new Map<number, TacticalOrder>();
  const committedDamage = new Map<number, number>();

  // Incoming fire is only a forecast: missed bolts must never make a target
  // permanently untargetable. Saturated targets receive a bounded penalty.
  for (const bolt of world.with('projectile').entities) {
    const target = world.entity(bolt.projectile.targetEntityId);
    if (!target?.hp || target.hp.current <= 0) continue;
    const damage = Math.max(1, bolt.projectile.damage - (target.armor ?? 0));
    const id = bolt.projectile.targetEntityId;
    committedDamage.set(id, (committedDamage.get(id) ?? 0) + damage);
  }

  // Cache splash opportunities once per weapon class, avoiding a nested
  // neighbor scan for every attacker/candidate pair in large engagements.
  const splashScores = new Map<ShipClassId, Map<number, number>>();
  for (const shipClass of ['frigate', 'cruiser', 'destroyer'] as const) {
    const radius = weaponFor(shipClass).splashRadius;
    const scores = new Map<number, number>();
    if (radius > 0) {
      for (const target of ships) {
        let neighbors = 0;
        for (const other of ships) {
          if (target === other || other.faction.id !== target.faction.id) continue;
          if (distanceSquared(target.position, other.position) <= radius * radius) neighbors++;
        }
        scores.set(world.id(target)!, 1 + Math.min(3, neighbors) * 0.35);
      }
    }
    splashScores.set(shipClass, scores);
  }

  for (const ship of ships) {
    const id = world.id(ship)!;
    const shipClass = ship.renderable.meshTemplateId;
    const weapon = ship.weapon ?? weaponFor(shipClass);
    let best: Combatant | null = null;
    let bestScore = Infinity;
    for (const target of ships) {
      if (target.faction.id === ship.faction.id) continue;
      const targetId = world.id(target)!;
      const d2 = distanceSquared(ship.position, target.position);
      const inRange = d2 <= weapon.range * weapon.range;
      const efficiency = effectiveDamage(ship, target) / weapon.damage;
      const healthOpportunity = 0.65 + (0.35 * target.hp.current) / target.hp.max;
      const saturation = (committedDamage.get(targetId) ?? 0) >= target.hp.current ? 3 : 1;
      const continuity = ship.target?.entityId === targetId ? 0.82 : 1;
      const splash = splashScores.get(shipClass)!.get(targetId) ?? 1;
      // Range has priority over a distant tempting target; armor efficiency,
      // finishing wounded hulls, splash and existing fire plans refine it.
      const score =
        ((d2 + weapon.range * weapon.range * 0.2) *
          (inRange ? 1 : 4) *
          (1 + (1 - efficiency) * 4) *
          healthOpportunity *
          saturation *
          continuity) /
        splash;
      if (score < bestScore) {
        best = target;
        bestScore = score;
      }
    }
    if (best === null) continue;
    const targetId = world.id(best)!;
    const distance = Math.sqrt(distanceSquared(ship.position, best.position));
    const enemyRange = (best.weapon ?? weaponFor(best.renderable.meshTemplateId)).range;
    const skirmisher = shipClass === 'frigate';
    let desiredRange = weapon.range * (skirmisher ? 0.48 : 0.72);
    let maneuver: TacticalManeuver = distance > weapon.range ? 'approach' : 'engage';
    if (skirmisher && distance > desiredRange && distance <= weapon.range * 1.5) maneuver = 'flank';
    if (!skirmisher && enemyRange + 25 < weapon.range && distance < desiredRange) maneuver = 'kite';

    // A damaged ship yields the firing line only while another healthy ally
    // is close enough to cover it. Last survivors continue fighting, and the
    // regroup range stays inside their own gun range (no endless retreat).
    if (ship.hp.current * 10 <= ship.hp.max * 3) {
      const supported = ships.some(
        (ally) =>
          ally !== ship &&
          ally.faction.id === ship.faction.id &&
          ally.hp.current * 2 > ally.hp.max &&
          distanceSquared(ship.position, ally.position) <= weapon.range * weapon.range,
      );
      if (supported && distance < weapon.range) {
        maneuver = 'regroup';
        desiredRange = weapon.range * 0.92;
      }
    }
    orders.set(id, {
      targetEntityId: targetId,
      maneuver,
      desiredRange,
      strafeSign: id % 2 === 0 ? 1 : -1,
    });
    if (distance <= weapon.range && (ship.cooldown?.ticksRemaining ?? 0) <= 1) {
      committedDamage.set(
        targetId,
        (committedDamage.get(targetId) ?? 0) + effectiveDamage(ship, best),
      );
    }
  }
  return orders;
}

// Pure order executor: heading still controls the nose/turrets, while a
// planar velocity request supports attack runs and controlled reverse thrust.
// MovementSystem applies acceleration, separation and the class speed cap.
export function tacticalVelocity(
  self: Vec3,
  target: Vec3,
  order: TacticalOrder,
  speed: number,
  shipClass: ShipClassId,
): { x: number; z: number } {
  const dx = target.x - self.x;
  const dz = target.z - self.z;
  const distance = Math.sqrt(dx * dx + dz * dz);
  const nx = distance > 0 ? dx / distance : 1;
  const nz = distance > 0 ? dz / distance : 0;
  const forward = Math.max(-1, Math.min(1, (distance - order.desiredRange) / 60));
  const strafe =
    shipClass === 'frigate' && order.maneuver !== 'regroup'
      ? (order.maneuver === 'flank' ? 0.65 : 0.3) * order.strafeSign
      : 0;
  return { x: (nx * forward - nz * strafe) * speed, z: (nz * forward + nx * strafe) * speed };
}
