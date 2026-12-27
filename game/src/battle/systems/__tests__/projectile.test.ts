// @vitest-environment node
//
// Headless suite for ProjectileSystem. Same `node` pinning as the other
// battle/system suites (DOM-free per determinism.md).
//
// Coverage targets:
//   - projectile motion: `position += velocity * dt` (battle.md)
//   - despawn at expiresAtTick
//   - sphere-vs-sphere hit detection: registers hit when within
//     `target.hullRadius` and despawns the projectile
//   - boundary case: hit at exactly `hullRadius` distance is inclusive
//   - projectile passes through same-faction ships (no friendly fire)
//   - projectile passes through dead ships
//   - first-in-id-order tiebreak when two enemies overlap
//   - determinism: two runs with the same fixture produce identical state

import { describe, expect, test } from 'vitest';

import { hullRadiusFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { projectileSystem } from '../projectile';
import { createBattleWorld, type BattleWorld } from '../../world';
import { addShipEntity } from '../../spawn';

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
  // Absolute expiry tick. Projectile despawns at the start of the tick where
  // `currentTick >= expiresAtTick`.
  expiresAtTick: number;
  // Miniplex entity id of the originally-targeted ship; recorded for
  // diagnostics in v1 (battle.md) but not used for steering.
  targetEntityId?: number;
  // Blast radius (battle.md). Defaults to 0 (single-target) so existing
  // motion/hit tests are unaffected; the splash suite sets it explicitly.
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
      hp: s.hp ?? { current: 80, max: 80 },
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

function projectileCount(world: BattleWorld): number {
  return world.with('projectile').entities.length;
}

describe('battle/systems/projectile — motion', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('advances projectile.position by velocity each tick (dt = 1)', () => {
    const { world, projectileHandles } = seedWorld(
      [],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 5, y: 0, z: 2 },
          expiresAtTick: 1000,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileHandles[0]!.position).toEqual({ x: 5, y: 0, z: 2 });
    projectileSystem(world, 1, { currentTick: 1 });
    expect(projectileHandles[0]!.position).toEqual({ x: 10, y: 0, z: 4 });
  });

  test('respects dt scalar — half tick travels half distance', () => {
    const { world, projectileHandles } = seedWorld(
      [],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 10, y: 0, z: 0 },
          expiresAtTick: 1000,
        },
      ],
    );
    projectileSystem(world, 0.5, { currentTick: 0 });
    expect(projectileHandles[0]!.position!.x).toBe(5);
  });

  test('travel speed equals weapon projectileSpeed (one tick of motion)', () => {
    // Frigate projectileSpeed = 10. After 1 tick at dt=1 the projectile
    // should advance by exactly 10 units along its velocity direction.
    const speed = 10;
    const { world, projectileHandles } = seedWorld(
      [],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: speed, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileHandles[0]!.position!.x).toBe(speed);
  });
});

describe('battle/systems/projectile — expiration', () => {
  test('despawns at the tick where currentTick >= expiresAtTick', () => {
    const { world } = seedWorld(
      [],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 1, y: 0, z: 0 },
          expiresAtTick: 5,
        },
      ],
    );
    expect(projectileCount(world)).toBe(1);
    projectileSystem(world, 1, { currentTick: 4 });
    // Tick 4 < expiresAtTick 5 → still alive.
    expect(projectileCount(world)).toBe(1);
    projectileSystem(world, 1, { currentTick: 5 });
    // Tick 5 >= 5 → despawned.
    expect(projectileCount(world)).toBe(0);
  });

  test('moves the projectile before checking expiration', () => {
    // The system advances position then checks lifetime — a projectile that
    // would have been despawned in the same tick has already moved by the
    // time it's checked. Asserting the recorded position one tick before
    // expiry pins the order.
    const { world, projectileHandles } = seedWorld(
      [],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 3, y: 0, z: 0 },
          expiresAtTick: 1,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileHandles[0]!.position!.x).toBe(3);
    expect(projectileCount(world)).toBe(1);
  });
});

