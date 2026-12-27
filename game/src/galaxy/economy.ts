// Galaxy economy reducer.
//
// Per economy.md (income, upkeep): on every tick where `tick % 30 === 0`, every
// faction's credits move by `income - maintenance`.
//
//   on tick T where T % 30 === 0:
//     for faction in factions sorted by faction.id:
//       income      = Σ effectiveIncomeForPlanet(planet) over planets sorted by
//                     planet.id where ownerId === faction.id
//                     (per-world income authored from in-universe economic
//                      value — content/map — falling back to the flat
//                      `incomePerSystemPerSecond` baseline when unset, then
//                      reduced — possibly net-negative — by the world's
//                      occupation resistance penalty; galaxy/occupation.ts)
//       maintenance = Σ fleet.ships in fleets sorted by fleet.id
//                     (each ship contributes maintenancePerSecondFor(shipClass))
//                   + Σ garrisonUpkeepPerSecond(planet.garrison) over planets
//                     sorted by planet.id (mothballed-reserve rate: full-rate
//                     sum / garrisonMaintenanceDivisor, floored per planet)
//       faction.credits += income - maintenance
//
// **All ships pay maintenance**, including ships in transit, ships in garrison (at
// the fractional mothballed-reserve rate), and ships currently inside a battle
// world. There is no "in combat, suspend maintenance" carve-out — maintenance
// pressure during a fight is the whole point.
//
// **Garrison ownership** follows the planet's `ownerId` (no per-ship owner in
// garrison; matches `applyCaptureStep`'s ownership treatment). Unowned planets
// contribute nothing to anyone's income or maintenance — the `ownerId === null`
// half-step between decapture and re-claim is a deliberate "no-man's-land" tax
// hole that the conquest loop is happy to expose.
//
// **1 Hz cadence is deliberate**: per-tick income would force fixed-point
// fractions; sub-1-credit-per-second accumulators would drift visibly between
// display and reality. Bumping income once a second is what the player perceives
// anyway.
//
// Not here:
//   - Bankruptcy state machine (counter / onset / recovery / multipliers) —
//     bankruptcy.ts.
//   - Build queue (cost deduction, ticksRemaining) — buildQueue.ts and tick.ts.
//
// Determinism (determinism.md):
//   - `factions` iterated id-sorted ascending; output preserves that order.
//   - Maintenance accumulates by walking `fleets` then `planets` in id-sorted
//     order. Integer arithmetic (every faction.credits stays integer because
//     income and maintenance are integer per economy.md).
//   - On non-cadence ticks the input array is returned unchanged (reference
//     equality), so the per-tick state hash is stable across runs.

import {
  effectiveIncomeForPlanet,
  garrisonUpkeepPerSecond,
  maintenancePerSecondFor,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { FactionId, Faction, Fleet, Planet } from '@core/types';

// Cadence: economy phase fires once per simulated second. Matches `SIM_TICK_HZ`
// rather than a hardcoded `30` so a future tick-rate change (clock.ts is the
// single source of truth) automatically rescales the cadence.
const ECONOMY_CADENCE_TICKS = SIM_TICK_HZ;

/**
 * Apply the per-tick economy step (income + maintenance) to every faction.
 * On non-cadence ticks (`tick % 30 !== 0`) the input array is returned
 * unchanged — same reference, so a downstream `{...galaxy, factions: next}`
 * spread does not churn the canonical state hash on the 29-of-30 ticks where
 * nothing changes.
 *
 * On cadence ticks, returns a fresh array (id-sorted ascending) with each
 * faction's `credits` moved by `income - maintenance`. Other Faction fields
 * (notably `bankruptcy`) pass through unchanged — the bankruptcy state
 * machine is in bankruptcy.ts.
 *
 * Pure: does not mutate `factions`, `fleets`, or `planets`.
 *
 * @param tick - the tick we are *producing* (post-increment in galaxyTick).
 *   Cadence is checked against this value, so the first economy fire happens
 *   at tick 30 (1 second after session start), not at tick 0 (the seed state).
 */
export function applyEconomyStep(
  factions: readonly Faction[],
  fleets: readonly Fleet[],
  planets: readonly Planet[],
  tick: number,
): readonly Faction[] {
  if (tick % ECONOMY_CADENCE_TICKS !== 0) return factions;

  const incomeByFaction = sumIncomeByFaction(planets);
  const maintenanceByFaction = sumMaintenanceByFaction(fleets, planets);

  const sortedFactions = [...factions].sort(compareById);
  return sortedFactions.map((faction) => {
    const income = incomeByFaction.get(faction.id) ?? 0;
    const maintenance = maintenanceByFaction.get(faction.id) ?? 0;
    const delta = income - maintenance;
    if (delta === 0) return faction;
    return { ...faction, credits: faction.credits + delta };
  });
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function sumIncomeByFaction(planets: readonly Planet[]): Map<FactionId, number> {
  const totals = new Map<FactionId, number>();
  // Integer addition is commutative, but id-sorted iteration is the
  // project-wide invariant for any per-tick walk over a sim collection.
  // Each owned planet contributes its authored per-world income net of any
  // occupation-resistance penalty (`effectiveIncomeForPlanet`), so a faction
  // holding Perpetua out-earns one holding only bogs and salt flats, while a
  // freshly-captured world contributes a negative drain; unowned planets
  // contribute nothing.
  const sortedPlanets = [...planets].sort(compareById);
  for (const planet of sortedPlanets) {
    if (planet.ownerId === null) continue;
    // `effectiveIncomeForPlanet` applies the occupation-resistance penalty —
    // a high-resistance world contributes a NEGATIVE amount (the drain), which
    // pulls the faction's income (and possibly its net income − maintenance)
    // below zero, naturally feeding the bankruptcy machine. Pacified worlds
    // (resistance 0) contribute their full authored income as before.
    totals.set(
      planet.ownerId,
      (totals.get(planet.ownerId) ?? 0) + effectiveIncomeForPlanet(planet),
    );
  }
  return totals;
}

function sumMaintenanceByFaction(
  fleets: readonly Fleet[],
  planets: readonly Planet[],
): Map<FactionId, number> {
  const totals = new Map<FactionId, number>();

  // Σ over fleets sorted by fleet.id; every ship pays regardless of the
  // fleet's location (in-transit, docked, or referenced by an active battle
  // — the ship is still on the faction's payroll per economy.md).
  const sortedFleets = [...fleets].sort(compareById);
  for (const fleet of sortedFleets) {
    let perFleet = 0;
    for (const ship of fleet.ships) {
      perFleet += maintenancePerSecondFor(ship.shipClass);
    }
    if (perFleet === 0) continue;
    totals.set(fleet.ownerFactionId, (totals.get(fleet.ownerFactionId) ?? 0) + perFleet);
  }

  // Σ over planets sorted by planet.id; garrison ships pay to the planet's
  // current ownerId (matches applyCaptureStep's ownership treatment — see
  // src/galaxy/capture.ts). Unowned planets contribute nothing. Garrisons
  // are mothballed reserves and pay the FRACTIONAL rate
  // (`garrisonUpkeepPerSecond` — full-rate sum / divisor, floored per
  // planet); full upkeep starts when the garrison deploys into a fleet.
  const sortedPlanets = [...planets].sort(compareById);
  for (const planet of sortedPlanets) {
    if (planet.ownerId === null) continue;
    const perPlanet = garrisonUpkeepPerSecond(planet.garrison);
    if (perPlanet === 0) continue;
    totals.set(planet.ownerId, (totals.get(planet.ownerId) ?? 0) + perPlanet);
  }

  return totals;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
