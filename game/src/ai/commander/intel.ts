// Commander AI intel layer — one pass over the committed snapshot producing
// the indexed, integer-valued picture every other commander module reads.
// Pure function of (snapshot, selfId, config); all collection iteration is
// id-sorted ascending so the result is deterministic across peers/engines
// (ai.md, determinism.md).
//
// What it knows beyond the plain state:
//   - inbound transits: every in-transit fleet is projected onto its NEXT
//     dock system with an integer ETA (the same `transitDurationTicks` the
//     sim's tick reducer uses), so defense reacts to attacks before the
//     first enemy ship arrives;
//   - the economy as a rate: effective income (occupation drain included)
//     minus fleet maintenance, so production can keep the faction solvent
//     by construction instead of via a credit-floor penalty;
//   - the rapid-expansion state: how many freshly-conquered worlds are
//     still resisting, which paces new expansion (the sim divides
//     pacification speed by the count).

import {
  effectiveIncomeForPlanet,
  garrisonUpkeepPerSecond,
  maintenancePerSecondFor,
  occupationResistanceFor,
} from '@core/balance';
import type { Fleet, GalaxySnapshot, FactionId, Planet, ShipClassId } from '@core/types';
import { transitDurationTicks } from '@galaxy/tick';

import { fleetCapturePower, fleetCombatPower } from '../power';

// ── Types ───────────────────────────────────────────────────────────────────

export type SystemPresence = {
  // Docked fleets at this system, by allegiance (combat ladder 1/6/24,
  // capture ladder 1/4/12 — power.ts).
  readonly ownDockedCombat: number;
  readonly ownDockedCapture: number;
  readonly enemyDockedCombat: number;
  readonly enemyDockedCapture: number;
  // The planet owner's garrison (garrison fights in encounters and blocks
  // an uncontested enemy capture, so it counts as standing defense).
  readonly garrisonCombat: number;
  readonly garrisonCapture: number;
  // In-transit fleets whose NEXT dock is this system and whose ETA is
  // within the config horizon.
  readonly inboundOwnCombat: number;
  readonly inboundEnemyCombat: number;
  // Earliest inbound-enemy ETA in ticks (Infinity when none).
  readonly inboundEnemyEta: number;
};

export type EconomyIntel = {
  readonly credits: number;
  // Per-second, occupation drain already applied (the sim's own helper).
  readonly effectiveIncomePerSec: number;
  // Per-second maintenance over every own ship (fleets + garrisons),
  // matching the sim's unconditional charge.
  readonly maintenancePerSec: number;
  readonly netPerSec: number;
};

export type Intel = {
  readonly selfId: FactionId;
  readonly tick: number;
  // systemId → sorted neighbor systemIds.
  readonly adjacency: ReadonlyMap<string, readonly string[]>;
  // systemId → its planet (v1: exactly one planet per system).
  readonly planetBySystem: ReadonlyMap<string, Planet>;
  // systemId → presence ledger. Has an entry for every system.
  readonly presence: ReadonlyMap<string, SystemPresence>;
  // Own DOCKED fleets, id-sorted (the only fleets tasking can command).
  readonly ownDockedFleets: readonly Fleet[];
  readonly ownFleets: readonly Fleet[];
  // Systems with an active encounter (fleets there are pinned by the
  // anti-extraction rule and cannot be re-routed).
  readonly encounterSystems: ReadonlySet<string>;
  readonly ownPlanets: readonly Planet[];
  readonly enemyPlanets: readonly Planet[];
  readonly neutralPlanets: readonly Planet[];
  readonly economy: EconomyIntel;
  // Own planets still resisting occupation (resistance > 0) — the sim's
  // rapid-expansion divisor input.
  readonly resistingCount: number;
  // Whole-map army totals (docked + transit + garrison), combat ladder.
  readonly ownArmyCombat: number;
  readonly enemyArmyCombat: number;
  // Own MOBILE capture power (fleets only, any location) — the feasibility
  // ceiling for capture-mission requirements.
  readonly ownArmyCapture: number;
  // Enemy hull counts for counter-composition.
  readonly enemyShipCounts: Readonly<Record<ShipClassId, number>>;
};

// ── Helpers ─────────────────────────────────────────────────────────────────

function sortById<T extends { readonly id: string }>(xs: readonly T[]): T[] {
  return xs.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Sorted-neighbor adjacency from the lane list. */
export function buildAdjacency(snapshot: GalaxySnapshot): ReadonlyMap<string, readonly string[]> {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string): void => {
    const list = adj.get(a);
    if (list === undefined) adj.set(a, [b]);
    else list.push(b);
  };
  for (const lane of sortById(snapshot.hyperlanes)) {
    add(lane.endpointASystemId, lane.endpointBSystemId);
    add(lane.endpointBSystemId, lane.endpointASystemId);
  }
  for (const list of adj.values()) list.sort();
  return adj;
}

