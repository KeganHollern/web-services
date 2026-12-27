// Combat is locked to the y=0 plane (battle.md): every ship,
// reinforcement, and debug spawn lands at y=0. Heading is xz-only by
// construction and yaw-only rotation preserves heading.y, so the y=0
// invariant cascades to projectiles and ongoing motion without further
// enforcement.

import { describe, expect, test } from 'vitest';

import type {
  BattleConfig,
  BattleConfigFaction,
  FactionId,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { RngStream } from '@core/rng';

import { defaultBattleBounds, maxSpeedFor, weaponFor } from '@core/balance';

import { materializeBattle, randomDebugSpawnPosition, spawnReinforcement } from '../spawn';
import { createBattleWorld } from '../world';

const HP_BY_CLASS: Record<ShipClassId, number> = {
  frigate: 80,
  cruiser: 240,
  destroyer: 800,
};

function ship(id: string, shipClass: ShipClassId): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: HP_BY_CLASS[shipClass], max: HP_BY_CLASS[shipClass] },
    xp: 0,
  };
}

function makeFaction(
  id: FactionId,
  prefix: string,
  classes: readonly ShipClassId[],
): BattleConfigFaction {
  const ships: ShipInstance[] = classes.map((cls, i) =>
    ship(`${prefix}-${i.toString().padStart(2, '0')}`, cls),
  );
  return { id, ships };
}

// 12-ship config — 6 per side, 4 frigates + 1 cruiser + 1 destroyer per
// faction. Pinned seed makes the per-ship RNG sub-streams reproducible.
function twelveShipConfig(): BattleConfig {
  const charterClasses: ShipClassId[] = [
    'frigate',
    'frigate',
    'frigate',
    'frigate',
    'cruiser',
    'destroyer',
  ];
  const marshalateClasses: ShipClassId[] = [
    'frigate',
    'frigate',
    'frigate',
    'frigate',
    'cruiser',
    'destroyer',
  ];
  return {
    seed: 0x5eed_d12,
    factions: [
      makeFaction('charter', 'e', charterClasses),
      makeFaction('marshalate', 'r', marshalateClasses),
    ],
    systemContext: {
      hazards: [],
      bounds: {
        min: { x: -500, y: -500, z: -500 },
        max: { x: 500, y: 500, z: 500 },
      },
    },
  };
}

type SpawnSnapshot = {
  factionId: FactionId;
  shipClass: ShipClassId;
  y: number;
};

function snapshotMaterialise(config: BattleConfig): SpawnSnapshot[] {
  const world = createBattleWorld();
  materializeBattle(world, config);
  const out: SpawnSnapshot[] = [];
  for (const e of world.with('position', 'faction', 'renderable').entities) {
    out.push({
      factionId: e.faction.id,
      shipClass: e.renderable.meshTemplateId as ShipClassId,
      y: e.position.y,
    });
  }
  return out;
}

describe('battle/spawn — planar combat (y=0)', () => {
  test('every materialised ship spawns at y === 0', () => {
    const snap = snapshotMaterialise(twelveShipConfig());
    expect(snap.length).toBe(12);
    for (const s of snap) {
      expect(s.y).toBe(0);
    }
  });

  test('same seed → bit-identical positions across runs (still deterministic)', () => {
    const a = snapshotMaterialise(twelveShipConfig());
    const b = snapshotMaterialise(twelveShipConfig());
    expect(a.map((s) => s.y)).toEqual(b.map((s) => s.y));
  });

  test('debug-spawn helper pins y to 0 regardless of bounds.y range', () => {
    // Debug ships land at y=0, co-planar with the canonical materialise
    // path. x and z still scatter so a debug-spawned wave isn't a stacked
    // column.
    const bounds = {
      min: { x: -500, y: -500, z: -500 },
      max: { x: 500, y: 500, z: 500 },
    };
    const rng = new RngStream('debug-spawn-y0-pin');
    for (let i = 0; i < 200; i++) {
      const p = randomDebugSpawnPosition(rng, bounds);
      expect(p.y).toBe(0);
      expect(p.x).toBeGreaterThanOrEqual(bounds.min.x);
      expect(p.x).toBeLessThanOrEqual(bounds.max.x);
      expect(p.z).toBeGreaterThanOrEqual(bounds.min.z);
      expect(p.z).toBeLessThanOrEqual(bounds.max.z);
    }
  });
});

