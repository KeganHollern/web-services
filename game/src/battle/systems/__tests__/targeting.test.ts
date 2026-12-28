// @vitest-environment node
//
// Headless determinism + behavior suite for TargetingSystem. Pinned to
// the `node` Vitest environment for the same DOM-free reason as
// movement.test.ts: the sim layer is shared with `core/` and must run
// without a browser per determinism.md.

import { describe, expect, test } from 'vitest';

import { maxTurnRateFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { targetingSystem } from '../targeting';
import { createBattleWorld, type BattleWorld } from '../../world';

type ShipSeed = {
  shipClass: ShipClassId;
  faction: FactionId;
  position: { x: number; y: number; z: number };
  heading?: { x: number; y: number; z: number };
  hp?: { current: number; max: number };
};

function seedWorld(ships: ReadonlyArray<ShipSeed>): {
  world: BattleWorld;
  handles: Array<ReturnType<BattleWorld['add']>>;
  ids: number[];
} {
  const world = createBattleWorld();
  const handles = ships.map((s) =>
    world.add({
      position: { ...s.position },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { ...(s.heading ?? { x: 1, y: 0, z: 0 }) },
      hp: { ...(s.hp ?? { current: 80, max: 80 }) },
      faction: { id: s.faction },
      renderable: { meshTemplateId: s.shipClass },
      target: { entityId: null },
    }),
  );
  const ids = handles.map((h) => world.id(h)!);
  return { world, handles, ids };
}

describe('battle/systems/targeting — acquisition', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('selects nearest live enemy by squared distance', () => {
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 10, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    // The charter ship at (0,0,0) should target the marshalate ship at (10,0,0).
    expect(handles[0]!.target!.entityId).toBe(ids[2]);
  });

  test('does not target same-faction ships', () => {
    const { world, handles } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'charter', position: { x: 1, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'charter', position: { x: 2, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    for (const h of handles) {
      expect(h.target!.entityId).toBeNull();
    }
  });

  test('sets target.entityId to null when no live enemies remain', () => {
    const { world, handles } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        position: { x: 5, y: 0, z: 0 },
        hp: { current: 0, max: 80 },
      },
    ]);

    targetingSystem(world, 1);

    expect(handles[0]!.target!.entityId).toBeNull();
  });

  test('does not run acquisition for dead ships', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        hp: { current: 0, max: 80 },
      },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    // Dead charter ship's target stays null (it shouldn't pick anything).
    expect(handles[0]!.target!.entityId).toBeNull();
    // Marshalate ship targets charter by id but charter is dead → null.
    expect(handles[1]!.target!.entityId).toBeNull();
  });

  test('tiebreak by entityId ascending under symmetric distances', () => {
    // Two enemies equidistant from the charter ship at (0,0,0): one at
    // (5,0,0), one at (-5,0,0). The lower-entityId one must be picked.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: -5, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    // Marshalate @ (5,0,0) was added first → lower entityId → wins tiebreak.
    expect(handles[0]!.target!.entityId).toBe(ids[1]);

    // Both marshalate see only the charter ship as an enemy.
    expect(handles[1]!.target!.entityId).toBe(ids[0]);
    expect(handles[2]!.target!.entityId).toBe(ids[0]);
  });

  test('tiebreak holds even when insertion order swaps', () => {
    // Same scenario as above but the symmetric pair is inserted in the
    // opposite order. The charter ship must still target whichever marshalate
    // ship has the lower entityId — i.e. the FIRST-inserted marshalate ship.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: -5, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    // First marshalate added (now at -5,0,0) is lower-id → wins.
    expect(handles[0]!.target!.entityId).toBe(ids[1]);
  });

  test('squared-distance comparison (no sqrt) matches geometric ordering', () => {
    // Diagonal placements where any sqrt-based mistake would re-order.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      // dist² = 9 + 16 = 25
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 3, y: 0, z: 4 } },
      // dist² = 4 + 4 + 4 = 12
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 2, y: 2, z: 2 } },
      // dist² = 25 + 0 + 0 = 25
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);

    // (2,2,2) is closest by squared distance.
    expect(handles[0]!.target!.entityId).toBe(ids[2]);
  });

  test('re-acquires when the prior target dies', () => {
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[1]);

    // Kill the close target between ticks — simulates DamageSystem dropping
    // the ship's HP to 0.
    handles[1]!.hp!.current = 0;

    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[2]);
  });

  test('re-acquires deterministically when current target is removed entirely', () => {
    // A removed entity is the same as a dead one for acquisition purposes:
    // the candidate scan filters by `hp.current > 0`, and a removed entity
    // is not in the archetype query at all.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 5, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
    ]);

    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[1]);

    world.remove(handles[1]!);

    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[2]);
  });
});

