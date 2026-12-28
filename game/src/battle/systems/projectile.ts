// ProjectileSystem — projectile motion + sphere-vs-sphere hit detection,
// projectile despawn and the damage sub-step (docs/battle.md, Shots and
// damage).
//
// What this system owns:
//   1. Move every projectile entity (Position + Velocity + Projectile) by
//      `position += velocity * dt`. Note the multiply by `dt`: the canonical
//      sim step is `1`, but the system honours an arbitrary `dt` for symmetry
//      with `movementSystem` and so the existing battle-scene scenarios that
//      drive ticks at `dt = 1` keep working without special-casing
//      projectiles.
//   2. Despawn projectiles whose lifetime has elapsed
//      (`currentTick >= projectile.expiresAtTick`) — battle.md.
//   3. Sphere-vs-sphere hit test against all live enemy ships
//      (`faction !== projectile.ownerFaction`, `hp.current > 0`) using each
//      ship's `hullRadius` (per-class table in `core/balance.ts`,
//      battle.md). The test is `sqDist(projectile.position, ship.position) <=
//      ship.hullRadius²` — squared comparison, no `Math.sqrt`. The first hit
//      in `entityId`-ascending iteration order wins.
//   4. On hit: apply pre-stamped projectile damage to the target via
//      `applyDamage` (./damage.ts) — reduces `Hp.current` (clamped at 0),
//      removes the ship + emits `ship.destroyed` audio event if it died —
//      then despawn the projectile (single-pierce, battle.md).
//
// What this system does NOT do:
//   - Compute the bankruptcy multiplier — that lives in WeaponSystem at
//     fire time and is already folded into `Projectile.damage`. This system
//     applies the pre-stamped value verbatim.
//   - Emit a `BattleResult` when one side is wiped.
//
// Audio emissions owned here:
//   - `projectile.hit { position }` — emitted after a sphere-vs-sphere
//     intersection resolves and BEFORE `applyDamage`/`world.remove`, so the
//     impact position snapshot reads the projectile entity's still-live
//     coordinates. `applyDamage` itself emits `ship.destroyed` if the hit
//     killed the target (./damage.ts).
//   - `projectile.nearMiss { position }` — emitted at most once per
//     projectile lifetime when the projectile passes through a padding
//     band around its recorded target's hull sphere without intersecting
//     any enemy (`hullRadius² < distSq ≤ (hullRadius + nearMissRadius)²`,
//     `core/balance.ts`). The single-emit guard is the optional
//     `projectile.nearMissEmitted` flag on the entity (battle/types.ts) —
//     a projectile that lingers in the band across ticks does not spam
//     the bus. Recorded target may have died or despawned mid-flight; if
//     so, the near-miss is silently skipped (no fallback to a different
//     ship — the audio cue is "the shot fired AT me whooshed past").
//
// When a hit is found, `applyDamage(world, target, projectile.damage)`
// reduces the target's `Hp.current` (clamped to 0), removes the ship entity
// if it died, and emits `ship.destroyed` per battle.md.
//
// Determinism notes:
//   1. Sorted iteration. Both the outer projectile loop and the inner
//      ship-candidate scan walk `world.id`-ascending snapshots — hits
//      resolve to the same target on every peer, including the tied case
//      where two ships occupy the same hull-sphere overlap.
//   2. No transcendentals. Movement is `pos += vel * dt`; hit test is
//      `dx² + dy² + dz² <= r²` — only multiply / add. `Vector3` is not
//      involved on the hot path here.
//   3. No `Math.random`, no wall-clock. `currentTick` is supplied by
//      `BattleScene.onTick` (the lockstep-committed tick).
//
// Performance: O(P × S) per tick, where P is projectiles in flight and S is
// live ships. That is fine at v1 entity counts (~50–200 ships, a few hundred
// projectiles).

import { audioBus } from '@audio/bus';
import { nearMissRadius } from '@core/balance';

import { applyDamage } from './damage';
import type { BattleWorld } from '../world';

export type ProjectileSystemContext = {
  readonly currentTick: number;
};

