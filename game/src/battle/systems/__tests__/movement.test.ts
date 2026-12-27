// @vitest-environment node
//
// Headless determinism + behavior suite for MovementSystem. Pinned to the
// `node` Vitest environment so the "headless-capable" assertion below is
// meaningful even if a sibling test file in the same pool opts into jsdom —
// the dom-free invariant for sim code is the same pattern as
// `src/core/__tests__/dom-free.test.ts`.
//
// Three.js `Vector3` IS imported transitively via the system under test —
// battle.md routes Vec3 ops through Three.js for IEEE-754-determinism.
// Vector3 itself is plain JS with no DOM dependency, so the import resolves
// cleanly in Node.

import { describe, expect, test } from 'vitest';

import { dogfightOrbitBias, maxAccelFor, maxSpeedFor, maxTurnRateFor } from '@core/balance';

import { clampTurnRate, movementSystem } from '../movement';
import { createBattleWorld } from '../../world';
import type { ShipClassId } from '@core/types';

// Helper: run movementSystem `ticks` times with a fixed `dt`, returning the
// snapshotted positions of the seeded ship list (in seed order).
function runScenario(
  ships: ReadonlyArray<{
    shipClass: ShipClassId;
    position: { x: number; y: number; z: number };
    velocity: { x: number; y: number; z: number };
  }>,
  ticks: number,
  dt: number,
): Array<{ x: number; y: number; z: number }> {
  const world = createBattleWorld();
  const handles = ships.map((s) =>
    world.add({
      position: { ...s.position },
      velocity: { ...s.velocity },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: s.shipClass },
      target: { entityId: null },
    }),
  );

  for (let t = 0; t < ticks; t++) {
    movementSystem(world, dt);
  }

  return handles.map((h) => ({ ...h.position }));
}