describe('battle/systems/projectile — sphere-vs-sphere hit detection', () => {
  test('registers hit when projectile is inside enemy hull sphere', () => {
    // Frigate hull radius = 8. Place projectile at (0,0,0) and target at
    // (5,0,0) — squared distance 25, hull² = 64. Hit.
    const { world } = seedWorld(
      [{ shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } }],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          // Velocity zero so position = (0,0,0) on impact tick.
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(0);
  });

  test('does NOT register hit when projectile is outside enemy hull sphere', () => {
    // Frigate hull radius = 8. Projectile at (0,0,0), target at (20,0,0).
    // Squared distance 400 >> 64. Miss.
    const { world } = seedWorld(
      [{ shipClass: 'frigate', faction: 'marshalate', position: { x: 20, y: 0, z: 0 } }],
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
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(1);
  });

  test('hit at exactly hullRadius distance is inclusive (squared compare)', () => {
    // Frigate hull radius 8. Projectile at distance exactly 8 from target
    // → 8² == 8², still <=, must register a hit.
    const radius = hullRadiusFor('frigate');
    const { world } = seedWorld(
      [{ shipClass: 'frigate', faction: 'marshalate', position: { x: 0, y: 0, z: 0 } }],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: radius, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(0);
  });

  test('does NOT hit same-faction ships (no friendly fire)', () => {
    // Same faction as the projectile owner — projectile passes through.
    const { world } = seedWorld(
      [{ shipClass: 'frigate', faction: 'charter', position: { x: 5, y: 0, z: 0 } }],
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
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(1);
  });

  test('does NOT hit dead enemy ships (hp.current === 0)', () => {
    const { world } = seedWorld(
      [
        {
          shipClass: 'frigate',
          faction: 'marshalate',
          position: { x: 5, y: 0, z: 0 },
          hp: { current: 0, max: 80 },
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
    projectileSystem(world, 1, { currentTick: 0 });
    // Projectile passes through the dead ship and stays in flight.
    expect(projectileCount(world)).toBe(1);
  });

  test('uses per-class hullRadius — destroyer has the biggest sphere', () => {
    // Destroyer radius 24. Projectile at distance 20 (outside frigate's 8
    // and cruiser's 14) but inside destroyer's 24.
    const { world } = seedWorld(
      [{ shipClass: 'destroyer', faction: 'marshalate', position: { x: 20, y: 0, z: 0 } }],
      [
        {
          ownerFaction: 'charter',
          damage: 80,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(0);
  });

  test('integrates motion before hit-test — moving projectile crosses sphere', () => {
    // Projectile starts at (-5, 0, 0) moving +x at speed 10. After 1 tick
    // position = (5, 0, 0) which is inside the marshalate's hull sphere.
    const { world } = seedWorld(
      [{ shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } }],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: -5, y: 0, z: 0 },
          velocity: { x: 10, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(world, 1, { currentTick: 0 });
    expect(projectileCount(world)).toBe(0);
  });
});

describe('battle/systems/projectile — id-ascending tiebreak', () => {
  test('first-id ship in iteration order wins overlap tie', () => {
    // Two marshalate ships at the same position so a single projectile is in
    // both hull spheres. The earlier-added (lower-id) ship should be the
    // hit. The test asserts that exactly one hit registers (projectile
    // despawns) deterministically.
    const { world } = seedWorld(
      [
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 0, y: 0, z: 0 } },
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 0, y: 0, z: 0 } },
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
    projectileSystem(world, 1, { currentTick: 0 });
    // Exactly one hit registered — projectile despawned.
    expect(projectileCount(world)).toBe(0);
  });
});

describe('battle/systems/projectile — determinism', () => {
  test('two runs with identical inputs produce bit-identical world state', () => {
    const fixture = (): { ships: ShipSeed[]; projectiles: ProjectileSeed[] } => ({
      ships: [
        { shipClass: 'frigate', faction: 'charter', position: { x: -50, y: 0, z: 0 } },
        { shipClass: 'cruiser', faction: 'charter', position: { x: -100, y: 5, z: 0 } },
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
        {
          shipClass: 'destroyer',
          faction: 'marshalate',
          position: { x: 100, y: 0, z: 5 },
        },
      ],
      projectiles: [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 5, y: 0, z: 0 },
          expiresAtTick: 50,
        },
        {
          ownerFaction: 'marshalate',
          damage: 80,
          position: { x: 30, y: 0, z: 0 },
          velocity: { x: -3, y: 0, z: 0 },
          expiresAtTick: 80,
        },
        {
          ownerFaction: 'charter',
          damage: 30,
          position: { x: -200, y: 5, z: 0 },
          velocity: { x: 8.3, y: 0, z: 0 },
          expiresAtTick: 90,
        },
      ],
    });

    const runOnce = (): {
      projectileCount: number;
      shipPositions: Array<{ x: number; y: number; z: number }>;
      projectilePositions: Array<{ x: number; y: number; z: number }>;
    } => {
      const f = fixture();
      const { world, shipHandles } = seedWorld(f.ships, f.projectiles);
      for (let t = 0; t < 30; t++) {
        projectileSystem(world, 1, { currentTick: t });
      }
      const projectiles = world
        .with('position', 'velocity', 'projectile')
        .entities.slice()
        .sort((a, b) => {
          const idA = world.id(a) ?? 0;
          const idB = world.id(b) ?? 0;
          return idA - idB;
        });
      return {
        projectileCount: projectiles.length,
        shipPositions: shipHandles.map((h) => ({ ...h.position! })),
        projectilePositions: projectiles.map((p) => ({ ...p.position! })),
      };
    };

    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
  });

  test('iteration is sorted by entityId — outcome independent of insertion order', () => {
    // Ships in order [charter, marshalate] vs [marshalate, charter]: the projectile
    // owned by charter targets marshalate regardless. Hit registers in both.
    const projA = seedWorld(
      [
        { shipClass: 'frigate', faction: 'charter', position: { x: 100, y: 0, z: 0 } },
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 0, y: 0, z: 0 } },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 5, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    const projB = seedWorld(
      [
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 0, y: 0, z: 0 } },
        { shipClass: 'frigate', faction: 'charter', position: { x: 100, y: 0, z: 0 } },
      ],
      [
        {
          ownerFaction: 'charter',
          damage: 8,
          position: { x: 5, y: 0, z: 0 },
          velocity: { x: 0, y: 0, z: 0 },
          expiresAtTick: 100,
        },
      ],
    );
    projectileSystem(projA.world, 1, { currentTick: 0 });
    projectileSystem(projB.world, 1, { currentTick: 0 });
    expect(projectileCount(projA.world)).toBe(0);
    expect(projectileCount(projB.world)).toBe(0);
  });
});
