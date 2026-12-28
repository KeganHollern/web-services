// @vitest-environment node
//
// Headless suite for WeaponSystem. Same `node` pinning as movement.test.ts /
// targeting.test.ts — sim code must be DOM-free per determinism.md.
//
// Coverage targets:
//   - cooldown decrement + fire-when-ready (battle.md)
//   - range check uses squared distance, no `Math.sqrt`
//   - target liveness gate (dead target → no fire)
//   - bankruptcy multipliers stamped into the projectile + cooldown
//     (battle.md: damage `* 0.9`, cooldown `* 1.1`, both `Math.floor`-ed)
//   - solvent factions skip the multiplier and produce exact integer values
//   - projectile entity carries (position, velocity, projectile) with
//     velocity = heading * projectileSpeed and expiresAtTick set from
//     `currentTick + projectileLifetimeTicks`
//   - determinism — two runs with the same input produce identical world
//     states (cooldowns + projectile counts + projectile positions)

import { describe, expect, test } from 'vitest';

import { bankruptcyCooldownMultiplier, bankruptcyDamageMultiplier, weaponFor } from '@core/balance';
import type { BankruptcyStatus, FactionId, ShipClassId } from '@core/types';

import { weaponSystem, allSolventFactionStatus } from '../weapon';
import { createBattleWorld, type BattleWorld } from '../../world';
import { addShipEntity } from '../../spawn';

type ShipSeed = {
  shipClass: ShipClassId;
  faction: FactionId;
  position: { x: number; y: number; z: number };
  heading?: { x: number; y: number; z: number };
  hp?: { current: number; max: number };
  // Pre-set target (skip the targeting system in these tests). `null` is
  // valid; many tests want a ship that can't fire because it has no target.
  targetIndex?: number | null;
  cooldownTicks?: number;
};

function seedWorld(ships: ReadonlyArray<ShipSeed>): {
  world: BattleWorld;
  handles: Array<ReturnType<BattleWorld['add']>>;
  ids: number[];
} {
  const world = createBattleWorld();
  // Capture handles from `addShipEntity`'s return value. `world.with(...)`
  // walks miniplex's reverse iterator, so going through a query would give
  // us the ships in the *opposite* of insertion order — see the existing
  // targeting/movement test helpers, which use `world.add` directly for the
  // same reason.
  const handles = ships.map((s) =>
    addShipEntity(world, {
      factionId: s.faction,
      shipClass: s.shipClass,
      position: { ...s.position },
      heading: { ...(s.heading ?? { x: 1, y: 0, z: 0 }) },
      velocity: { x: 0, y: 0, z: 0 },
      hp: s.hp ?? { current: 80, max: 80 },
      initialCooldownTicks: s.cooldownTicks ?? 0,
    }),
  );
  const ids = handles.map((h) => world.id(h)!);

  // Wire pre-set targets by index after id resolution.
  for (let i = 0; i < ships.length; i++) {
    const seed = ships[i]!;
    if (seed.targetIndex === undefined) continue;
    const target = seed.targetIndex === null ? null : (ids[seed.targetIndex] ?? null);
    handles[i]!.target!.entityId = target;
  }
  return { world, handles, ids };
}

function projectileEntities(world: BattleWorld): ReturnType<BattleWorld['add']>[] {
  return world.with('position', 'velocity', 'projectile').entities.slice();
}

