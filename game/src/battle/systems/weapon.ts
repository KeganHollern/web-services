// WeaponSystem — fire-when-ready logic (docs/battle.md, Firing).
//
// What this system owns:
//   - For every ship-shaped entity (Position + Heading + Target + Faction +
//     Hp + Weapon + Cooldown), per tick:
//       1. Decrement `cooldown.ticksRemaining`, floored at 0.
//       2. Eligibility — `cooldown.ticksRemaining === 0`, has a live target
//          (`target.hp.current > 0`), and is in range
//          (`sqDist(position, targetPos) <= weapon.range²`) — battle.md. The
//          squared-distance compare keeps `Math.sqrt` out of the range check.
//       3. Compute damage — `Math.floor(weapon.damage * m)` where `m` is
//          `bankruptcyDamageMultiplier` for a bankrupt faction, else `1`.
//          The `1` branch skips the multiplication so integer damage stays
//          IEEE-754-clean for solvent factions.
//       4. Compute next cooldown — `Math.floor(weapon.baseCooldownTicks *
//          c)` with the bankruptcy cooldown multiplier. Same single rounding
//          rule (`Math.floor`) as in the economy.
//       5. Spawn a `ProjectileEntity` aimed via **lead-targeting** — the
//          projectile flies toward the point where the target will be, given
//          the target's current velocity and the projectile speed (quadratic
//          intercept solve, `Math.sqrt` only). A bolt fired straight along
//          `heading` perpetually misses a target moving tangentially (e.g. an
//          orbiting frigate), and since the battle end-condition has no
//          timeout (scene.ts) that would hang the fight. Leading the target
//          lets bolts connect against maneuvering ships so battles resolve by
//          attrition, and it reads as gunners tracking their mark. Falls back
//          to aim-at-current-position, then `heading`, when no positive
//          intercept time exists (target outruns the bolt / degenerate
//          geometry). The `Projectile.damage` field is **stamped at fire
//          time** with the bankruptcy multiplier already folded in: an
//          in-flight shot is not retroactively un-debuffed if the firing
//          faction recovers. `expiresAtTick = currentTick +
//          projectileLifetimeTicks`.
//
// The `weapon.fired` audio event goes onto the audioBus right after the
// projectile spawn (battle.md + audio.md): `{ shipClass, position }` —
// `shipClass` is read from the firer's `renderable.meshTemplateId` (the
// canonical battle-side carrier of ShipClassId per battle/types.ts),
// `position` is a snapshot of the firer's pre-spawn position. The bus has no
// return channel into the sim, so the emit is excluded from the determinism
// hash.
//
// Out of scope here:
//   - Damage application + ship death (`projectileSystem`).
//   - Bankruptcy state read against the galaxy (an injectable
//     `WeaponSystemContext.factionStatus`, so tests can pin the multiplier
//     path independently of the galaxy reducer).
//
// Determinism notes:
//   1. Sorted iteration. Entities are walked in `world.id` ascending order
//      (the same pattern as `targetingSystem` and `movementSystem`).
//   2. No transcendentals. Range check is squared-distance against `range²`;
//      no `Math.atan2`. The lead-targeting solve uses `Math.sqrt` only
//      (IEEE-754 correctly-rounded, browser-agnostic — the same precedent
//      movement/targeting rely on); damage/cooldown float math is the
//      bankruptcy multiplier × integer base, immediately floored.
//   3. Single rounding rule (`Math.floor`) — battle.md, economy.md.
//   4. No `Math.random`, no wall-clock — `currentTick` is supplied by the
//      caller (`BattleScene.onTick`) and is the lockstep-committed tick.

import { audioBus } from '@audio/bus';
import { bankruptcyCooldownMultiplier, bankruptcyDamageMultiplier } from '@core/balance';
import type { BankruptcyStatus, FactionId } from '@core/types';

import type { BattleWorld } from '../world';

// Resolves the bankruptcy state of the supplied faction at the current
// battle tick. Without a lookup from the host every faction is solvent.
// Tests inject a stub.
//
// The status is read once per fire: both damage and cooldown are computed
// from the same `bankruptcy.status` snapshot so an edge-case where status
// flips mid-tick (it can't in v1's reducer pipeline) couldn't desync the
// two.
export type FactionStatusLookup = (factionId: FactionId) => BankruptcyStatus;

// Context the system needs from outside the battle world. `currentTick` is
// the lockstep-committed tick from `BattleScene.onTick`; `factionStatus`
// resolves bankruptcy state per battle.md. Both are read at fire time.
export type WeaponSystemContext = {
  readonly currentTick: number;
  readonly factionStatus: FactionStatusLookup;
};

