// Galaxy occupation reducer.
//
// A freshly-captured world resists its new owner. This sibling-of-economy step
// owns the `Planet.occupationResistance` field (fixed-point `0..occupationResistanceMax`,
// 10000 ≙ 100%):
//
//   1. SEED on capture: every `PlanetCapturedEvent` this tick whose `toOwnerId`
//      is non-null (an `Unowned → Owned` claim — neutral grabs and conquered
//      enemy worlds alike, per the feature scope) seeds resistance to
//      `occupationResistanceInitial` (full). A `toOwnerId === null` event (the
//      `Owned → Unowned` decapture half-step) clears resistance to 0 so a
//      re-neutralized world carries no stale unrest into its next claim.
//
//   2. DECAY on cadence: on the 1 Hz economy cadence (`tick % SIM_TICK_HZ === 0`)
//      every owned planet with `resistance > 0` loses `occupationDecayPerSecond`
//      points (clamped at 0). Decay scales with the owner's on-site capture power
//      — garrison at full weight (the significant lever), merely-docked owner
//      fleets at quarter weight (the small "present military" benefit) — and is
//      DILUTED by how many worlds that owner is currently occupying (the rapid-
//      expansion penalty: grab many at once and they ALL pacify slower). The decay
//      formula lives in `core/balance` so the UI's pacification read matches.
//
// Income coupling: `galaxy/economy.ts` reads `effectiveIncomeForPlanet`, which
// turns a high resistance into a NEGATIVE income contribution — the drain. This
// reducer runs BETWEEN capture and economy in `galaxyTick`, so a world claimed
// this tick is already penalized on the same cadence fire.
//
// Determinism (determinism.md):
//   - Planets iterated id-sorted ascending; output preserves that order.
//   - Integer-only arithmetic (`captureWeightFor` weights + the balance formula).
//   - Reference-equality no-op: when there are no capture events AND it is not a
//     cadence tick, the input array is returned unchanged so quiet ticks do not
//     churn the canonical state hash. On a cadence tick, only planets whose
//     resistance actually changes are rebuilt (others returned by reference).

import {
  captureWeightFor,
  occupationDecayPerSecond,
  occupationResistanceInitial,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { Fleet, Planet, ShipInstance } from '@core/types';

import type { PlanetCapturedEvent } from './capture';

const OCCUPATION_CADENCE_TICKS = SIM_TICK_HZ;

/**
 * Apply the per-tick occupation step: seed resistance on freshly-claimed worlds
 * and decay it on the economy cadence. Pure; does not mutate inputs.
 *
 * @param planets - post-capture planets (ownership flips already reflected).
 * @param fleets - post-capture fleets, used to weigh docked owner presence.
 * @param captureEvents - this tick's `PlanetCapturedEvent`s from the capture step.
 * @param tick - the tick being produced (`galaxy.tick + 1`); cadence is checked
 *   against this so the first decay fires at tick 30, matching the economy step.
 */
export function applyOccupationStep(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
  captureEvents: readonly PlanetCapturedEvent[],
  tick: number,
): readonly Planet[] {
  const isCadence = tick % OCCUPATION_CADENCE_TICKS === 0;
  if (captureEvents.length === 0 && !isCadence) return planets;

  // Seed map: planetId → resistance value to force this tick (claim → initial,
  // decapture → 0). Built from this tick's transitions.
  const seedByPlanetId = new Map<string, number>();
  for (const evt of captureEvents) {
    seedByPlanetId.set(evt.planetId, evt.toOwnerId === null ? 0 : occupationResistanceInitial);
  }

  const dockedOwnerPower = isCadence ? buildDockedOwnerPowerBySystem(fleets) : null;

  const sortedPlanets = [...planets].sort(compareById);

  // Rapid-expansion penalty input: how many worlds each faction is currently
  // occupying (owned + resisting), computed from POST-SEED resistance so a world
  // claimed this tick already counts toward (and is taxed by) the tally — itself
  // included. Only needed on the decay cadence. Integer, id-sorted ⇒ deterministic.
  const resistingCountByFaction = isCadence
    ? buildResistingCountByFaction(sortedPlanets, seedByPlanetId)
    : null;

  return sortedPlanets.map((planet) => {
    // 1. Seed/clear on a transition this tick (takes precedence over decay —
    //    a world claimed on a cadence tick starts at full resistance, it does
    //    not also decay on the same tick).
    const seeded = seedByPlanetId.get(planet.id);
    if (seeded !== undefined) {
      if (occupationResistanceOf(planet) === seeded) return planet;
      return { ...planet, occupationResistance: seeded };
    }

    // 2. Decay on the cadence tick for owned, still-resisting worlds.
    if (!isCadence) return planet;
    if (planet.ownerId === null) return planet;
    const current = occupationResistanceOf(planet);
    if (current <= 0) return planet;

    const garrisonPower = capturePowerOf(planet.garrison);
    const dockedPower = dockedOwnerPower?.get(planet.systemId)?.get(planet.ownerId) ?? 0;
    const resistingCount = resistingCountByFaction?.get(planet.ownerId) ?? 1;
    const decay = occupationDecayPerSecond(garrisonPower, dockedPower, resistingCount);
    const next = Math.max(0, current - decay);
    if (next === current) return planet;
    return { ...planet, occupationResistance: next };
  });
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function occupationResistanceOf(planet: Planet): number {
  return planet.occupationResistance ?? 0;
}

/**
 * Count each faction's currently-occupied worlds (owned + resisting) using POST-SEED
 * resistance, so a world claimed this tick is already in its owner's tally. This count
 * feeds the rapid-expansion divisor in `occupationDecayPerSecond`. Integer + id-sorted
 * input ⇒ order-independent and deterministic.
 */
function buildResistingCountByFaction(
  sortedPlanets: readonly Planet[],
  seedByPlanetId: ReadonlyMap<string, number>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const planet of sortedPlanets) {
    if (planet.ownerId === null) continue;
    const seeded = seedByPlanetId.get(planet.id);
    const resistance = seeded !== undefined ? seeded : occupationResistanceOf(planet);
    if (resistance <= 0) continue;
    counts.set(planet.ownerId, (counts.get(planet.ownerId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Sum the capture weight of a ship list (frigate 1 / cruiser 4 / destroyer 12).
 * Integer-only and order-independent — mirrors `capture.ts`'s power model so the
 * pacification lever reads in the same units as conquest pressure.
 */
function capturePowerOf(ships: readonly ShipInstance[]): number {
  let power = 0;
  for (const ship of ships) power += captureWeightFor(ship.shipClass);
  return power;
}

/**
 * Build `systemId → factionId → capturePower` over DOCKED fleets only (in-transit
 * fleets do not garrison). The decay step reads the owner's own entry, so this is
 * the "merely-passing-through army" contribution. Fleets walked id-sorted for the
 * determinism invariant (integer sum is order-independent regardless).
 */
function buildDockedOwnerPowerBySystem(fleets: readonly Fleet[]): Map<string, Map<string, number>> {
  const bySystem = new Map<string, Map<string, number>>();
  const sortedFleets = [...fleets].sort(compareById);
  for (const fleet of sortedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    if (fleet.ships.length === 0) continue;
    const systemId = fleet.location.systemId;
    let byFaction = bySystem.get(systemId);
    if (byFaction === undefined) {
      byFaction = new Map();
      bySystem.set(systemId, byFaction);
    }
    byFaction.set(
      fleet.ownerFactionId,
      (byFaction.get(fleet.ownerFactionId) ?? 0) + capturePowerOf(fleet.ships),
    );
  }
  return bySystem;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