describe('battle/systems/weapon — fire when ready', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('decrements cooldown by 1 each tick when not at 0', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 5,
        targetIndex: null,
      },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(4);
  });

  test('cooldown floored at 0 — never goes negative', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: null,
      },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(0);
  });

  test('fires when cooldown ready, target alive, and target in range', () => {
    // Frigate range = 200; place target at 150 (inside range).
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 150, y: 0, z: 0 } },
    ]);

    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });

    // Exactly one projectile spawned by the charter frigate.
    const proj = projectileEntities(world);
    expect(proj).toHaveLength(1);
    // Cooldown reset to baseCooldownTicks (15 for frigate, solvent path).
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(weaponFor('frigate').baseCooldownTicks);
  });

  test('does NOT fire when out of range (squared-distance check, no sqrt)', () => {
    // Frigate range = 200; place target at 250 (just outside). The squared
    // compare is `dx² <= range²` — 250² = 62500 > 200² = 40000.
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 250, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(0);
    // Cooldown stayed at 0 — no fire happened.
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(0);
  });

  test('fires exactly at range = weapon.range (boundary inclusive)', () => {
    // dx = 200, range = 200 → 200² <= 200², inclusive — must fire.
    const { world } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 200, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(1);
  });

  test('does NOT fire when cooldown still pending', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 5,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(0);
    // Cooldown decremented by 1 (5 → 4).
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(4);
  });

  test('does NOT fire when target is null', () => {
    const { world } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: null,
      },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(0);
  });

  test('does NOT fire when target is dead', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        position: { x: 50, y: 0, z: 0 },
        hp: { current: 0, max: 80 },
      },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(0);
    // Cooldown stays 0 — target was unfit; the firer simply idles this tick.
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(0);
  });

  test('dead firer does not decrement cooldown nor fire', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        hp: { current: 0, max: 80 },
        cooldownTicks: 5,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    expect(projectileEntities(world)).toHaveLength(0);
    // Dead ship's cooldown frozen — no decrement.
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(5);
  });
});