describe('battle/systems/movement', () => {
  test('runs in Node with no DOM globals', () => {
    // Structural complement to core/__tests__/dom-free.test.ts. The file
    // header pins this suite to `node`, so `window` and `document` must be
    // undefined here. If a future change pulls a DOM-dependent module into
    // movement.ts, the import above would crash before this assertion runs.
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('integrates position += velocity * dt for entities with Position + Velocity', () => {
    const world = createBattleWorld();
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 1, y: 0, z: 0 },
      renderable: { meshTemplateId: 'frigate' }, // maxSpeed 2.7 — no clamp at |v|=1
    });

    movementSystem(world, 1);
    expect(ship.position).toEqual({ x: 1, y: 0, z: 0 });

    movementSystem(world, 1);
    movementSystem(world, 1);
    expect(ship.position).toEqual({ x: 3, y: 0, z: 0 });
  });

  test('respects the dt parameter (fixed sim step, NOT wall clock)', () => {
    const world = createBattleWorld();
    // Velocity strictly below the effective frigate max
    // (`maxSpeedFor('frigate')`, post-`combatSpeedMultiplier`) so the speed
    // clamp branch is a no-op and position accumulates the raw velocity
    // bit-exactly. 1 u/tick × 0.5 × 2 = 1.0 total displacement.
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 1, y: 0, z: 0 },
      renderable: { meshTemplateId: 'frigate' },
    });

    // Two ticks at dt=0.5 should equal one tick at dt=1.0 in displacement.
    movementSystem(world, 0.5);
    movementSystem(world, 0.5);
    expect(ship.position).toEqual({ x: 1, y: 0, z: 0 });
  });

  test('clamps velocity magnitude to maxSpeedFor(shipClass) for ship entities', () => {
    const world = createBattleWorld();
    // Frigate maxSpeed = 2.7. Velocity magnitude = sqrt(100 + 0 + 0) = 10.
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 10, y: 0, z: 0 },
      renderable: { meshTemplateId: 'frigate' },
    });

    movementSystem(world, 1);

    // Velocity is clamped in place; position advanced by the clamped vector.
    const max = maxSpeedFor('frigate');
    expect(ship.velocity.x).toBeCloseTo(max, 12);
    expect(ship.velocity.y).toBe(0);
    expect(ship.velocity.z).toBe(0);
    expect(ship.position.x).toBeCloseTo(max, 12);
  });

  test('clamp preserves direction (3D diagonal velocity)', () => {
    const world = createBattleWorld();
    // |(3,4,0)| = 5, well above destroyer max (0.83).
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 3, y: 4, z: 0 },
      renderable: { meshTemplateId: 'destroyer' },
    });

    movementSystem(world, 1);
    const max = maxSpeedFor('destroyer');
    const len = Math.hypot(ship.velocity.x, ship.velocity.y, ship.velocity.z);
    expect(len).toBeCloseTo(max, 12);
    // Direction preserved: original was (0.6, 0.8, 0), so clamped velocity is
    // (0.6 * max, 0.8 * max, 0).
    expect(ship.velocity.x).toBeCloseTo(0.6 * max, 12);
    expect(ship.velocity.y).toBeCloseTo(0.8 * max, 12);
  });

  test('does not move entities without a Renderable (projectiles are owned by projectileSystem)', () => {
    const world = createBattleWorld();
    // movementSystem moves ship entities only; projectileSystem owns
    // projectile motion (battle.md). A position+velocity entity without
    // `renderable` (the projectile shape from `weaponSystem`) must be
    // skipped here so it isn't double-stepped (move via movementSystem
    // AND move via projectileSystem in the same tick → 2×
    // projectileSpeed).
    const projectile = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 50, y: 0, z: 0 },
    });

    movementSystem(world, 1);
    expect(projectile.velocity.x).toBe(50);
    expect(projectile.position.x).toBe(0);
  });

  test('does NOT advance entities missing Position or Velocity', () => {
    const world = createBattleWorld();
    const positionOnly = world.add({ position: { x: 0, y: 0, z: 0 } });
    const velocityOnly = world.add({ velocity: { x: 5, y: 0, z: 0 } });

    movementSystem(world, 1);

    expect(positionOnly.position).toEqual({ x: 0, y: 0, z: 0 });
    expect(velocityOnly.velocity).toEqual({ x: 5, y: 0, z: 0 });
  });

  test('headless N-tick run is deterministic across two seeded worlds', () => {
    // Determinism core check: two independent worlds, same seeded ships, same
    // tick count, same dt → bit-identical position output.
    const ships = [
      {
        shipClass: 'frigate' as const,
        position: { x: -10, y: 0, z: 0 },
        velocity: { x: 1.5, y: 0, z: 0.5 },
      },
      {
        shipClass: 'cruiser' as const,
        position: { x: 0, y: 5, z: 0 },
        velocity: { x: 0.7, y: -0.2, z: 0.0 },
      },
      {
        shipClass: 'destroyer' as const,
        position: { x: 10, y: 0, z: -5 },
        velocity: { x: -0.5, y: 0.0, z: 0.6 },
      },
    ];

    const a = runScenario(ships, 60, 1);
    const b = runScenario(ships, 60, 1);
    expect(a).toEqual(b);

    // Sanity: positions actually advanced (not all zeros).
    expect(a[0]).not.toEqual(ships[0].position);
  });

  test('headless run with above-max velocity converges deterministically', () => {
    // Excessive initial velocity exercises the normalize() / sqrt() path on
    // every clamp branch. Re-running must yield bit-identical output, which
    // pins the IEEE-754-correctly-rounded sqrt assumption.
    const ships = [
      {
        shipClass: 'frigate' as const,
        position: { x: 0, y: 0, z: 0 },
        velocity: { x: 17, y: 23, z: -11 },
      },
      {
        shipClass: 'destroyer' as const,
        position: { x: 100, y: 0, z: 0 },
        velocity: { x: -50, y: 7, z: 3 },
      },
    ];
    const a = runScenario(ships, 100, 1);
    const b = runScenario(ships, 100, 1);
    expect(a).toEqual(b);
  });

  test('iteration is independent of insertion order (sorted by entityId)', () => {
    // Movement is a per-entity local update, so order shouldn't affect output
    // — but battle.md still requires sorted iteration. This test pins both:
    // same ships added in different orders produce the same final positions
    // per ship.
    const seedA = runScenario(
      [
        {
          shipClass: 'frigate',
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 1, y: 0, z: 0 },
        },
        {
          shipClass: 'cruiser',
          position: { x: 5, y: 0, z: 0 },
          velocity: { x: 0, y: 1, z: 0 },
        },
      ],
      30,
      1,
    );
    const seedB = runScenario(
      [
        {
          shipClass: 'cruiser',
          position: { x: 5, y: 0, z: 0 },
          velocity: { x: 0, y: 1, z: 0 },
        },
        {
          shipClass: 'frigate',
          position: { x: 0, y: 0, z: 0 },
          velocity: { x: 1, y: 0, z: 0 },
        },
      ],
      30,
      1,
    );

    // seedA[0] = frigate, seedB[1] = frigate → same final position.
    expect(seedA[0]).toEqual(seedB[1]);
    expect(seedA[1]).toEqual(seedB[0]);
  });
});