export function projectileSystem(
  world: BattleWorld,
  dt: number,
  ctx: ProjectileSystemContext,
): void {
  // Snapshot + sort projectiles by `world.id` ascending. We snapshot before
  // iterating because despawning entities mid-iteration mutates the
  // archetype bucket — miniplex's bucket is push-only but `world.remove`
  // can rearrange it, so a stable pre-sorted array is the safer hot path.
  const projectiles = world
    .with('position', 'velocity', 'projectile')
    .entities.slice()
    .sort((a, b) => {
      const idA = world.id(a) ?? 0;
      const idB = world.id(b) ?? 0;
      return idA - idB;
    });

  // Live-ship candidate set, sorted by id ascending so the "first hit in id
  // order" tiebreak (battle.md) is deterministic. Filtering by `hp.current
  // > 0` here saves the per-projectile inner loop the same check on every
  // iteration. `renderable` is queried so `applyDamage` can read
  // `meshTemplateId` for the `ship.destroyed` audio event payload without a
  // second narrowing — `addShipEntity` (battle/spawn.ts) always sets
  // renderable, so this does not exclude any ship that the previous
  // narrower query would have matched.
  const ships = world
    .with('position', 'faction', 'hp', 'hullRadius', 'renderable')
    .entities.slice()
    .sort((a, b) => {
      const idA = world.id(a) ?? 0;
      const idB = world.id(b) ?? 0;
      return idA - idB;
    });

  for (const projectile of projectiles) {
    // Step 1 — move. `dt = 1` for one-step-per-tick (battle.md); other
    // values flow through unchanged.
    projectile.position.x += projectile.velocity.x * dt;
    projectile.position.y += projectile.velocity.y * dt;
    projectile.position.z += projectile.velocity.z * dt;

    // Step 2 — expire. Despawn if lifetime has elapsed.
    if (ctx.currentTick >= projectile.projectile.expiresAtTick) {
      world.remove(projectile);
      continue;
    }

    // Step 3 — sphere-vs-sphere hit test against live enemy ships. First
    // hit in id-ascending order wins (battle.md).
    const ownerFaction = projectile.projectile.ownerFaction;
    let hit: (typeof ships)[number] | null = null;
    for (const ship of ships) {
      if (ship.faction.id === ownerFaction) continue;
      if (ship.hp.current <= 0) continue;
      const dx = projectile.position.x - ship.position.x;
      const dy = projectile.position.y - ship.position.y;
      const dz = projectile.position.z - ship.position.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      const r = ship.hullRadius;
      if (distSq <= r * r) {
        hit = ship;
        break;
      }
    }

    if (hit !== null) {
      // Step 4 — apply damage, then despawn the projectile (single pierce:
      // a projectile dies on first contact regardless of whether the hit
      // killed the target). `applyDamage` is the sub-step (damage.ts) — it
      // clamps `hp.current` at 0, removes the ship + emits
      // `ship.destroyed` if the hit killed it, and is a no-side-effect HP
      // decrement otherwise.
      //
      // Emit `projectile.hit` BEFORE `world.remove` so the position
      // snapshot reads the projectile's still-live coordinates. The bus is
      // one-way (audio.md), so emit order vs. the damage call doesn't
      // affect sim state — putting the emit first just means we don't have
      // to stash the position into a temp on a hot path that already isn't
      // allocating.
      audioBus.emit('projectile.hit', {
        position: {
          x: projectile.position.x,
          y: projectile.position.y,
          z: projectile.position.z,
        },
      });
      applyDamage(world, hit, projectile.projectile.damage);

      // Splash (battle.md, Shots and damage) — a capital weapon's shot also
      // lands on every *other* live enemy whose hull centre is within the
      // stamped `splashRadius` of the impact point (the projectile's
      // position at the moment of contact). Each splash victim takes the
      // same stamped `damage`, mitigated by its own armor inside
      // `applyDamage`. This is the anti-swarm counter: a destroyer's 60-unit
      // blast clears a clustered frigate ball one volley at a time.
      // `splashRadius === 0` (all frigate shots) skips this entirely, so
      // single-target combat — and the frigate-only determinism fixture — is
      // byte-unchanged.
      //
      // Determinism: `ships` is already id-ascending, so deaths emit
      // `ship.destroyed` in id order across peers. The primary `hit` is
      // excluded (it took its damage above); same-faction and already-dead
      // ships are skipped, matching the primary hit test. Squared-distance
      // compare — no `Math.sqrt`.
      const splashRadius = projectile.projectile.splashRadius;
      if (splashRadius > 0) {
        const splashSq = splashRadius * splashRadius;
        const ix = projectile.position.x;
        const iy = projectile.position.y;
        const iz = projectile.position.z;
        for (const ship of ships) {
          if (ship === hit) continue;
          if (ship.faction.id === ownerFaction) continue;
          if (ship.hp.current <= 0) continue;
          const sdx = ix - ship.position.x;
          const sdy = iy - ship.position.y;
          const sdz = iz - ship.position.z;
          const sDistSq = sdx * sdx + sdy * sdy + sdz * sdz;
          if (sDistSq <= splashSq) {
            applyDamage(world, ship, projectile.projectile.damage);
          }
        }
      }

      world.remove(projectile);
      continue;
    }

    // Near-miss detection. Reached only when no enemy hull-sphere overlap
    // was found above, so the projectile is *not* intersecting any ship.
    // The cue fires at most once per projectile (single-emit guard on the
    // optional `nearMissEmitted` flag) at the first tick after the
    // projectile has both crossed inside the padding band around its
    // recorded target AND begun moving *away* from it. The moving-away
    // gate is what prevents a "whoosh-then-bang" double cue on a hit: a
    // projectile heading straight into a target's hull crosses the
    // near-miss band on its way *in*, and we don't want to play the whoosh
    // before the impact lands. Once the projectile has passed the
    // closest-approach point (dot(velocity, target - pos) < 0) we know it
    // will not hit *this* target on a subsequent tick — the recorded
    // target — so it qualifies as a fly-by. Recorded target may have died
    // or been removed mid-flight; in either case the near-miss is silently
    // skipped.
    if (projectile.projectile.nearMissEmitted === true) continue;
    const recordedTargetId = projectile.projectile.targetEntityId;
    if (recordedTargetId < 0) continue;
    let recordedTarget: (typeof ships)[number] | null = null;
    for (const ship of ships) {
      if (world.id(ship) === recordedTargetId) {
        recordedTarget = ship;
        break;
      }
    }
    if (recordedTarget === null) continue;
    if (recordedTarget.hp.current <= 0) continue;
    // Vector from projectile to target. dot(velocity, projectileToTarget) > 0
    // means the projectile is closing on the target; ≤ 0 means it has
    // passed the closest-approach point and is opening up. Strict `< 0`
    // (not `<= 0`) so the exact closest-approach tick — which can only
    // happen at integer ticks for unlucky geometry — is *not* counted as
    // moving-away yet; the next tick will register strictly negative and
    // emit then. Avoids ambiguous cuing on a knife-edge tangent shot.
    const ndx = recordedTarget.position.x - projectile.position.x;
    const ndy = recordedTarget.position.y - projectile.position.y;
    const ndz = recordedTarget.position.z - projectile.position.z;
    const ndistSq = ndx * ndx + ndy * ndy + ndz * ndz;
    const closingDot =
      projectile.velocity.x * ndx + projectile.velocity.y * ndy + projectile.velocity.z * ndz;
    if (closingDot >= 0) continue; // still closing — defer the emit
    const outerR = recordedTarget.hullRadius + nearMissRadius;
    // The inner edge of the band (`> hullRadius²`) is implicit: we are in
    // the no-hit branch, so the projectile failed `distSq <= hullRadius²`
    // against this same target above. The squared-compare against the
    // outer radius is the only check that needs to fire here.
    if (ndistSq <= outerR * outerR) {
      audioBus.emit('projectile.nearMiss', {
        position: {
          x: projectile.position.x,
          y: projectile.position.y,
          z: projectile.position.z,
        },
      });
      projectile.projectile.nearMissEmitted = true;
    }
  }
}