describe('battle/systems/weapon — projectile properties', () => {
  test('spawned projectile copies firer position', () => {
    const { world } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 7, y: -3, z: 11 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: -3, z: 11 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 42,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    expect(proj).toHaveLength(1);
    expect(proj[0]!.position).toEqual({ x: 7, y: -3, z: 11 });
  });

  test('spawned projectile speed = projectileSpeed, aimed at a stationary target ahead', () => {
    // Target is stationary and directly along +X (where heading also points),
    // so the lead-aim intercept resolves to the target's current position and
    // the bolt flies +X at exactly projectileSpeed. frigate projectileSpeed=5.
    const { world } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    const speed = weaponFor('frigate').projectileSpeed;
    expect(proj[0]!.velocity).toEqual({ x: speed, y: 0, z: 0 });
  });

  test('projectile.expiresAtTick = currentTick + projectileLifetimeTicks', () => {
    const { world, handles, ids } = seedWorld([
      {
        shipClass: 'cruiser',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
        hp: { current: 240, max: 240 },
      },
      {
        shipClass: 'cruiser',
        faction: 'marshalate',
        position: { x: 100, y: 0, z: 0 },
        hp: { current: 240, max: 240 },
        // Out of range so the marshalate ship can't fire even with cooldown 0:
        // squared distance 100² = 10000, range² for cruiser-with-self-target
        // is 250² = 62500 — but the marshalate ship has no target to begin with.
        // Pin `cooldownTicks: 5` so the test doesn't depend on the empty-
        // target gate in case the seedWorld helper's defaults change.
        cooldownTicks: 5,
      },
    ]);
    expect(handles[0]!.faction!.id).toBe('charter');
    expect(handles[0]!.target!.entityId).toBe(ids[1]);
    const tick = 1234;
    weaponSystem(world, 1, {
      currentTick: tick,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    expect(proj).toHaveLength(1);
    const lifetime = weaponFor('cruiser').projectileLifetimeTicks;
    expect(proj[0]!.projectile!.expiresAtTick).toBe(tick + lifetime);
    expect(proj[0]!.projectile!.ownerFaction).toBe('charter');
  });

  test('projectile leads the target (intercept aim), not the firer heading', () => {
    // Lead-targeting (replaces dumb-fire): heading points at +Z but the
    // *stationary* target sits at +X. The bolt must aim at the target (+X),
    // NOT along heading (+Z). With a stationary target the intercept point is
    // the target's current position, so the bolt flies straight at it.
    const { world } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 0, y: 0, z: 1 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    const speed = weaponFor('frigate').projectileSpeed;
    // Aimed at the target (+X), not the heading (+Z).
    expect(proj[0]!.velocity!.x).toBeCloseTo(speed, 10);
    expect(proj[0]!.velocity!.z).toBeCloseTo(0, 10);
  });

  test('projectile leads a crossing target ahead of its current position', () => {
    // Target at +X (100,0,0) moving in +Z; the bolt must aim into +Z (ahead
    // of the target's travel) so it intercepts where the target WILL be — the
    // velocity's z component is positive, and x is still the dominant
    // (closing) component.
    const { world, handles, ids } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    // Give the target a crossing velocity (+Z). seedWorld zeroes velocity, so
    // set it directly on the resolved target handle.
    handles[1]!.velocity!.z = 1;
    expect(handles[0]!.target!.entityId).toBe(ids[1]);

    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    expect(proj).toHaveLength(1);
    // Leads into the target's travel direction (+Z) while still closing (+X).
    expect(proj[0]!.velocity!.z).toBeGreaterThan(0);
    expect(proj[0]!.velocity!.x).toBeGreaterThan(0);
  });
});

describe('battle/systems/weapon — bankruptcy multipliers', () => {
  test('solvent faction stamps base damage and uses base cooldown (exact integers)', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const proj = projectileEntities(world);
    // Frigate damage = 8.
    expect(proj[0]!.projectile!.damage).toBe(weaponFor('frigate').damage);
    // Frigate baseCooldownTicks = 15.
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(weaponFor('frigate').baseCooldownTicks);
  });

  test('bankrupt faction floors damage and cooldown by their multipliers', () => {
    const bankruptFor = (id: FactionId): BankruptcyStatus =>
      id === 'charter' ? 'bankrupt' : 'solvent';

    // Cruiser damage 30, baseCooldownTicks 45 — both produce non-integer
    // intermediate values that exercise `Math.floor`. 30 * 0.9 = 27 (integer
    // by accident); 45 * 1.1 = 49.5 → floor 49.
    const { world, handles } = seedWorld([
      {
        shipClass: 'cruiser',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
        hp: { current: 240, max: 240 },
      },
      {
        shipClass: 'cruiser',
        faction: 'marshalate',
        position: { x: 100, y: 0, z: 0 },
        hp: { current: 240, max: 240 },
      },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: bankruptFor,
    });
    const proj = projectileEntities(world);
    expect(proj[0]!.projectile!.damage).toBe(
      Math.floor(weaponFor('cruiser').damage * bankruptcyDamageMultiplier),
    );
    expect(handles[0]!.cooldown!.ticksRemaining).toBe(
      Math.floor(weaponFor('cruiser').baseCooldownTicks * bankruptcyCooldownMultiplier),
    );
  });

  test('bankrupt faction has SLOWER cooldown than solvent (longer ticksRemaining)', () => {
    // A bankrupt faction has a slower cooldown. For frigate
    // baseCooldownTicks=15 → solvent 15, bankrupt floor(15 * 1.1) =
    // floor(16.5) = 16.
    const setup = (status: BankruptcyStatus) => {
      const { world, handles } = seedWorld([
        {
          shipClass: 'frigate',
          faction: 'charter',
          position: { x: 0, y: 0, z: 0 },
          cooldownTicks: 0,
          targetIndex: 1,
        },
        { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
      ]);
      weaponSystem(world, 1, {
        currentTick: 0,
        factionStatus: () => status,
      });
      return handles[0]!.cooldown!.ticksRemaining;
    };
    const solvent = setup('solvent');
    const bankrupt = setup('bankrupt');
    expect(bankrupt).toBeGreaterThan(solvent);
  });

  test('damage stamped at fire time, not re-evaluated by later ticks', () => {
    // Stamp once with bankrupt status, then run more ticks under a solvent
    // status — the projectile's damage field must NOT change.
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    weaponSystem(world, 1, {
      currentTick: 0,
      factionStatus: () => 'bankrupt',
    });
    const proj0 = projectileEntities(world);
    const stampedDamage = proj0[0]!.projectile!.damage;

    // Re-set the firer's cooldown so it could fire again under a different
    // status; what we're checking is that the EXISTING projectile's damage
    // field is unchanged.
    handles[0]!.cooldown!.ticksRemaining = 5;
    weaponSystem(world, 1, {
      currentTick: 1,
      factionStatus: allSolventFactionStatus,
    });
    expect(proj0[0]!.projectile!.damage).toBe(stampedDamage);
  });
});

describe('battle/systems/weapon — determinism', () => {
  test('two runs with identical inputs produce identical projectile streams', () => {
    const buildWorld = (): BattleWorld => {
      const seed: ReadonlyArray<ShipSeed> = [
        {
          shipClass: 'frigate',
          faction: 'charter',
          position: { x: -50, y: 0, z: 0 },
          cooldownTicks: 0,
          targetIndex: 2,
        },
        {
          shipClass: 'cruiser',
          faction: 'charter',
          position: { x: -100, y: 5, z: 0 },
          cooldownTicks: 3,
          targetIndex: 3,
          hp: { current: 240, max: 240 },
        },
        {
          shipClass: 'frigate',
          faction: 'marshalate',
          position: { x: 50, y: 0, z: 0 },
          cooldownTicks: 7,
          targetIndex: 0,
        },
        {
          shipClass: 'destroyer',
          faction: 'marshalate',
          position: { x: 100, y: 0, z: 5 },
          cooldownTicks: 0,
          targetIndex: 1,
          hp: { current: 800, max: 800 },
        },
      ];
      const { world } = seedWorld(seed);
      return world;
    };

    const runOnce = (): {
      cooldowns: number[];
      projectiles: Array<{
        position: { x: number; y: number; z: number };
        velocity: { x: number; y: number; z: number };
        damage: number;
        expiresAtTick: number;
      }>;
    } => {
      const world = buildWorld();
      for (let t = 0; t < 30; t++) {
        weaponSystem(world, 1, {
          currentTick: t,
          factionStatus: allSolventFactionStatus,
        });
      }
      const ships = world.with('cooldown').entities.slice();
      const cooldowns = ships.map((s) => s.cooldown.ticksRemaining);
      const proj = projectileEntities(world).map((p) => ({
        position: { ...p.position! },
        velocity: { ...p.velocity! },
        damage: p.projectile!.damage,
        expiresAtTick: p.projectile!.expiresAtTick,
      }));
      return { cooldowns, projectiles: proj };
    };

    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
    // Sanity: at least one fire actually happened.
    expect(a.projectiles.length).toBeGreaterThan(0);
  });

  test('iteration is sorted by entityId — same outcome regardless of insertion order', () => {
    // WeaponSystem only mutates per-firer state and spawns one projectile
    // per firer, so the projectile *count* is invariant. We assert that the
    // set of projectile damage stamps + stamping ship faction is the same
    // across two insertion orders. (Comparing positions would break: the
    // projectile copies the firer's position, which depends on insertion
    // order via the seed.)
    const orderA = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 1,
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);
    weaponSystem(orderA.world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const aProj = projectileEntities(orderA.world);

    const orderB = seedWorld([
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        cooldownTicks: 0,
        targetIndex: 0,
      },
    ]);
    weaponSystem(orderB.world, 1, {
      currentTick: 0,
      factionStatus: allSolventFactionStatus,
    });
    const bProj = projectileEntities(orderB.world);

    expect(aProj).toHaveLength(1);
    expect(bProj).toHaveLength(1);
    expect(aProj[0]!.projectile!.damage).toBe(bProj[0]!.projectile!.damage);
    expect(aProj[0]!.projectile!.ownerFaction).toBe(bProj[0]!.projectile!.ownerFaction);
  });
});