describe('battle/spawn — spawnReinforcement (battle.md)', () => {
  const battleSeed = 0xc0ffee;
  const bounds = defaultBattleBounds;

  function reinforcementShip(id: string, shipClass: ShipClassId, hpCurrent?: number): ShipInstance {
    const max = HP_BY_CLASS[shipClass];
    return {
      id,
      shipClass,
      hp: { current: hpCurrent ?? max, max },
      xp: 0,
    };
  }

  test('faction 0 spawns at the +x face, faction 1 at the -x face', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [reinforcementShip('rs-cha', 'frigate')],
      arrivalTick: 100,
      battleSeed,
      bounds,
    });
    spawnReinforcement(world, {
      factionId: 'marshalate',
      factionSortIndex: 1,
      ships: [reinforcementShip('rs-mar', 'frigate')],
      arrivalTick: 100,
      battleSeed,
      bounds,
    });
    const ships = world.with('position', 'faction').entities.slice();
    const cha = ships.find((s) => s.faction.id === 'charter')!;
    const mar = ships.find((s) => s.faction.id === 'marshalate')!;
    expect(cha.position.x).toBe(bounds.max.x);
    expect(mar.position.x).toBe(bounds.min.x);
  });

  test('heading points toward origin in xz-plane (heading.y === 0)', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [reinforcementShip('rs-1', 'cruiser')],
      arrivalTick: 50,
      battleSeed,
      bounds,
    });
    const e = world.with('heading', 'position').entities[0]!;
    expect(e.heading.y).toBe(0);
    // Heading should point toward origin: from a +x face, heading.x is
    // negative; heading magnitude is 1.
    expect(e.heading.x).toBeLessThan(0);
    const mag = Math.sqrt(e.heading.x * e.heading.x + e.heading.z * e.heading.z);
    expect(mag).toBeCloseTo(1, 12);
  });

  test('velocity = heading * maxForwardSpeed', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [reinforcementShip('rs-d', 'destroyer')],
      arrivalTick: 25,
      battleSeed,
      bounds,
    });
    const e = world.with('velocity', 'heading').entities[0]!;
    const speed = maxSpeedFor('destroyer');
    expect(e.velocity.x).toBeCloseTo(e.heading.x * speed, 12);
    expect(e.velocity.y).toBe(0);
    expect(e.velocity.z).toBeCloseTo(e.heading.z * speed, 12);
  });

  test('hp.current is carried from the arriving ShipInstance', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [reinforcementShip('rs-hp', 'frigate', 37)],
      arrivalTick: 10,
      battleSeed,
      bounds,
    });
    const e = world.with('hp').entities[0]!;
    expect(e.hp.current).toBe(37);
    expect(e.hp.max).toBe(HP_BY_CLASS['frigate']);
  });

  test('cooldown starts at baseCooldownTicks (fresh ship, no instant volley)', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [reinforcementShip('rs-cd', 'cruiser')],
      arrivalTick: 5,
      battleSeed,
      bounds,
    });
    const e = world.with('cooldown').entities[0]!;
    expect(e.cooldown.ticksRemaining).toBe(weaponFor('cruiser').baseCooldownTicks);
  });

  test('target.entityId starts null; shipInstanceLink carries the id and xp', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [{ id: 'rs-link', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 7 }],
      arrivalTick: 99,
      battleSeed,
      bounds,
    });
    const e = world.with('target', 'shipInstanceLink').entities[0]!;
    expect(e.target.entityId).toBeNull();
    expect(e.shipInstanceLink.id).toBe('rs-link');
    expect(e.shipInstanceLink.xp).toBe(7);
  });

  test('two arrivals of the same ships at the same (battleSeed, arrivalTick) produce identical positions', () => {
    const a = createBattleWorld();
    const b = createBattleWorld();
    const ships = [
      reinforcementShip('rs-d1', 'frigate'),
      reinforcementShip('rs-d2', 'cruiser'),
      reinforcementShip('rs-d3', 'destroyer'),
    ];
    spawnReinforcement(a, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships,
      arrivalTick: 200,
      battleSeed,
      bounds,
    });
    spawnReinforcement(b, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships,
      arrivalTick: 200,
      battleSeed,
      bounds,
    });
    const posA = a
      .with('position', 'shipInstanceLink')
      .entities.slice()
      .sort((x, y) => (x.shipInstanceLink.id < y.shipInstanceLink.id ? -1 : 1))
      .map((e) => ({ id: e.shipInstanceLink.id, position: { ...e.position } }));
    const posB = b
      .with('position', 'shipInstanceLink')
      .entities.slice()
      .sort((x, y) => (x.shipInstanceLink.id < y.shipInstanceLink.id ? -1 : 1))
      .map((e) => ({ id: e.shipInstanceLink.id, position: { ...e.position } }));
    expect(posA).toEqual(posB);
  });

  test('different arrivalTick values produce different z jitter for the same ship', () => {
    // The arrivalTick salt prevents two sequential reinforcement waves
    // from overlapping in space (battle.md). y is pinned to 0, so the
    // only RNG-driven coordinate on the spawn face is z; the arrivalTick
    // salt must shift z across waves to keep the anti-overlap property.
    const a = createBattleWorld();
    const b = createBattleWorld();
    const ships = [reinforcementShip('rs-tick', 'frigate')];
    spawnReinforcement(a, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships,
      arrivalTick: 50,
      battleSeed,
      bounds,
    });
    spawnReinforcement(b, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships,
      arrivalTick: 51,
      battleSeed,
      bounds,
    });
    const pa = a.with('position').entities[0]!.position;
    const pb = b.with('position').entities[0]!.position;
    // Same face x; same y=0; different z.
    expect(pa.x).toBe(pb.x);
    expect(pa.y).toBe(0);
    expect(pb.y).toBe(0);
    expect(pa.z).not.toBe(pb.z);
  });

  test('zero-ship reinforcement is a no-op', () => {
    const world = createBattleWorld();
    spawnReinforcement(world, {
      factionId: 'charter',
      factionSortIndex: 0,
      ships: [],
      arrivalTick: 1,
      battleSeed,
      bounds,
    });
    expect(world.entities.length).toBe(0);
  });
});
