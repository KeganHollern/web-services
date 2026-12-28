// MovementSystem — role-based steering integration per docs/battle.md and the
// combat-steering tunables in core/balance.ts §1b.
//
// The v1 model snapped `velocity = heading * maxSpeed` every tick a target was
// held and had no separation, so both fleets collapsed onto the battle origin
// and ships flew through each other. This system replaces that snap with a
// role-based steering model: capitals hold a firing line, frigates make strafing
// runs, and nothing clips:
//
//   - **heading / velocity are decoupled.** `heading` (owned by
//     TargetingSystem) still points at the target and drives gun aim,
//     dumb-fire bolt direction (weapon.ts), and render nose orientation —
//     unchanged. `velocity` becomes its own steering vector built here. A
//     capital can hold station facing the enemy (velocity ≈ 0, nose on
//     target); a frigate drifts along its strafing path while its nose tracks.
//
//   - **Skirmishers (frigate)** keep the original full-speed pursuit plus the
//     uniform dogfight right-bank (`dogfightOrbitBias`). Pursuit + uniform bank
//     + per-tick target re-acquisition already produce the swooping strafing
//     loop (close → fire on the pass → overshoot → curve back → re-attack); we
//     add only separation and acceleration limiting.
//
//   - **Capitals (cruiser/destroyer)** range-keep: forward speed ramps with
//     `(dist − standoffRange) / standoffBandDistance` clamped to [−1,+1] times
//     maxSpeed along `heading` — advance beyond range, hold (~0) at the
//     standoff distance, ease back if shoved inside it. Combined with
//     separation they spread into a firing line and trade volleys. Because
//     `standoffRangeFraction < 1` the holding ship sits inside its own weapon
//     range and fires every cooldown, so the fight resolves by attrition.
//
//   - **Separation (all roles)** is a purely-radial repulsion from nearby
//     ships within a per-class influence radius, hard-clamped to a fraction of
//     maxSpeed (`separationMaxBiasFor`). Purely radial + clamped-below-pursuit
//     is what keeps it from producing stable closed orbits, as a *tangential*
//     bank would (core/balance.ts §1b).
//
//   - **Acceleration limiting.** Velocity is steered toward its desired value
//     by at most `maxAccelFor(class)` per tick, giving inertia/weight —
//     ponderous capitals, agile frigates — then clamped to maxSpeed, then
//     `position += velocity * dt`.
//
//   - **No target** → the ship coasts on its last velocity (the brief window
//     between the final enemy dying and BattleResult emission; battle.md,
//     Turning and moving). This branch has to stay bit-identical for the
//     recorded battles.
//
// Scope: this system reads the post-targeting heading and never touches
// projectiles (no `Renderable` → owned by projectileSystem, battle.md).
//
// Determinism notes:
//   - Iteration order is `entityId` ascending. Neighbor and target reads use a
//     **position snapshot taken before the per-ship loop**, so every ship
//     steers off the same pre-tick positions and the output is independent of
//     integration interleaving (each entity still writes only its own
//     components).
//   - Vec3 ops are multiply / add / `Math.sqrt` only. `sqrt` is IEEE-754
//     correctly-rounded (browser-agnostic); `sin`/`cos`/`atan2` are not used.
//   - No `Math.random`, no wall-clock. `dt` is the fixed sim step.

import { Vector3 } from 'three';

import {
  dogfightOrbitBias,
  maxAccelFor,
  maxSpeedFor,
  maxTurnRateFor,
  separationMaxBiasFor,
  separationRadiusFor,
  shipRoleFor,
  standoffBandDistance,
  standoffRangeFraction,
  weaponFor,
} from '@core/balance';
import type { ShipClassId } from '@core/types';

import type { BattleWorld } from '../world';
import { tacticalVelocity, type TacticalOrders } from '../tactics';

// One scratch Vector3 per process. The sim is single-threaded; reusing avoids
// a per-entity allocation in the no-target clamp branch.
const scratch = new Vector3();

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

// Pre-tick snapshot of one ship's id/faction/position/separation-radius. Built
// before the per-ship loop so cross-entity reads (separation neighbors, capital
// target distance) are independent of integration order.
type ShipSnap = {
  id: number;
  factionId: string | undefined;
  x: number;
  y: number;
  z: number;
  sepRadius: number;
};