describe('battle/systems/movement — velocity snap (battle.md)', () => {
  test('with a target, velocity is re-derived from heading (right-bank applied)', () => {
    // battle.md: with a target, velocity must be re-derived from the
    // post-targeting heading every tick — it must not coast in its
    // spawn-time direction regardless of heading rotation. A uniform
    // right-bank is layered on top: the post-snap velocity equals
    // `(heading + bias * right) / |..| * max`, total magnitude `max`.
    // The pre-snap velocity is irrelevant.
    const world = createBattleWorld();
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      // Heading 90° off velocity: heading aligned +x, velocity aligned +z.
      velocity: { x: 0, y: 0, z: 5 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: 42 }, // any non-null target id triggers the snap
    });

    movementSystem(world, 1);

    const max = maxSpeedFor('frigate');
    // Velocity magnitude pinned at per-class max despite the bank mix.
    const speed = Math.hypot(ship.velocity.x, ship.velocity.y, ship.velocity.z);
    expect(speed).toBeCloseTo(max, 10);
    // No vertical drift in v1's yaw-only sim.
    expect(ship.velocity.y).toBe(0);
    // Heading is +X, right is +Z, so the bank shifts velocity into the
    // positive-Z quadrant while preserving a positive-X major component
    // — a strictly different vector from the pre-snap `+Z`-only velocity.
    expect(ship.velocity.x).toBeGreaterThan(0);
    expect(ship.velocity.z).toBeGreaterThan(0);
    // Position integration advances along the same velocity this tick —
    // confirming the snap happens before integration, not after.
    expect(ship.position.x).toBeCloseTo(ship.velocity.x, 10);
    expect(ship.position.z).toBeCloseTo(ship.velocity.z, 10);
  });

  test('coasts on last velocity when target.entityId === null', () => {
    // Without a target ships coast at their last Velocity (battle.md). This
    // matters in the brief window after the last enemy dies and before
    // BattleResult emits.
    const world = createBattleWorld();
    // Pick a coasting velocity strictly below the effective cruiser max
    // (`maxSpeedFor('cruiser')`, post-`combatSpeedMultiplier` — 0.85 at
    // mult=0.5) so the speed clamp branch in MovementSystem is a no-op.
    // Components are exactly representable in IEEE 754 (powers of two with
    // terminating binary expansion) so repeated `position += velocity`
    // accumulation is bit-exact and the final position assertion can use
    // `toBe` rather than `toBeCloseTo`.
    const cruiseV = { x: 0.5, y: 0, z: 0.25 };
    const ship = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { ...cruiseV },
      heading: { x: 1, y: 0, z: 0 }, // heading is irrelevant when target is null
      hp: { current: 240, max: 240 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'cruiser' },
      target: { entityId: null },
    });

    const N = 12;
    for (let t = 0; t < N; t++) movementSystem(world, 1);

    // Velocity vector preserved bit-exactly — no snap, no clamp.
    expect(ship.velocity.x).toBe(cruiseV.x);
    expect(ship.velocity.y).toBe(cruiseV.y);
    expect(ship.velocity.z).toBe(cruiseV.z);
    // Position advanced N * velocity, bit-exact under integer N and the
    // exactly-representable velocity components above.
    expect(ship.position.x).toBe(cruiseV.x * N);
    expect(ship.position.y).toBe(cruiseV.y * N);
    expect(ship.position.z).toBe(cruiseV.z * N);
  });

  test('accel-limited steering converges to the same velocity regardless of pre-snap velocity', () => {
    // Steering isn't an instant snap — velocity is acceleration-limited toward
    // a desired vector derived from `heading` (plus the uniform right-bank).
    // The desired vector is a pure function of `heading`, so two ships with
    // the same heading converge to the SAME velocity over enough ticks
    // regardless of their (wildly different) starting velocities. They are
    // different factions and their targets don't resolve to a real entity — a
    // skirmisher's bank is heading-only, so neither separation nor target
    // lookup perturbs this.
    // Positions are far apart so the separation force never engages — this
    // isolates the accel-convergence behavior. (Coincident ships would trigger
    // the separation nudge and never settle on the pure-bank velocity.)
    const world = createBattleWorld();
    const slow = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 0.001, y: 0, z: 0 },
      heading: { x: 0, y: 0, z: 1 },
      hp: { current: 80, max: 80 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: 1 },
    });
    const fast = world.add({
      position: { x: 5000, y: 0, z: 0 },
      velocity: { x: 100, y: 100, z: 100 },
      heading: { x: 0, y: 0, z: 1 },
      hp: { current: 80, max: 80 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: 2 },
    });

    // Enough ticks for the high-velocity ship to shed its momentum and steer
    // onto the desired heading; once within `maxAccel` of desired the step
    // lands on it exactly, so both ships settle to the identical desired
    // velocity.
    for (let t = 0; t < 80; t++) movementSystem(world, 1);

    const max = maxSpeedFor('frigate');
    const slowSpeed = Math.hypot(slow.velocity.x, slow.velocity.y, slow.velocity.z);
    const fastSpeed = Math.hypot(fast.velocity.x, fast.velocity.y, fast.velocity.z);
    expect(slowSpeed).toBeCloseTo(max, 10);
    expect(fastSpeed).toBeCloseTo(max, 10);
    expect(slow.velocity).toEqual(fast.velocity);
  });
});

