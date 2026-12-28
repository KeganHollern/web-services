// Read-only tactical presentation data. Sampling never allocates world ids,
// changes target choices, or advances the simulation.
import type { FactionId, ShipClassId } from '@core/types';
import type { TacticalManeuver, TacticalOrders } from './tactics';
import type { Vec3 } from './types';
import type { BattleWorld } from './world';

export type TacticalShipSample = {
  readonly entityId: number;
  readonly name: string;
  readonly factionId: FactionId;
  readonly shipClass: ShipClassId;
  readonly currentHp: number;
  readonly maxHp: number;
  readonly position: Readonly<Vec3>;
  readonly targetEntityId: number | null;
  readonly targetName: string | null;
  readonly maneuver: TacticalManeuver | 'acquiring';
  readonly range: number;
  readonly targetDistance: number | null;
};
export type TacticalSnapshot = {
  readonly elapsedTicks: number;
  readonly projectileCount: number;
  readonly ships: readonly TacticalShipSample[];
};

export function sampleTacticalState(
  world: BattleWorld,
  elapsedTicks: number,
  orders: TacticalOrders,
): TacticalSnapshot {
  const ships: TacticalShipSample[] = [];
  for (const ship of world.with('position', 'hp', 'faction', 'renderable').entities) {
    if (ship.hp.current <= 0) continue;
    // Every canonical ship receives its id when inserted. Reading a debug
    // world that bypassed addShipEntity must not create ids from the UI.
    const id = (world as unknown as { entityToId: Map<object, number> }).entityToId.get(ship);
    if (id === undefined) continue;
    const targetId = ship.target?.entityId ?? null;
    const target = targetId === null ? undefined : world.entity(targetId);
    const liveTarget = target?.hp !== undefined && target.hp.current > 0 ? target : undefined;
    let targetDistance: number | null = null;
    if (liveTarget?.position !== undefined) {
      const dx = liveTarget.position.x - ship.position.x;
      const dy = liveTarget.position.y - ship.position.y;
      const dz = liveTarget.position.z - ship.position.z;
      targetDistance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    ships.push({
      entityId: id,
      name: ship.shipInstanceLink?.id ?? `${ship.renderable.meshTemplateId} ${id + 1}`,
      factionId: ship.faction.id,
      shipClass: ship.renderable.meshTemplateId,
      currentHp: ship.hp.current,
      maxHp: ship.hp.max,
      position: { ...ship.position },
      targetEntityId: liveTarget === undefined ? null : targetId,
      targetName:
        liveTarget === undefined
          ? null
          : (liveTarget.shipInstanceLink?.id ??
            `${liveTarget.renderable?.meshTemplateId ?? 'ship'} ${(targetId ?? 0) + 1}`),
      maneuver: orders.get(id)?.maneuver ?? 'acquiring',
      range: ship.weapon?.range ?? 0,
      targetDistance,
    });
  }
  ships.sort((a, b) => a.entityId - b.entityId);
  return {
    elapsedTicks: Math.max(0, elapsedTicks),
    projectileCount: world.with('projectile').entities.length,
    ships,
  };
}
