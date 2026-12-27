// TargetingSystem — nearest-live-enemy acquisition + yaw rotation toward
// the chosen target, per docs/battle.md (the heading-rotation step).
//
// What it does:
//   - For every ship-shaped entity (Position + Heading + Target + Faction +
//     Hp + Renderable), select the NEAREST live enemy by squared distance,
//     tiebreak by miniplex `entityId` ascending.
//   - Set `target.entityId = chosen` (or `null` if no live enemy exists).
//     Re-acquisition runs every tick, without stickiness — a target whose
//     ship died on a previous tick is replaced this tick because the dead
//     candidate is filtered out of the scan.
//   - Rotate `Heading` toward the target's position around the world up axis
//     (+Y), capped at `maxTurnRate`. The rotation is done with vec3 ops only
//     — no `Math.atan2`, no runtime `Math.sin`/ `Math.cos`.
//
// Out of scope: weapon-fire / projectile motion, spawn pattern, rendering.
// This system updates the heading direction only — it does NOT touch
// position or velocity. MovementSystem reads the post-rotation heading
// immediately after this system runs, performs the battle.md velocity-snap
// (`velocity = heading * maxForwardSpeed` when target.entityId !== null),
// and integrates `position += velocity * dt` — see
// `src/battle/systems/movement.ts` and the per-tick order in
// `src/battle/scene.ts` (targeting → movement → weapon → projectile per
// battle.md).
//
// Determinism notes:
//   1. Iteration order is `entityId` ascending. Both the outer loop (which
//      ship is choosing a target) and the inner candidate scan walk the
//      same pre-sorted snapshot, so the "first candidate at the minimum
//      distance" tiebreak resolves to the lowest entityId by construction.
//   2. No transcendentals on the hot path. The yaw rotation uses
//      `cos(maxTurnRate)` and `sin(maxTurnRate)` precomputed once per
//      ship class at module load — see `TURN_TRIG` below. Runtime ops are
//      just multiply / add / `Math.sqrt` (IEEE-754-specified).
//   3. Squared distance everywhere — `dx² + dy² + dz²` is compared against
//      `bestDistSq`; no `Math.sqrt` is needed for the acquisition step.
//   4. No `Math.random`, no wall-clock reads. The `dt` argument is accepted
//      for system-signature symmetry with `movementSystem(world, dt)` but
//      heading rotation is per-tick, not per-second — `dt` is intentionally
//      unused, hence the `void` reference inside the body.

import { capitalTargetingBias, maxTurnRateFor, shipRoleFor } from '@core/balance';
import type { ShipClassId } from '@core/types';

import type { Vec3 } from '../types';
import type { TacticalOrders } from '../tactics';
import type { BattleWorld } from '../world';

// Per-class precomputed cos / sin of `maxTurnRate`. The only rotation step
// the system ever applies is exactly `maxTurnRate` per class, so three
// entries are enough. Rotations by a variable angle (e.g. weapon turret aim)
// would need a full lookup table.
//
// `Math.cos` / `Math.sin` are called exactly once per ship class at module
// load, NOT in the per-tick path — the determinism contract bans
// transcendentals from the sim hot path, which this respects. The
// per-class TURN_TRIG values are verified bit-identical on Chromium 147 /
// Firefox 148 by `tests/determinism/`.
const TURN_TRIG: Readonly<Record<ShipClassId, { cos: number; sin: number }>> = {
  frigate: trigFor('frigate'),
  cruiser: trigFor('cruiser'),
  destroyer: trigFor('destroyer'),
};

function trigFor(shipClass: ShipClassId): { cos: number; sin: number } {
  const r = maxTurnRateFor(shipClass);
  return { cos: Math.cos(r), sin: Math.sin(r) };
}

export function targetingSystem(world: BattleWorld, dt: number, orders?: TacticalOrders): void {
  // Heading rotation is per-tick (not per-second), so `dt` does not enter
  // any computation here. The argument is kept for signature symmetry with
  // `movementSystem(world, dt)` so a caller can iterate a homogeneous
  // `(world, dt) => void` system list. `void` reference quiets the
  // no-unused-vars rule without leaving an underscore-prefixed param.
  void dt;

  // Snapshot + sort by miniplex `entityId` ascending. Miniplex's archetype
  // iteration order is not contractually stable across versions, so every
  // sim system in battle/ explicitly sorts before consuming (battle.md). The
  // same sorted array drives both the outer per-ship loop AND the inner
  // candidate scan, which is what makes the "tiebreak by entityId ascending"
  // rule collapse into the trivial `<` distance comparison: the first
  // equal-distance candidate visited is the lowest-id one, and `<` keeps it.
  const ships = world
    .with('position', 'heading', 'target', 'faction', 'hp', 'renderable')
    .entities.slice()
    .sort((a, b) => {
      const idA = world.id(a) ?? 0;
      const idB = world.id(b) ?? 0;
      return idA - idB;
    });

  for (const ship of ships) {
    if (ship.hp.current <= 0) continue;

    // Skirmisher focus-fire (core/balance.ts §1b): a skirmisher (frigate)
    // biases enemy *capitals* to "feel" closer so it gangs the flagship unless
    // a non-capital is much nearer — the "concentrate fire" beat. Capitals
    // keep pure nearest-enemy (bias never applied). The comparison key stays
    // a squared distance scaled by a `< 1` factor, so the tiebreak-by-entityId
    // rule still collapses into the `<` compare over the sorted snapshot.
    const attackerIsSkirmisher = shipRoleFor(ship.renderable.meshTemplateId) === 'skirmisher';

    let bestId: number | null = null;
    let bestScore = Infinity;
    let bestEntity: (typeof ships)[number] | null = null;

    for (const candidate of ships) {
      if (candidate === ship) continue;
      if (candidate.hp.current <= 0) continue;
      if (candidate.faction.id === ship.faction.id) continue;

      const dx = candidate.position.x - ship.position.x;
      const dy = candidate.position.y - ship.position.y;
      const dz = candidate.position.z - ship.position.z;
      const d2 = dx * dx + dy * dy + dz * dz;

      const score =
        attackerIsSkirmisher && shipRoleFor(candidate.renderable.meshTemplateId) === 'capital'
          ? d2 * capitalTargetingBias
          : d2;

      if (score < bestScore) {
        bestScore = score;
        bestId = world.id(candidate) ?? null;
        bestEntity = candidate;
      }
    }

    if (orders !== undefined) {
      const order = orders.get(world.id(ship)!);
      bestEntity =
        order === undefined
          ? null
          : (ships.find((candidate) => world.id(candidate) === order.targetEntityId) ?? null);
      bestId = bestEntity === null ? null : world.id(bestEntity)!;
    }
    ship.target.entityId = bestId;

    if (bestEntity === null) continue;

    rotateHeadingYaw(
      ship.heading,
      ship.position,
      bestEntity.position,
      ship.renderable.meshTemplateId,
    );
  }
}