describe('battle/systems/movement — dogfight right-bank', () => {
  // Helper: spawn a single engaged frigate with a target id pinned. The
  // bank is uniform — a function of `heading` only — so the target's
  // position and class do not affect the post-snap velocity. The target
  // id just satisfies the `target.entityId !== null` predicate that
  // routes the ship into the targeted-motion branch.
  function seedTargeted(selfHeading: { x: number; y: number; z: number }) {
    const world = createBattleWorld();
    const self = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { ...selfHeading },
      hp: { current: 80, max: 80 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'frigate' as const },
      target: { entityId: 1 }, // any non-null id triggers the targeted branch
    });
    return { world, self };
  }

  test("with a target, velocity is rotated toward the ship's right (heading +X → +Z bias)", () => {
    // `right = heading × up = (-h.z, 0, h.x)`. For heading=+X, right=+Z,
    // so the post-bank velocity must have a strictly positive Z component
    // while X stays positive (still mostly pursuing).
    const { world, self } = seedTargeted({ x: 1, y: 0, z: 0 });

    movementSystem(world, 1);

    expect(self.velocity!.z).toBeGreaterThan(0);
    expect(self.velocity!.x).toBeGreaterThan(0);
  });

  test('right-bank direction respects heading: ship facing -X banks toward -Z', () => {
    // Symmetric: facing -X, right = (-h.z, h.x) = (0, -1) → -Z.
    const { world, self } = seedTargeted({ x: -1, y: 0, z: 0 });

    movementSystem(world, 1);

    expect(self.velocity!.z).toBeLessThan(0);
    expect(self.velocity!.x).toBeLessThan(0);
  });

  test('right-bank steady-state speed is per-class maxSpeedFor', () => {
    // At steady state (after the accel-limited ramp from rest) a skirmisher's
    // banked velocity settles at exactly `maxSpeed`. Tested across two heading
    // directions so the assertion fingerprints the renormalise, not a lucky XZ
    // axis alignment.
    const max = maxSpeedFor('frigate');

    for (const h of [
      { x: 1, y: 0, z: 0 },
      { x: 0.6, y: 0, z: 0.8 },
    ]) {
      const { world, self } = seedTargeted(h);
      // ~maxSpeed / maxAccel ticks to ramp from rest; 20 is comfortable
      // headroom for a frigate (1.35 / 0.4 ≈ 4 ticks).
      for (let t = 0; t < 20; t++) movementSystem(world, 1);
      const speed = Math.hypot(self.velocity!.x, self.velocity!.y, self.velocity!.z);
      expect(speed).toBeCloseTo(max, 10);
    }
  });

  test('bank angle equals atan(dogfightOrbitBias) — pure-pursuit + perpendicular blend', () => {
    // Concrete check on the rotation magnitude: with heading=+X the
    // post-bank velocity direction is `(1, bias) / |..|`. The angle
    // between heading and velocity (in XZ) must equal `atan(bias)`.
    const { world, self } = seedTargeted({ x: 1, y: 0, z: 0 });
    movementSystem(world, 1);

    const speed = Math.hypot(self.velocity!.x, self.velocity!.z);
    const cosTheta = self.velocity!.x / speed; // heading is +X, so dot is just v.x
    const sinTheta = self.velocity!.z / speed; // right is +Z, so cross is v.z
    // tan(theta) = sin/cos = bias.
    expect(sinTheta / cosTheta).toBeCloseTo(dogfightOrbitBias, 10);
  });

  test('two ships engaging head-on produce a perpendicular drift, not a head-on ram', () => {
    // Symmetric pair: charter at (-50, 0, 0) facing +X, marshalate at
    // (+50, 0, 0) facing -X. Without the bank, both rams toward x=0
    // along z=0. With the right-bank both peel toward their respective
    // right sides and their final z-positions diverge from 0. Drive
    // movement only (no targeting rotation, no weapon) so the right
    // perpendicular drift is the only signal in the output.
    const world = createBattleWorld();
    const a = world.add({
      position: { x: -50, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: 1 },
    });
    const b = world.add({
      position: { x: 50, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: 2 },
    });

    for (let i = 0; i < 30; i++) movementSystem(world, 1);

    // Right-hand convention: facing +X biases +Z; facing -X biases -Z.
    expect(a.position!.z).toBeGreaterThan(0);
    expect(b.position!.z).toBeLessThan(0);
  });

  test('right-bank path stays deterministic across two independent runs', () => {
    // Equivalent of the existing N-tick determinism sanity, but with the
    // bank branch exercised: a targeted ship driven for 60 ticks must
    // produce bit-identical positions across two independent seeded
    // worlds.
    function once(): { x: number; y: number; z: number } {
      const { world, self } = seedTargeted({ x: 1, y: 0, z: 0 });
      for (let i = 0; i < 60; i++) movementSystem(world, 1);
      return { ...self.position! };
    }
    expect(once()).toEqual(once());
  });
});