export function movementSystem(world: BattleWorld, dt: number, orders?: TacticalOrders): void {
  // Ship entities only — `Renderable` is the sole carrier set by
  // `addShipEntity`; projectiles (Position + Velocity, no Renderable) are
  // stepped by projectileSystem and must not be double-integrated here.
  const movers = world.with('position', 'velocity', 'renderable').entities;
  const ordered = movers.slice().sort((a, b) => {
    const idA = world.id(a) ?? 0;
    const idB = world.id(b) ?? 0;
    return idA - idB;
  });

  // Snapshot pre-tick positions + per-class separation radii. Values (not
  // refs) so a neighbor's still-to-be-integrated position this tick never
  // leaks into a later ship's steering — order-independent by construction.
  const snap: ShipSnap[] = ordered.map((e) => ({
    id: world.id(e) ?? 0,
    factionId: e.faction?.id,
    x: e.position.x,
    y: e.position.y,
    z: e.position.z,
    sepRadius: separationRadiusFor(e.renderable.meshTemplateId),
  }));
  const byId = new Map<number, ShipSnap>();
  for (const s of snap) byId.set(s.id, s);

  for (let i = 0; i < ordered.length; i++) {
    const entity = ordered[i]!;
    const selfSnap = snap[i]!;
    const v = entity.velocity;
    const p = entity.position;
    const shipClass: ShipClassId = entity.renderable.meshTemplateId;
    const max = maxSpeedFor(shipClass);

    // A ship with no target / no heading coasts (battle.md, Turning and
    // moving). Skirmisher steering is heading-only and does NOT require
    // resolving the target entity; only capital station-keeping needs the
    // target's position (resolved below).
    const hasHeadingTarget =
      entity.target !== undefined &&
      entity.target.entityId !== null &&
      entity.heading !== undefined;

    if (!hasHeadingTarget) {
      // No-target coast: clamp speed to max and integrate. No separation and
      // no accel limit here, so the post-victory coast window and the
      // headless determinism fixtures stay bit-stable.
      const speedSq = v.x * v.x + v.y * v.y + v.z * v.z;
      if (speedSq > max * max) {
        scratch.set(v.x, v.y, v.z).normalize().multiplyScalar(max);
        v.x = scratch.x;
        v.y = scratch.y;
        v.z = scratch.z;
      }
      p.x += v.x * dt;
      p.y += v.y * dt;
      p.z += v.z * dt;
      continue;
    }

    const h = entity.heading!;

    // --- Forward / station-keeping component (XZ, magnitude ≤ max) ---
    let desX: number;
    let desZ: number;
    const order = orders?.get(selfSnap.id);
    const orderedTarget = order === undefined ? undefined : byId.get(order.targetEntityId);
    if (order !== undefined && orderedTarget !== undefined) {
      const requested = tacticalVelocity(p, orderedTarget, order, max, shipClass);
      desX = requested.x;
      desZ = requested.z;
    } else if (shipRoleFor(shipClass) === 'skirmisher') {
      // Full-speed pursuit + uniform dogfight right-bank. `right = heading × up
      // = (-h.z, 0, h.x)`; blended direction renormalised to max speed so the
      // strafing run flies at full throttle. The bank makes an evenly-matched
      // pair pursue along arcs (the swooping dogfight read) rather than ram
      // head-on. A constant bank can settle a lone pair into a stable mutual
      // orbit, but that doesn't hang the battle: WeaponSystem uses
      // lead-targeting, so bolts hit the orbiting target and the fight still
      // resolves by attrition.
      const rightX = -h.z;
      const rightZ = h.x;
      const dirX = h.x + dogfightOrbitBias * rightX;
      const dirZ = h.z + dogfightOrbitBias * rightZ;
      const dirLenSq = dirX * dirX + dirZ * dirZ;
      if (dirLenSq > 0) {
        const inv = 1 / Math.sqrt(dirLenSq);
        desX = dirX * inv * max;
        desZ = dirZ * inv * max;
      } else {
        desX = h.x * max;
        desZ = h.z * max;
      }
    } else {
      // Capital station-keeping along `heading`. forwardSpeed ramps from +max
      // (beyond range) through 0 (at the standoff distance) to −max (shoved
      // inside it). standoffRange < weaponRange so the holding capital fires.
      // Resolve the target's pre-tick position; targeting runs first each tick
      // and points `entityId` at a live in-world ship, so this normally
      // succeeds. Defensive miss (target removed mid-tick) → hold in place
      // (forward 0) and let separation/accel ease the ship to a stop.
      const targetSnap = byId.get(entity.target!.entityId as number);
      if (targetSnap === undefined) {
        desX = 0;
        desZ = 0;
      } else {
        const dxT = targetSnap.x - p.x;
        const dzT = targetSnap.z - p.z;
        const dist = Math.sqrt(dxT * dxT + dzT * dzT);
        const standoff = weaponFor(shipClass).range * standoffRangeFraction;
        const forward = clamp((dist - standoff) / standoffBandDistance, -1, 1) * max;
        desX = h.x * forward;
        desZ = h.z * forward;
      }
    }

    // --- Separation (all roles): purely-radial repulsion from FRIENDLY
    // neighbors only. Formation-keeping, not collision avoidance: the dominant
    // clipping source is allies converging on the same target, while pushing
    // off *enemies* would keep a strafing pair apart and starve dumb-fire of
    // hits → a non-resolving orbit (the documented swarm-stalemate). Enemies
    // are meant to be closed on and finished; the brief enemy-pass overlap
    // reads as a dogfight pass. A ship with no faction (bare test entity) has
    // no friendlies and so no separation.
    let sepX = 0;
    let sepZ = 0;
    for (const other of snap) {
      if (other.id === selfSnap.id) continue;
      if (selfSnap.factionId === undefined || other.factionId !== selfSnap.factionId) {
        continue;
      }
      const dx = selfSnap.x - other.x;
      const dz = selfSnap.z - other.z;
      const d2 = dx * dx + dz * dz;
      // Influence keyed off the LARGER footprint so a frigate keeps clear of a
      // destroyer's bulk, not just another frigate's.
      const r = selfSnap.sepRadius > other.sepRadius ? selfSnap.sepRadius : other.sepRadius;
      if (d2 === 0) {
        // Exactly coincident — deterministic nudge along +x by id order so the
        // pair always separates (and never divides by zero).
        sepX += selfSnap.id < other.id ? 1 : -1;
        continue;
      }
      if (d2 < r * r) {
        const d = Math.sqrt(d2);
        const falloff = (r - d) / r; // 1 at contact → 0 at the influence edge
        const inv = 1 / d;
        sepX += dx * inv * falloff;
        sepZ += dz * inv * falloff;
      }
    }
    // Clamp the separation contribution so it can never overpower pursuit
    // (anti-orbit guarantee). Cap is a fraction of max speed.
    const sepCap = separationMaxBiasFor(shipClass) * max;
    const sepLenSq = sepX * sepX + sepZ * sepZ;
    if (sepLenSq > sepCap * sepCap && sepLenSq > 0) {
      const k = sepCap / Math.sqrt(sepLenSq);
      sepX *= k;
      sepZ *= k;
    }

    // --- Desired velocity = forward/station component + separation nudge ---
    // Planar combat: desired y is 0 (heading.y is 0; any residual v.y eases to
    // 0 through the accel step below).
    const desVx = desX + sepX;
    const desVy = 0;
    const desVz = desZ + sepZ;

    // --- Acceleration-limited steer toward desired velocity ---
    const accel = maxAccelFor(shipClass);
    let ddx = desVx - v.x;
    let ddy = desVy - v.y;
    let ddz = desVz - v.z;
    const ddLenSq = ddx * ddx + ddy * ddy + ddz * ddz;
    if (ddLenSq > accel * accel && ddLenSq > 0) {
      const k = accel / Math.sqrt(ddLenSq);
      ddx *= k;
      ddy *= k;
      ddz *= k;
    }
    v.x += ddx;
    v.y += ddy;
    v.z += ddz;

    // Clamp to per-class max speed (the accel step can land just over it).
    const speedSq = v.x * v.x + v.y * v.y + v.z * v.z;
    if (speedSq > max * max && speedSq > 0) {
      const k = max / Math.sqrt(speedSq);
      v.x *= k;
      v.y *= k;
      v.z *= k;
    }

    p.x += v.x * dt;
    p.y += v.y * dt;
    p.z += v.z * dt;
  }
}

// Clamp a per-tick rotation magnitude to the ship class's `maxTurnRate`.
// Sign-preserving: a desired rotation of `+0.5 rad/tick` for a frigate
// (max `0.10`) returns `+0.10`; `-0.5` returns `-0.10`. TargetingSystem's
// heading rotation is the v1 caller; centralising the clamp here keeps the
// single source of per-class turn-rate truth at one site.
export function clampTurnRate(angle: number, shipClass: ShipClassId): number {
  const max = maxTurnRateFor(shipClass);
  if (angle > max) return max;
  if (angle < -max) return -max;
  return angle;
}