// Rotate `heading` (mutated in place) toward `(targetPos - selfPos)` around
// the world up axis (+Y), capped at the per-class `maxTurnRate`. Yaw-only
// per battle.md — the up axis is fixed at (0, 1, 0). `heading.y` is
// preserved (initial spawn jitter / pitch is left untouched); the XZ
// projection of `heading` is rotated and rescaled so the overall vector
// magnitude is preserved across the rotation step.
//
// All ops are vec3 (multiply / add / `Math.sqrt`). The signed rotation
// amount is determined from cos / sin of the angle between the current and
// desired headings — both derived directly from XZ dot and cross products,
// no `Math.atan2` / `Math.acos` needed.
function rotateHeadingYaw(
  heading: Vec3,
  selfPos: Vec3,
  targetPos: Vec3,
  shipClass: ShipClassId,
): void {
  const dxRaw = targetPos.x - selfPos.x;
  const dzRaw = targetPos.z - selfPos.z;
  const dLenSq = dxRaw * dxRaw + dzRaw * dzRaw;
  // Target is directly above / below the ship — no yaw direction is
  // defined. Leave heading unchanged; subsequent ticks resolve once relative
  // motion produces a non-zero XZ separation.
  if (dLenSq === 0) return;

  const invD = 1 / Math.sqrt(dLenSq);
  const dxn = dxRaw * invD;
  const dzn = dzRaw * invD;

  const hx = heading.x;
  const hz = heading.z;
  const hLenSq = hx * hx + hz * hz;
  // Heading is purely vertical (degenerate). Snap XZ to desired direction;
  // unit-vec invariant is restored on the same tick.
  if (hLenSq === 0) {
    heading.x = dxn;
    heading.z = dzn;
    return;
  }
  const hMag = Math.sqrt(hLenSq);
  const invH = 1 / hMag;
  const hxn = hx * invH;
  const hzn = hz * invH;

  // Signed cos / sin of the angle from current XZ heading to desired XZ
  // heading. Derivation: representing (x, z) as the complex number x + i·z,
  // the rotor that takes h to d is d / h = d · h*  (h is unit), giving:
  //   cos(θ) = h·d         = hxn*dxn + hzn*dzn
  //   sin(θ) = h × d       = hxn*dzn - hzn*dxn   (signed; CCW around +Y > 0)
  // No transcendentals — this is just two scalar dot/cross terms.
  const cosTheta = hxn * dxn + hzn * dzn;
  const sinTheta = hxn * dzn - hzn * dxn;

  const trig = TURN_TRIG[shipClass];

  // Snap-or-step. Cos is monotonically decreasing in [0, π], so
  // `cosTheta >= cos(maxTurnRate)` is exactly `|θ| <= maxTurnRate`. Inside
  // that band, we land on the desired heading this tick; outside it, we
  // rotate by exactly maxTurnRate in the sign-of-sinTheta direction.
  if (cosTheta >= trig.cos) {
    heading.x = dxn * hMag;
    heading.z = dzn * hMag;
    return;
  }

  // Pick rotation sign from sinTheta. The exact sinTheta == 0 case (target
  // is 180° behind the ship) deterministically picks the +sinMax branch,
  // which is fine — both branches advance the heading by maxTurnRate per
  // tick and converge to the target over subsequent ticks.
  const sinSigned = sinTheta >= 0 ? trig.sin : -trig.sin;

  // 2D rotation in XZ plane consistent with the (x + i·z) convention used
  // for cos/sin extraction above:
  //   x' = x·cos - z·sin
  //   z' = x·sin + z·cos
  const newHxn = hxn * trig.cos - hzn * sinSigned;
  const newHzn = hxn * sinSigned + hzn * trig.cos;
  heading.x = newHxn * hMag;
  heading.z = newHzn * hMag;
}