describe('battle/systems/movement — role-based steering', () => {
  // Seed a `self` ship of `cls` aimed at a `target` ship, returning both. The
  // self heading points straight at the target so the capital forward-speed
  // ramp acts along the closing axis. Target is an enemy so it is a valid
  // acquisition; movementSystem reads its position from the pre-tick snapshot.
  function seedSelfVsTarget(
    cls: ShipClassId,
    selfPos: { x: number; y: number; z: number },
    targetPos: { x: number; y: number; z: number },
  ) {
    const world = createBattleWorld();
    const target = world.add({
      position: { ...targetPos },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 240, max: 240 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'cruiser' as const },
      target: { entityId: null },
    });
    const targetId = world.id(target)!;
    const dx = targetPos.x - selfPos.x;
    const dz = targetPos.z - selfPos.z;
    const len = Math.hypot(dx, dz) || 1;
    const self = world.add({
      position: { ...selfPos },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: dx / len, y: 0, z: dz / len },
      hp: { current: 240, max: 240 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: cls },
      target: { entityId: targetId },
    });
    return { world, self, target };
  }

  const distXZ = (a: { x: number; z: number }, b: { x: number; z: number }): number =>
    Math.hypot(a.x - b.x, a.z - b.z);

  test('capital advances toward the target when beyond standoff range', () => {
    // Cruiser range 250 → standoff = 250 * 0.6 = 150. Start at 400 (well
    // beyond) → it should close the distance.
    const { world, self, target } = seedSelfVsTarget(
      'cruiser',
      { x: 0, y: 0, z: 0 },
      { x: 400, y: 0, z: 0 },
    );
    const before = distXZ(self.position, target.position);
    for (let t = 0; t < 60; t++) movementSystem(world, 1);
    expect(distXZ(self.position, target.position)).toBeLessThan(before);
  });

  test('capital backs off when shoved well inside standoff range', () => {
    // Start at 40 (inside standoff 150 by more than the band) → it should
    // open the distance back toward the firing line.
    const { world, self, target } = seedSelfVsTarget(
      'cruiser',
      { x: 0, y: 0, z: 0 },
      { x: 40, y: 0, z: 0 },
    );
    const before = distXZ(self.position, target.position);
    for (let t = 0; t < 60; t++) movementSystem(world, 1);
    expect(distXZ(self.position, target.position)).toBeGreaterThan(before);
  });

  test('capital holds near the standoff distance (does not ram to point-blank)', () => {
    // Start exactly at standoff (150). It should hold roughly there, never
    // collapsing onto the target.
    const { world, self, target } = seedSelfVsTarget(
      'cruiser',
      { x: 0, y: 0, z: 0 },
      { x: 150, y: 0, z: 0 },
    );
    for (let t = 0; t < 120; t++) movementSystem(world, 1);
    const d = distXZ(self.position, target.position);
    // Stays in a band around the 150 standoff — well clear of point-blank.
    expect(d).toBeGreaterThan(90);
    expect(d).toBeLessThan(220);
  });

  test('acceleration is capped per tick (inertia) — frigate from rest', () => {
    // A frigate from rest with a target cannot exceed maxAccelFor in one tick.
    const { world, self } = seedSelfVsTarget(
      'frigate',
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 1000 },
    );
    movementSystem(world, 1);
    const speed = Math.hypot(self.velocity.x, self.velocity.y, self.velocity.z);
    // Allow a hair of FP slack above the cap.
    expect(speed).toBeLessThanOrEqual(maxAccelFor('frigate') + 1e-9);
  });

  test('separation pushes friendly ships apart (formation-keeping)', () => {
    // Two charter cruisers parked at their standoff distance (forward≈0) so the
    // only lateral motion is the separation force. They start 20 apart in z —
    // inside the cruiser separation radius — and should spread apart.
    const world = createBattleWorld();
    const enemy = world.add({
      position: { x: 150, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 240, max: 240 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'cruiser' },
      target: { entityId: null },
    });
    const enemyId = world.id(enemy)!;
    const mkAlly = (z: number) =>
      world.add({
        position: { x: 0, y: 0, z },
        velocity: { x: 0, y: 0, z: 0 },
        heading: { x: 1, y: 0, z: 0 }, // toward the +x enemy → forward ≈ 0 at standoff
        hp: { current: 240, max: 240 },
        faction: { id: 'charter' },
        renderable: { meshTemplateId: 'cruiser' },
        target: { entityId: enemyId },
      });
    const a = mkAlly(0);
    const b = mkAlly(20);
    const before = Math.abs(a.position.z - b.position.z);
    for (let t = 0; t < 40; t++) movementSystem(world, 1);
    expect(Math.abs(a.position.z - b.position.z)).toBeGreaterThan(before);
  });

  test('separation ignores enemies (only friendlies are repelled)', () => {
    // Same parked-cruiser geometry, but the close neighbor is an ENEMY. The
    // self cruiser holds at standoff (forward≈0) and must NOT be pushed
    // laterally by the enemy — separation is friendly-only, so it stays on its
    // z≈0 line (otherwise it could never close on the foe it's meant to kill).
    const world = createBattleWorld();
    const target = world.add({
      position: { x: 150, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 240, max: 240 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'cruiser' },
      target: { entityId: null },
    });
    const targetId = world.id(target)!;
    const self = world.add({
      position: { x: 0, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 240, max: 240 },
      faction: { id: 'charter' },
      renderable: { meshTemplateId: 'cruiser' },
      target: { entityId: targetId },
    });
    // Close enemy neighbor inside the separation radius — must be ignored.
    world.add({
      position: { x: 0, y: 0, z: 20 },
      velocity: { x: 0, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 80, max: 80 },
      faction: { id: 'marshalate' },
      renderable: { meshTemplateId: 'frigate' },
      target: { entityId: null },
    });
    for (let t = 0; t < 40; t++) movementSystem(world, 1);
    // No friendly to repel from → stays on the z=0 line (tiny FP drift only).
    expect(Math.abs(self.position.z)).toBeLessThan(1);
  });
});

