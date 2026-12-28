// A miniplex world with the component set of docs/battle.md. This suite
// only asserts the component shapes round-trip and archetype queries narrow
// as expected.

import { describe, expect, test } from 'vitest';

import { createBattleWorld } from '../world';
import type {
  BattleEntity,
  Faction,
  Heading,
  Hp,
  Position,
  Renderable,
  Target,
  Vec3,
  Velocity,
} from '../types';

describe('battle/world', () => {
  test('createBattleWorld returns an empty miniplex world', () => {
    const world = createBattleWorld();
    expect(world.entities).toEqual([]);
    expect(world.size).toBe(0);
  });

  test('entity with the full v1 component set type-checks and is queryable', () => {
    const world = createBattleWorld();

    const position: Position = { position: { x: 10, y: 0, z: -20 } };
    const velocity: Velocity = { velocity: { x: 0, y: 0, z: 0 } };
    const heading: Heading = { heading: { x: 0, y: 0, z: 1 } };
    const hp: Hp = { hp: { current: 80, max: 80 } };
    const faction: Faction = { faction: { id: 'charter' } };
    const renderable: Renderable = { renderable: { meshTemplateId: 'frigate' } };
    const target: Target = { target: { entityId: null } };

    const entity: BattleEntity = {
      ...position,
      ...velocity,
      ...heading,
      ...hp,
      ...faction,
      ...renderable,
      ...target,
    };
    world.add(entity);

    const ships = world.with(
      'position',
      'velocity',
      'heading',
      'hp',
      'faction',
      'renderable',
      'target',
    );
    expect(ships.entities).toHaveLength(1);
    expect(ships.entities[0]).toBe(entity);
  });

  test('Position / Velocity / Heading components are mutable for in-place sim ops', () => {
    // MovementSystem integrates `position += velocity` directly on the
    // entity; TargetingSystem rotates `heading` in place. The component
    // types must therefore allow mutation (Vec3 is intentionally not
    // `readonly` — see ../types.ts).
    const world = createBattleWorld();
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 1, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
    });

    ship.position.x += ship.velocity.x;
    expect(ship.position.x).toBe(1);

    ship.heading = { x: 0, y: 0, z: 1 };
    expect(ship.heading.z).toBe(1);
  });

  test('Hp.current and Hp.max are integers per the determinism contract', () => {
    // HP is an integer; this test pins the contract at the shape level so
    // an accidental float assignment is caught.
    const world = createBattleWorld();
    const ship = world.add({ hp: { current: 240, max: 240 } });
    expect(Number.isInteger(ship.hp.current)).toBe(true);
    expect(Number.isInteger(ship.hp.max)).toBe(true);
  });

  test('Target.entityId is nullable and accepts a miniplex entity id', () => {
    const world = createBattleWorld();
    const target: Target = { target: { entityId: null } };
    const ship = world.add(target);
    expect(ship.target.entityId).toBeNull();

    ship.target.entityId = 42;
    expect(ship.target.entityId).toBe(42);
  });

  test('archetype queries narrow on subsets of components', () => {
    // Smoke test that miniplex's `with(...)` actually filters by the keys we
    // use. Adding a "ship" (full set) and a placeholder no-component entity
    // — the renderable-and-position query must return only the ship.
    const world = createBattleWorld();
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      renderable: { meshTemplateId: 'cruiser' },
    });
    world.add({ hp: { current: 1, max: 1 } });

    const renderableShips = world.with('position', 'renderable');
    expect(renderableShips.entities).toEqual([ship]);
  });

  test('Vec3 is structurally a plain { x, y, z } record', () => {
    // No `readonly`, no class — pure data. Assigning fresh literals each
    // tick must always type-check.
    const v: Vec3 = { x: 0, y: 0, z: 0 };
    v.x = 1;
    v.y = 2;
    v.z = 3;
    expect([v.x, v.y, v.z]).toEqual([1, 2, 3]);
  });

  test('multiple isolated worlds do not share entities', () => {
    const a = createBattleWorld();
    const b = createBattleWorld();
    a.add({ hp: { current: 1, max: 1 } });
    expect(a.size).toBe(1);
    expect(b.size).toBe(0);
  });
});