// Default resolver: every faction is solvent. The game passes no lookup of
// its own, so the multiplier branch is unreachable there (battle.md, Known
// gaps) but tested via the injectable `factionStatus` arg.
export const allSolventFactionStatus: FactionStatusLookup = () => 'solvent';

// Lead-targeting: unit direction to fire a projectile of speed `s` from
// `(ox,oy,oz)` so it intercepts a target at `(tx,ty,tz)` moving at constant
// `(vx,vy,vz)`. Solves `|R + V·t| = s·t` for the smallest positive `t`
// (R = target − origin), a quadratic `a·t² + b·t + c = 0` with
//   a = |V|² − s²,  b = 2(R·V),  c = |R|².
// Returns the normalised aim direction `(R + V·t)/|R + V·t|`, or `null` when no
// positive-time solution exists (target outruns the bolt, or degenerate
// geometry) — the caller falls back to aim-at-current-position then `heading`.
//
// Determinism (battle.md): `+ − × ÷` and `Math.sqrt` only — no transcendentals,
// no wall-clock, no RNG. The epsilon branch thresholds compare IEEE-754 values
// that are bit-identical across engines, so the chosen branch is
// browser-agnostic.
const INTERCEPT_EPS = 1e-9;

function leadAimDirection(
  ox: number,
  oy: number,
  oz: number,
  tx: number,
  ty: number,
  tz: number,
  vx: number,
  vy: number,
  vz: number,
  s: number,
): { x: number; y: number; z: number } | null {
  const rx = tx - ox;
  const ry = ty - oy;
  const rz = tz - oz;
  const a = vx * vx + vy * vy + vz * vz - s * s;
  const b = 2 * (rx * vx + ry * vy + rz * vz);
  const c = rx * rx + ry * ry + rz * rz;

  let t = -1;
  if (Math.abs(a) < INTERCEPT_EPS) {
    // Degenerate to linear `b·t + c = 0` (target speed ≈ projectile speed).
    if (Math.abs(b) > INTERCEPT_EPS) t = -c / b;
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      const inv2a = 1 / (2 * a);
      const t1 = (-b - sq) * inv2a;
      const t2 = (-b + sq) * inv2a;
      // Smallest strictly-positive root (earliest interception).
      if (t1 > 0 && t2 > 0) t = t1 < t2 ? t1 : t2;
      else if (t1 > 0) t = t1;
      else if (t2 > 0) t = t2;
    }
  }
  if (!(t > 0)) return null;

  const aimX = rx + vx * t;
  const aimY = ry + vy * t;
  const aimZ = rz + vz * t;
  const lenSq = aimX * aimX + aimY * aimY + aimZ * aimZ;
  if (lenSq <= INTERCEPT_EPS) return null;
  const inv = 1 / Math.sqrt(lenSq);
  return { x: aimX * inv, y: aimY * inv, z: aimZ * inv };
}