describe('battle/systems/movement clampTurnRate', () => {
  // Per-class max rotation magnitude is sourced from `maxTurnRateFor`, which
  // bakes in `combatSpeedMultiplier`; deriving expected values through the
  // same accessor keeps the test in sync with whatever multiplier the balance
  // table publishes.

  test('clamps positive rotation magnitude to per-class max', () => {
    expect(clampTurnRate(0.5, 'frigate')).toBeCloseTo(maxTurnRateFor('frigate'), 12);
    expect(clampTurnRate(0.5, 'cruiser')).toBeCloseTo(maxTurnRateFor('cruiser'), 12);
    expect(clampTurnRate(0.5, 'destroyer')).toBeCloseTo(maxTurnRateFor('destroyer'), 12);
  });

  test('clamps negative rotation magnitude while preserving sign', () => {
    expect(clampTurnRate(-0.5, 'frigate')).toBeCloseTo(-maxTurnRateFor('frigate'), 12);
    expect(clampTurnRate(-0.5, 'destroyer')).toBeCloseTo(-maxTurnRateFor('destroyer'), 12);
  });

  test('passes through angles already within range', () => {
    expect(clampTurnRate(0, 'frigate')).toBe(0);
    // Pick an angle strictly inside the effective per-class max so the
    // pass-through branch is exercised regardless of the pacing multiplier.
    const halfFrigate = maxTurnRateFor('frigate') / 2;
    expect(clampTurnRate(halfFrigate, 'frigate')).toBe(halfFrigate);
    const halfDestroyer = -maxTurnRateFor('destroyer') / 2;
    expect(clampTurnRate(halfDestroyer, 'destroyer')).toBe(halfDestroyer);
  });
});