describe('battle/systems/targeting — heading rotation', () => {
  test('snaps to desired heading when angle is within maxTurnRate', () => {
    // Frigate maxTurnRate = 0.10 rad. Place target ~0.05 rad off the
    // current heading — well inside the cap. After one tick, heading
    // should match the desired XZ direction exactly.
    const angle = 0.05;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        // Desired direction (cos(angle), 0, sin(angle)) at distance 100.
        position: { x: 100 * cos, y: 0, z: 100 * sin },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    expect(h.x).toBeCloseTo(cos, 12);
    expect(h.y).toBe(0);
    expect(h.z).toBeCloseTo(sin, 12);
  });

  test('rotation step equals exactly maxTurnRate when angle exceeds cap', () => {
    // Frigate maxTurnRate = 0.10 rad. Target is 90° to the side
    // (1.5707... rad off heading). After one tick, heading should have
    // rotated by exactly maxTurnRate, NOT all the way to desired.
    const max = maxTurnRateFor('frigate');
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        // Target at +Z direction → ~90° rotation needed.
        position: { x: 0, y: 0, z: 100 },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    // Heading should be (cos(max), 0, sin(max)) — rotated by max in the
    // +sinTheta direction (which corresponds to +Z target).
    expect(h.x).toBeCloseTo(Math.cos(max), 12);
    expect(h.y).toBe(0);
    expect(h.z).toBeCloseTo(Math.sin(max), 12);
    // Heading remains a unit vector after rotation.
    expect(Math.hypot(h.x, h.y, h.z)).toBeCloseTo(1, 12);
  });

  test('rotation sign tracks the relative target direction', () => {
    // Target on -Z side → opposite-sign rotation from the +Z case.
    const max = maxTurnRateFor('frigate');
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        position: { x: 0, y: 0, z: -100 },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    expect(h.x).toBeCloseTo(Math.cos(max), 12);
    expect(h.z).toBeCloseTo(-Math.sin(max), 12);
  });

  test('per-class turn rate is honored (destroyer turns slower than frigate)', () => {
    // Same 90° offset target, different ship classes.
    const setup = (cls: ShipClassId) =>
      seedWorld([
        {
          shipClass: cls,
          faction: 'charter',
          position: { x: 0, y: 0, z: 0 },
          heading: { x: 1, y: 0, z: 0 },
        },
        {
          shipClass: cls,
          faction: 'marshalate',
          position: { x: 0, y: 0, z: 100 },
        },
      ]);

    const frig = setup('frigate');
    const dest = setup('destroyer');
    targetingSystem(frig.world, 1);
    targetingSystem(dest.world, 1);

    const fz = frig.handles[0]!.heading!.z;
    const dz = dest.handles[0]!.heading!.z;

    // Both ships rotate toward +Z, but the destroyer rotates by a smaller
    // angle than the frigate — its z component should be smaller. Per-class
    // max turn rate flows through `maxTurnRateFor` (which bakes in
    // `combatSpeedMultiplier`) so the expected rotation tracks whatever the
    // balance table publishes.
    expect(fz).toBeCloseTo(Math.sin(maxTurnRateFor('frigate')), 12);
    expect(dz).toBeCloseTo(Math.sin(maxTurnRateFor('destroyer')), 12);
    expect(dz).toBeLessThan(fz);
  });

  test('preserves heading.y component across rotation step', () => {
    // Initial heading has a non-zero y (e.g. spawn-jitter remnant). Yaw
    // rotation around +Y must leave y untouched and preserve overall
    // |heading|.
    const initY = 0.3;
    const initXZMag = Math.sqrt(1 - initY * initY); // keeps |heading| = 1
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: initXZMag, y: initY, z: 0 },
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        position: { x: 0, y: 0, z: 100 },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    expect(h.y).toBe(initY);
    expect(Math.hypot(h.x, h.y, h.z)).toBeCloseTo(1, 12);
  });

  test('does not rotate when target is directly above (no XZ separation)', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 },
      },
      {
        shipClass: 'frigate',
        faction: 'marshalate',
        position: { x: 0, y: 100, z: 0 },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    expect(h.x).toBe(1);
    expect(h.y).toBe(0);
    expect(h.z).toBe(0);
  });

  test('does not modify heading when no live enemy exists', () => {
    const { world, handles } = seedWorld([
      {
        shipClass: 'frigate',
        faction: 'charter',
        position: { x: 0, y: 0, z: 0 },
        heading: { x: 0, y: 0, z: 1 },
      },
    ]);

    targetingSystem(world, 1);

    const h = handles[0]!.heading!;
    expect(h.x).toBe(0);
    expect(h.y).toBe(0);
    expect(h.z).toBe(1);
  });
});

