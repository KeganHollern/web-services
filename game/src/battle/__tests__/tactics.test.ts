// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { createClock } from '@core/clock';
import { defaultBattleSystemContext, hpForClass, maxSpeedFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';
import { rehydrateBattleWorld, serializeBattleWorld } from '@persistence/battleCodec';
import { createBattleWorld, type BattleWorld } from '../world';
import { addShipEntity } from '../spawn';
import { planBattleTactics, tacticalVelocity } from '../tactics';
import { createBattleScene } from '../scene';
import { sampleTacticalState } from '../telemetry';

function ship(
  world: BattleWorld,
  faction: FactionId,
  shipClass: ShipClassId,
  x: number,
  z = 0,
  current = hpForClass(shipClass),
) {
  return addShipEntity(world, {
    factionId: faction,
    shipClass,
    position: { x, y: 0, z },
    heading: { x: faction === 'charter' ? 1 : -1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: { current, max: hpForClass(shipClass) },
  });
}

describe('tactical director', () => {
  test('frigates intercept an effective target instead of wasting guns on nearby heavy armor', () => {
    const world = createBattleWorld();
    const attacker = ship(world, 'charter', 'frigate', 0);
    ship(world, 'marshalate', 'destroyer', 90);
    const screen = ship(world, 'marshalate', 'frigate', 110);
    expect(planBattleTactics(world).get(world.id(attacker)!)?.targetEntityId).toBe(
      world.id(screen),
    );
  });

  test('does not chase an attractive distant target while an enemy is in firing range', () => {
    const world = createBattleWorld();
    const attacker = ship(world, 'charter', 'cruiser', 0);
    const close = ship(world, 'marshalate', 'destroyer', 100);
    ship(world, 'marshalate', 'frigate', 260, 0, 8);
    expect(planBattleTactics(world).get(world.id(attacker)!)?.targetEntityId).toBe(world.id(close));
  });

  test('finishes a wounded hull and allocates the next ready volley to another target', () => {
    const world = createBattleWorld();
    const first = ship(world, 'charter', 'cruiser', 0);
    const second = ship(world, 'charter', 'cruiser', 0, 2);
    const wounded = ship(world, 'marshalate', 'frigate', 130, 0, 20);
    const healthy = ship(world, 'marshalate', 'frigate', 130, 100);
    const orders = planBattleTactics(world);
    expect(orders.get(world.id(first)!)?.targetEntityId).toBe(world.id(wounded));
    expect(orders.get(world.id(second)!)?.targetEntityId).toBe(world.id(healthy));
  });

  test('capital splash guns select a clustered group over an isolated target', () => {
    const world = createBattleWorld();
    const attacker = ship(world, 'charter', 'destroyer', 0);
    ship(world, 'marshalate', 'frigate', 200, -100);
    const clustered = ship(world, 'marshalate', 'frigate', 200, 100);
    ship(world, 'marshalate', 'frigate', 220, 100);
    ship(world, 'marshalate', 'frigate', 240, 100);
    expect(planBattleTactics(world).get(world.id(attacker)!)?.targetEntityId).toBe(
      world.id(clustered),
    );
  });

  test('uses covered regrouping for wounded ships but never retreats its last survivor', () => {
    const world = createBattleWorld();
    const wounded = ship(world, 'charter', 'frigate', 0, 0, 20);
    const cover = ship(world, 'charter', 'cruiser', -60);
    ship(world, 'marshalate', 'frigate', 80);
    expect(planBattleTactics(world).get(world.id(wounded)!)?.maneuver).toBe('regroup');
    world.remove(cover);
    expect(planBattleTactics(world).get(world.id(wounded)!)?.maneuver).not.toBe('regroup');
  });

  test('capital range advantage triggers reverse thrust while weapons stay in range', () => {
    const world = createBattleWorld();
    const capital = ship(world, 'charter', 'destroyer', 0);
    const enemy = ship(world, 'marshalate', 'frigate', 100);
    const order = planBattleTactics(world).get(world.id(capital)!)!;
    expect(order.maneuver).toBe('kite');
    expect(order.desiredRange).toBeLessThan(capital.weapon!.range);
    expect(
      tacticalVelocity(
        capital.position!,
        enemy.position!,
        order,
        maxSpeedFor('destroyer'),
        'destroyer',
      ).x,
    ).toBeLessThan(0);
  });

  test('target continuity resists small distance fluctuations but reacquires a dead target', () => {
    const world = createBattleWorld();
    const attacker = ship(world, 'charter', 'frigate', 0);
    const retained = ship(world, 'marshalate', 'frigate', 105);
    const other = ship(world, 'marshalate', 'frigate', 100, 0);
    attacker.target!.entityId = world.id(retained)!;
    expect(planBattleTactics(world).get(world.id(attacker)!)?.targetEntityId).toBe(
      world.id(retained),
    );
    world.remove(retained);
    expect(planBattleTactics(world).get(world.id(attacker)!)?.targetEntityId).toBe(world.id(other));
  });

  test('empty worlds and no-enemy worlds produce no orders', () => {
    const world = createBattleWorld();
    expect(planBattleTactics(world).size).toBe(0);
    ship(world, 'charter', 'frigate', 0);
    expect(planBattleTactics(world).size).toBe(0);
  });

  test('mixed-class tactical continuation is identical after save/load and spectator reads', () => {
    const config = {
      seed: 52,
      factions: [
        { id: 'charter' as const, ships: [] },
        { id: 'marshalate' as const, ships: [] },
      ],
      systemContext: defaultBattleSystemContext,
    };
    const clock = createClock({ now: () => 0, schedule: () => {} });
    const a = createBattleScene({ config, clock });
    for (const faction of ['charter', 'marshalate'] as const) {
      const direction = faction === 'charter' ? -1 : 1;
      ship(a.world, faction, 'frigate', 170 * direction, -40);
      ship(a.world, faction, 'cruiser', 210 * direction, 40);
      ship(a.world, faction, 'destroyer', 250 * direction);
    }
    for (let tick = 1; tick <= 120; tick++) a.tick(tick);
    const b = createBattleScene({
      config,
      clock,
      initialWorld: rehydrateBattleWorld(serializeBattleWorld(a.world)),
      startTick: 120,
    });
    for (let tick = 121; tick <= 300; tick++) {
      a.sampleTacticalState();
      a.sampleTacticalState();
      a.tick(tick);
      b.tick(tick);
      expect(serializeBattleWorld(a.world)).toEqual(serializeBattleWorld(b.world));
    }
    a.dispose();
    b.dispose();
  });

  test('telemetry is detached from mutable combat state and includes actual targets', () => {
    const world = createBattleWorld();
    const attacker = ship(world, 'charter', 'frigate', 0);
    const target = ship(world, 'marshalate', 'cruiser', 100);
    attacker.target!.entityId = world.id(target)!;
    const snapshot = sampleTacticalState(world, 10, planBattleTactics(world));
    expect(snapshot.ships[0]!.targetEntityId).toBe(world.id(target));
    expect(snapshot.ships[0]!.targetDistance).toBe(100);
    attacker.position!.x = 50;
    expect(snapshot.ships[0]!.position.x).toBe(0);
    world.remove(target);
    expect(sampleTacticalState(world, 11, new Map()).ships[0]!.targetEntityId).toBeNull();
  });
});