export function weaponSystem(world: BattleWorld, dt: number, ctx: WeaponSystemContext): void {
  // `dt` is the fixed sim step (battle.md makes Velocity units-per-tick; dt
  // is `1` for one-step-per-tick). Cooldown decrement and projectile
  // expiration timestamps are integer ticks — `dt` does not enter the
  // arithmetic here. The argument is kept for `(world, dt, ctx)` symmetry
  // with the other sim systems' `(world, dt)` signature; `void` quiets the
  // unused-param lint without leaving an underscore prefix in the public
  // signature.
  void dt;

  const ships = world
    .with(
      'position',
      'heading',
      'target',
      'faction',
      'hp',
      'weapon',
      'cooldown',
      // `renderable` is always set by `addShipEntity` (battle/spawn.ts) —
      // ship-shaped entities have it unconditionally. Including it in the
      // archetype query narrows the type so the `weapon.fired` audio
      // emit can read `meshTemplateId` without an assertion.
      'renderable',
    )
    .entities.slice()
    .sort((a, b) => {
      const idA = world.id(a) ?? 0;
      const idB = world.id(b) ?? 0;
      return idA - idB;
    });

  for (const ship of ships) {
    // Skip dead ships outright — their cooldown does not decrement, they do
    // not fire. Removing dead ships from the world is the
    // ProjectileSystem's job; guarding here keeps WeaponSystem resilient to
    // the same-tick sequence "fire pass → projectile pass kills a ship →
    // next tick the corpse is still in the world for one more pass" without
    // producing volleys from corpses.
    if (ship.hp.current <= 0) continue;

    // Step 1 — decrement cooldown.
    if (ship.cooldown.ticksRemaining > 0) {
      ship.cooldown.ticksRemaining -= 1;
    }

    // Step 2 — eligibility: cooldown ready + target acquired + target alive
    // + in range. The squared-distance compare avoids `Math.sqrt`.
    if (ship.cooldown.ticksRemaining !== 0) continue;
    const targetEntityId = ship.target.entityId;
    if (targetEntityId === null) continue;

    // Resolve target entity by miniplex id. The sorted snapshot above is
    // ship-shaped only; projectiles cannot be targets. We scan it for a
    // matching id rather than maintaining a separate id→entity map: the
    // ship count is bounded (battle.md says O(50–200) at v1 entity
    // counts) and the system is already O(N) per tick.
    let target: (typeof ships)[number] | null = null;
    for (const candidate of ships) {
      if (world.id(candidate) === targetEntityId) {
        target = candidate;
        break;
      }
    }
    if (target === null) continue;
    if (target.hp.current <= 0) continue;

    const dx = target.position.x - ship.position.x;
    const dy = target.position.y - ship.position.y;
    const dz = target.position.z - ship.position.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const range = ship.weapon.range;
    if (distSq > range * range) continue;

    // Step 3 — compute damage. Solvent faction skips the multiply for an
    // exact integer-equality path; bankrupt faction floors after the float
    // multiply per battle.md.
    const status = ctx.factionStatus(ship.faction.id);
    const damage =
      status === 'bankrupt'
        ? Math.floor(ship.weapon.damage * bankruptcyDamageMultiplier)
        : ship.weapon.damage;

    // Step 4 — compute next cooldown. Same shape as the damage above —
    // solvent skips the multiply, bankrupt floors after multiplying.
    const nextCooldown =
      status === 'bankrupt'
        ? Math.floor(ship.weapon.baseCooldownTicks * bankruptcyCooldownMultiplier)
        : ship.weapon.baseCooldownTicks;
    ship.cooldown.ticksRemaining = nextCooldown;

    // Step 5 — spawn projectile with lead-targeting. The fire direction is the
    // intercept solution for the target's current position + velocity at the
    // projectile speed, so bolts connect against maneuvering targets and the
    // battle resolves (see the header). Fall back to aim-at-current-position,
    // then `heading`, when no positive intercept time exists. `targetEntityId`
    // is recorded for audio/diagnostic use; `ownerFaction` is diagnostic-only
    // (battle.md). Position copies the firer's current position — no muzzle
    // offset in the sim (cosmetic offsets are a render concern).
    const speed = ship.weapon.projectileSpeed;
    const tvx = target.velocity?.x ?? 0;
    const tvy = target.velocity?.y ?? 0;
    const tvz = target.velocity?.z ?? 0;
    let dirX = ship.heading.x;
    let dirY = ship.heading.y;
    let dirZ = ship.heading.z;
    const lead = leadAimDirection(
      ship.position.x,
      ship.position.y,
      ship.position.z,
      target.position.x,
      target.position.y,
      target.position.z,
      tvx,
      tvy,
      tvz,
      speed,
    );
    if (lead !== null) {
      dirX = lead.x;
      dirY = lead.y;
      dirZ = lead.z;
    } else {
      // No intercept: aim straight at the target's current position; if even
      // that is degenerate (target coincident with firer) keep `heading`.
      const ax = target.position.x - ship.position.x;
      const ay = target.position.y - ship.position.y;
      const az = target.position.z - ship.position.z;
      const lenSq = ax * ax + ay * ay + az * az;
      if (lenSq > INTERCEPT_EPS) {
        const inv = 1 / Math.sqrt(lenSq);
        dirX = ax * inv;
        dirY = ay * inv;
        dirZ = az * inv;
      }
    }
    const projectile = world.add({
      position: { x: ship.position.x, y: ship.position.y, z: ship.position.z },
      velocity: {
        x: dirX * speed,
        y: dirY * speed,
        z: dirZ * speed,
      },
      projectile: {
        ownerFaction: ship.faction.id,
        damage,
        targetEntityId,
        // Stamp the firer's blast radius onto the shot (battle.md). Like
        // `damage`, it is fixed at fire time — the impact-side splash is the
        // firing weapon's footprint, not the target's.
        splashRadius: ship.weapon.splashRadius,
        expiresAtTick: ctx.currentTick + ship.weapon.projectileLifetimeTicks,
      },
    });

    world.id(projectile); // Assign before any projectile-system sorting.

    // Step 6 — emit `weapon.fired` onto the audio mitt bus per battle.md
    // + audio.md. Position is snapshotted (the firer keeps its `position`
    // Vec3 instance, but a later tick will overwrite the fields in place
    // — see MovementSystem). `shipClass` lives on
    // `renderable.meshTemplateId`. The bus has no return channel into sim
    // state so this emit is render-side only.
    audioBus.emit('weapon.fired', {
      shipClass: ship.renderable.meshTemplateId,
      position: {
        x: ship.position.x,
        y: ship.position.y,
        z: ship.position.z,
      },
    });
  }
}