/** Layered BFS hop distances from `from`, bounded by `maxHops`. */
export function hopDistances(
  adjacency: ReadonlyMap<string, readonly string[]>,
  from: string,
  maxHops: number,
): ReadonlyMap<string, number> {
  const dist = new Map<string, number>([[from, 0]]);
  let frontier: string[] = [from];
  for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const sys of frontier) {
      for (const nb of adjacency.get(sys) ?? []) {
        if (dist.has(nb)) continue;
        dist.set(nb, hop);
        next.push(nb);
      }
    }
    frontier = next;
  }
  return dist;
}

// Remaining ticks until an in-transit fleet docks at its NEXT system —
// duration from the same integer formula the tick reducer uses, minus the
// progress already elapsed.
function nextDockEta(
  fleet: Fleet,
  planetBySystem: ReadonlyMap<string, Planet>,
): { readonly systemId: string; readonly eta: number } | null {
  const loc = fleet.location;
  if (loc.kind !== 'transit') return null;
  const fromPlanet = planetBySystem.get(loc.fromSystemId);
  const toPlanet = planetBySystem.get(loc.toSystemId);
  if (fromPlanet === undefined || toPlanet === undefined) return null;
  const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
  return {
    systemId: loc.toSystemId,
    eta: Math.max(0, duration - loc.transitProgress),
  };
}

// ── Main entry ──────────────────────────────────────────────────────────────

export function buildIntel(
  snapshot: GalaxySnapshot,
  selfId: FactionId,
  threatHorizonTicks: number,
): Intel {
  const adjacency = buildAdjacency(snapshot);

  const planetBySystem = new Map<string, Planet>();
  const ownPlanets: Planet[] = [];
  const enemyPlanets: Planet[] = [];
  const neutralPlanets: Planet[] = [];
  let resistingCount = 0;
  let effectiveIncomePerSec = 0;
  for (const planet of sortById(snapshot.planets)) {
    planetBySystem.set(planet.systemId, planet);
    if (planet.ownerId === selfId) {
      ownPlanets.push(planet);
      effectiveIncomePerSec += effectiveIncomeForPlanet(planet);
      if (occupationResistanceFor(planet) > 0) resistingCount++;
    } else if (planet.ownerId !== null) {
      enemyPlanets.push(planet);
    } else {
      neutralPlanets.push(planet);
    }
  }

  // Presence ledger — mutable build, frozen into the Intel.
  type MutablePresence = {
    ownDockedCombat: number;
    ownDockedCapture: number;
    enemyDockedCombat: number;
    enemyDockedCapture: number;
    garrisonCombat: number;
    garrisonCapture: number;
    inboundOwnCombat: number;
    inboundEnemyCombat: number;
    inboundEnemyEta: number;
  };
  const presence = new Map<string, MutablePresence>();
  const presenceAt = (systemId: string): MutablePresence => {
    let p = presence.get(systemId);
    if (p === undefined) {
      p = {
        ownDockedCombat: 0,
        ownDockedCapture: 0,
        enemyDockedCombat: 0,
        enemyDockedCapture: 0,
        garrisonCombat: 0,
        garrisonCapture: 0,
        inboundOwnCombat: 0,
        inboundEnemyCombat: 0,
        inboundEnemyEta: Infinity,
      };
      presence.set(systemId, p);
    }
    return p;
  };
  for (const planet of planetBySystem.values()) presenceAt(planet.systemId);

  // Garrisons: standing defense at the owner's planet. The garrison fights
  // in any encounter and its presence forces one (blocking an uncontested
  // enemy capture), so it counts toward whoever owns the planet.
  for (const planet of sortById(snapshot.planets)) {
    if (planet.ownerId === null || planet.garrison.length === 0) continue;
    const p = presenceAt(planet.systemId);
    p.garrisonCombat += fleetCombatPower(planet.garrison);
    p.garrisonCapture += fleetCapturePower(planet.garrison);
  }

  const ownDockedFleets: Fleet[] = [];
  let ownArmyCombat = 0;
  let enemyArmyCombat = 0;
  let ownArmyCapture = 0;
  let maintenancePerSec = 0;
  const enemyShipCounts: Record<ShipClassId, number> = {
    frigate: 0,
    cruiser: 0,
    destroyer: 0,
  };

  for (const fleet of sortById(snapshot.fleets)) {
    const combat = fleetCombatPower(fleet.ships);
    const capture = fleetCapturePower(fleet.ships);
    const own = fleet.ownerFactionId === selfId;
    if (own) {
      ownArmyCombat += combat;
      ownArmyCapture += capture;
      for (const ship of fleet.ships) {
        maintenancePerSec += maintenancePerSecondFor(ship.shipClass);
      }
    } else {
      enemyArmyCombat += combat;
      for (const ship of fleet.ships) enemyShipCounts[ship.shipClass]++;
    }

    if (fleet.location.kind === 'docked') {
      const p = presenceAt(fleet.location.systemId);
      if (own) {
        p.ownDockedCombat += combat;
        p.ownDockedCapture += capture;
        ownDockedFleets.push(fleet);
      } else {
        p.enemyDockedCombat += combat;
        p.enemyDockedCapture += capture;
      }
      continue;
    }

    // In transit: project onto the next dock when it lands inside the
    // threat horizon. (The ultimate multi-hop destination is intentionally
    // NOT projected — the fleet re-docks at each waypoint, and the next
    // dock is where it can first fight or be fought.)
    const dock = nextDockEta(fleet, planetBySystem);
    if (dock === null || dock.eta > threatHorizonTicks) continue;
    const p = presenceAt(dock.systemId);
    if (own) {
      p.inboundOwnCombat += combat;
    } else {
      p.inboundEnemyCombat += combat;
      if (dock.eta < p.inboundEnemyEta) p.inboundEnemyEta = dock.eta;
    }
  }

  // Garrison maintenance + own-garrison army weight. Garrisons pay the
  // fractional mothballed-reserve rate (`garrisonUpkeepPerSecond`, floored
  // per planet) — the same helper the economy reducer charges through, so
  // the AI's budget matches its actual bill.
  for (const planet of sortById(snapshot.planets)) {
    if (planet.garrison.length === 0 || planet.ownerId === null) continue;
    const combat = fleetCombatPower(planet.garrison);
    if (planet.ownerId === selfId) {
      ownArmyCombat += combat;
      // Garrisons deploy into fleets, so they count toward the capture
      // feasibility ceiling too — otherwise a zero-fleet faction with
      // full garrisons would see every capture mission as unstaffable.
      ownArmyCapture += fleetCapturePower(planet.garrison);
      maintenancePerSec += garrisonUpkeepPerSecond(planet.garrison);
    } else {
      enemyArmyCombat += combat;
      for (const ship of planet.garrison) enemyShipCounts[ship.shipClass]++;
    }
  }

  const encounterSystems = new Set<string>();
  for (const enc of sortById(snapshot.encounters)) encounterSystems.add(enc.systemId);

  const self = snapshot.factions.find((f) => f.id === selfId);
  const credits = self?.credits ?? 0;

  return {
    selfId,
    tick: snapshot.tick,
    adjacency,
    planetBySystem,
    presence,
    ownDockedFleets,
    ownFleets: sortById(snapshot.fleets).filter((f) => f.ownerFactionId === selfId),
    encounterSystems,
    ownPlanets,
    enemyPlanets,
    neutralPlanets,
    economy: {
      credits,
      effectiveIncomePerSec,
      maintenancePerSec,
      netPerSec: effectiveIncomePerSec - maintenancePerSec,
    },
    resistingCount,
    ownArmyCombat,
    enemyArmyCombat,
    ownArmyCapture,
    enemyShipCounts,
  };
}