describe('battle/systems/targeting — skirmisher focus-fire on capitals', () => {
  test('a skirmisher prefers a slightly-farther enemy capital over a closer enemy frigate', () => {
    // capitalTargetingBias = 0.4. Enemy frigate at 100 (d²=10000); enemy
    // cruiser at 140 (d²=19600 → 19600*0.4=7840 < 10000). The biased score
    // makes the capital "feel" closer, so the frigate gangs the cruiser.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
      { shipClass: 'cruiser', faction: 'marshalate', position: { x: 140, y: 0, z: 0 } },
    ]);
    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[2]); // the cruiser
  });

  test('a skirmisher still takes a much-closer frigate over a far capital', () => {
    // Enemy frigate at 50 (d²=2500); enemy cruiser at 200 (d²=40000 →
    // *0.4=16000 > 2500). The frigate is close enough that even the bias
    // can't flip it — the skirmisher engages the immediate threat.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
      { shipClass: 'cruiser', faction: 'marshalate', position: { x: 200, y: 0, z: 0 } },
    ]);
    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[1]); // the close frigate
  });

  test('a skirmisher with no enemy capital falls back to nearest enemy', () => {
    const { world, handles, ids } = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 80, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 30, y: 0, z: 0 } },
    ]);
    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[2]); // nearest (30)
  });

  test('a capital attacker keeps pure nearest-enemy targeting (no capital bias)', () => {
    // A cruiser (capital) does NOT apply the focus-fire bias: it just picks
    // the nearest enemy — here the frigate at 100, not the cruiser at 140.
    const { world, handles, ids } = seedWorld([
      { shipClass: 'cruiser', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 100, y: 0, z: 0 } },
      { shipClass: 'cruiser', faction: 'marshalate', position: { x: 140, y: 0, z: 0 } },
    ]);
    targetingSystem(world, 1);
    expect(handles[0]!.target!.entityId).toBe(ids[1]); // nearest (frigate @100)
  });
});

describe('battle/systems/targeting — determinism', () => {
  test('symmetric scenario yields bit-identical output across runs', () => {
    const seed = (): ReadonlyArray<ShipSeed> => [
      { shipClass: 'frigate', faction: 'charter', position: { x: -10, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'charter', position: { x: -10, y: 0, z: 5 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 10, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 10, y: 0, z: 5 } },
    ];

    const runOnce = () => {
      const { world, handles } = seedWorld(seed());
      for (let t = 0; t < 30; t++) targetingSystem(world, 1);
      return handles.map((h) => ({
        target: h.target!.entityId,
        heading: { ...h.heading! },
      }));
    };

    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
  });

  test('iteration order is independent of insertion order', () => {
    // Same ships, two insertion orders — final per-ship state must match
    // when looked up by the (faction, position) identity.
    const a = seedWorld([
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 80, y: 0, z: 0 } },
    ]);
    const b = seedWorld([
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 80, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'charter', position: { x: 0, y: 0, z: 0 } },
      { shipClass: 'frigate', faction: 'marshalate', position: { x: 50, y: 0, z: 0 } },
    ]);

    for (let t = 0; t < 30; t++) {
      targetingSystem(a.world, 1);
      targetingSystem(b.world, 1);
    }

    // Charter ship in `a` is handles[0]; in `b` it's handles[1]. Both should
    // have rotated identically toward the marshalate ship at (50,0,0), the
    // closer enemy.
    expect(a.handles[0]!.heading).toEqual(b.handles[1]!.heading);
  });
});
