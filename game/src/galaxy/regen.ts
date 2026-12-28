// Ship HP regeneration reducer.
//
// Ships parked at a FRIENDLY, PEACEFUL world slowly regain hull HP: on every
// economy-cadence tick (`tick % 30 === 0`, 1 Hz — the same cadence and
// integer posture as income/maintenance), every eligible ship heals
// `regenPerSecondFor(shipClass, planet)` HP, clamped to its own `hp.max`.
//
// Eligibility — ALL of:
//   - the ship is parked: in a `docked` fleet, or in the planet's garrison;
//   - the world is friendly: `planet.ownerId === fleet.ownerFactionId`
//     (garrisons are owner-by-definition). No repairs while loitering at a
//     neutral or hostile world — you fix ships at your own dockyards;
//   - the system is peaceful: no active encounter in the system, and no
//     capture in progress on the planet (`captureProgress.progress === 0`) —
//     a world under siege or in battle is not a safe harbor.
//
// The rate lives in `core/balance.ts` (`shipRegenPercentPerSecond`, ~1% of
// class max HP/s, min 1 — every class repairs in ~100s baseline). The
// `repair-yard` planetary modifier multiplies it (`regenMult`, 3× — ~33s),
// making repair hubs strategic destinations for mauled fleets.
//
// Determinism (determinism.md): pure, integer arithmetic (the single
// float-mult-then-floor lives inside `regenPerSecondFor`, same precedent as
// the build-time multipliers), no wall-clock, no Math.random. Per-ship
// updates are independent so iteration order cannot affect the result.
// Reference stability: on non-cadence ticks the inputs are returned
// unchanged; on cadence ticks every untouched ship / fleet / planet keeps
// its identity, so the canonical state hash only moves where HP did.

import { regenPerSecondFor } from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { Encounter, Fleet, Planet, ShipInstance } from '@core/types';

const REGEN_CADENCE_TICKS = SIM_TICK_HZ;

// Heal every below-max ship in `ships` by its per-class rate at `planet`.
// Returns the SAME array reference when no ship changed.
function healShips(ships: readonly ShipInstance[], planet: Planet): readonly ShipInstance[] {
  let changed = false;
  const next = ships.map((ship) => {
    if (ship.hp.current >= ship.hp.max) return ship;
    const healed = Math.min(
      ship.hp.max,
      ship.hp.current + regenPerSecondFor(ship.shipClass, planet),
    );
    if (healed === ship.hp.current) return ship;
    changed = true;
    return { ...ship, hp: { ...ship.hp, current: healed } };
  });
  return changed ? next : ships;
}

export type RegenStepResult = {
  readonly fleets: readonly Fleet[];
  readonly planets: readonly Planet[];
};

/**
 * Apply the 1 Hz docked-repair step. On non-cadence ticks both inputs are
 * returned unchanged (same references). Pure: mutates nothing.
 *
 * `encounters` is the pre-tick active-encounter set (an encounter minted
 * later this same tick doesn't suppress this tick's heal — at 1 HP-scale
 * that race is imperceptible, and using the carried-forward set keeps this
 * reducer's inputs causally upstream of encounter detection).
 */
export function applyRegenStep(
  fleets: readonly Fleet[],
  planets: readonly Planet[],
  encounters: readonly Encounter[],
  tick: number,
): RegenStepResult {
  if (tick % REGEN_CADENCE_TICKS !== 0) return { fleets, planets };

  const battleSystems = new Set<string>();
  for (const e of encounters) battleSystems.add(e.systemId);

  const planetBySystem = new Map<string, Planet>();
  for (const p of planets) planetBySystem.set(p.systemId, p);

  const peacefulAt = (planet: Planet): boolean =>
    !battleSystems.has(planet.systemId) && planet.captureProgress.progress === 0;

  let fleetsChanged = false;
  const nextFleets = fleets.map((fleet) => {
    if (fleet.location.kind !== 'docked') return fleet;
    const planet = planetBySystem.get(fleet.location.systemId);
    if (planet === undefined) return fleet;
    if (planet.ownerId !== fleet.ownerFactionId) return fleet;
    if (!peacefulAt(planet)) return fleet;
    const ships = healShips(fleet.ships, planet);
    if (ships === fleet.ships) return fleet;
    fleetsChanged = true;
    return { ...fleet, ships };
  });

  let planetsChanged = false;
  const nextPlanets = planets.map((planet) => {
    if (planet.ownerId === null) return planet;
    if (planet.garrison.length === 0) return planet;
    if (!peacefulAt(planet)) return planet;
    const garrison = healShips(planet.garrison, planet);
    if (garrison === planet.garrison) return planet;
    planetsChanged = true;
    return { ...planet, garrison };
  });

  return {
    fleets: fleetsChanged ? nextFleets : fleets,
    planets: planetsChanged ? nextPlanets : planets,
  };
}