/** Presence entry for a system, zeroed when the system is unknown. */
export function presenceOf(intel: Intel, systemId: string): SystemPresence {
  return (
    intel.presence.get(systemId) ?? {
      ownDockedCombat: 0,
      ownDockedCapture: 0,
      enemyDockedCombat: 0,
      enemyDockedCapture: 0,
      garrisonCombat: 0,
      garrisonCapture: 0,
      inboundOwnCombat: 0,
      inboundEnemyCombat: 0,
      inboundEnemyEta: Infinity,
    }
  );
}

/** Friendly standing power at a system (docked + garrison if we own it). */
export function ownDefensiveCombat(intel: Intel, systemId: string): number {
  const p = presenceOf(intel, systemId);
  const planet = intel.planetBySystem.get(systemId);
  const garrison = planet?.ownerId === intel.selfId ? p.garrisonCombat : 0;
  return p.ownDockedCombat + garrison;
}

/** Hostile standing power at a system (docked + garrison if enemy-owned). */
export function enemyDefensiveCombat(intel: Intel, systemId: string): number {
  const p = presenceOf(intel, systemId);
  const planet = intel.planetBySystem.get(systemId);
  const garrison =
    planet !== undefined && planet.ownerId !== null && planet.ownerId !== intel.selfId
      ? p.garrisonCombat
      : 0;
  return p.enemyDockedCombat + garrison;
}

/** Mobile enemy forces one lane away can counterattack before a claim completes. */
export function enemyCounterattackCombat(intel: Intel, systemId: string): number {
  let power = 0;
  for (const neighbor of intel.adjacency.get(systemId) ?? []) {
    const p = presenceOf(intel, neighbor);
    power += p.enemyDockedCombat + p.inboundEnemyCombat;
  }
  return power;
}
