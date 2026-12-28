// Fleet-power heuristics for the commander AI — the AI's read of the two
// fleet-power mechanics of the sim:
//
//   1. CAPTURE power (galaxy/capture.ts) — capture progress accrues as
//      `safeSqrt(Σ captureWeightFor(ship)) - defenseFloorFor(planet)`, so a fleet
//      whose summed capture weight can't clear a planet's `defenseRating` floor
//      never advances a capture (it decays). The AI uses `fleetCapturePower` +
//      `canClearFloor` to avoid committing a fleet to a capture it can't power
//      through.
//
//   2. COMBAT power (battle/, armor + splash) — larger hulls beat frigate spam
//      (armor floors frigate damage, capital splash clears clustered frigates).
//      The AI uses `fleetCombatPower` (a superlinear per-class weight,
//      `combatWeightFor`) to judge engagements by who-wins-the-fight rather than
//      raw ship count.
//
// Determinism contract (ai.md): integer-only sums over per-class weights (exact,
// order-independent) and a single `safeSqrt` *comparison* against an integer
// floor — no float accumulation, no `Math.random`, no wall-clock, no unwrapped
// transcendental. `safeSqrt` is the exact lookup-table version
// (`@core/safeSqrt`), so the comparison is byte-identical across engines.

import { captureWeightFor, combatWeightFor, defenseFloorFor } from '@core/balance';
import { safeSqrt } from '@core/safeSqrt';
import type { ShipInstance } from '@core/types';

/**
 * Summed capture power of a ship list — `captureWeightFor` over each hull
 * (frigate 1, cruiser 4, destroyer 12). Mirrors the sim's `capturePowerOf`
 * (`galaxy/capture.ts`) so the AI's floor reasoning matches what the capture
 * reducer will actually do. Integer-only ⇒ exact and order-independent.
 */
export function fleetCapturePower(ships: readonly ShipInstance[]): number {
  let power = 0;
  for (const ship of ships) power += captureWeightFor(ship.shipClass);
  return power;
}

/**
 * Summed combat power of a ship list — `combatWeightFor` over each hull
 * (frigate 1, cruiser 6, destroyer 24). The superlinear ladder encodes the
 * armor+splash trinity so a frigate swarm no longer reads as a winning fleet
 * against a capital. Integer-only ⇒ exact and order-independent.
 */
export function fleetCombatPower(ships: readonly ShipInstance[]): number {
  let power = 0;
  for (const ship of ships) power += combatWeightFor(ship.shipClass);
  return power;
}

/**
 * Would a force of `capturePower` capture weight clear `planet`'s defense
 * floor? True ⇔ `safeSqrt(capturePower) > defenseFloorFor(planet)` — the exact
 * condition under which `galaxy/capture.ts` lets progress accrue (effective =
 * `safeSqrt(power) - floor > 0`). A planet with no `defenseRating` (floor 0) is
 * cleared by any non-zero power.
 */
export function canClearFloor(
  capturePower: number,
  planet: { readonly defenseRating?: number },
): boolean {
  return safeSqrt(capturePower) > defenseFloorFor(planet);
}
