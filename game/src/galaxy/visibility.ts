// Fog-of-war visibility — what the local faction can currently *see*.
//
// **Presentation-only.** This module reads `GalaxyState` but is invoked
// exclusively from the render / UI / audio layers (`galaxy/scene.ts`,
// `ui/PlanetPanel.ts`, `ui/FleetPanel.ts`, `main.ts` audio fan-out). The
// visible set is keyed on `localFactionId`, which differs per peer, so it MUST
// NOT be consumed by `tick.ts` or any reducer — doing so would make the
// lockstep simulation peer-dependent and break the replay-hash canary. The sim
// state itself is unchanged; fog only filters what each viewer is shown.
//
// Determinism: pure. No wall-clock, no `Math.random`. The returned set is
// consumed via `Set.has`, so no iteration-order dependency leaks anywhere.
//
// Visibility model (1-lane sensor range, extended by `sensor-array`):
//   A system is "visible" when it is within one lane of any local asset.
//   The visible set is the union, over the local faction's owned planets and
//   fleets, of {that system} ∪ {systems within its sensor range}:
//     - owned planet      → its system + neighbours within (1 + sensor bonus)
//                           lanes (a `sensor-array` world reveals an extra
//                           ring; see `core/balance.ts` `modifierEffect`)
//     - owned docked fleet → its system + neighbours
//     - owned transit fleet → origin system + neighbours only
//   Everything else is fogged. A transit fleet does NOT reveal its destination
//   until it actually docks there — otherwise a player could scout an enemy
//   system by starting lane travel and immediately cancelling.

import { modifierEffect } from '@core/balance';
import type { FactionId, Fleet, GalaxyState, PlanetModifierId } from '@core/types';

// Reveal `systemId` and every system within `depth` lanes (BFS). The
// resulting membership is independent of neighbour-iteration order, so this
// stays safe to feed `Set.has` per the presentation-only contract above.
function revealWithinDepth(
  systemId: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  depth: number,
  out: Set<string>,
): void {
  out.add(systemId);
  let frontier: string[] = [systemId];
  for (let d = 0; d < depth; d++) {
    const next: string[] = [];
    for (const sys of frontier) {
      const neighbours = adjacency.get(sys);
      if (neighbours === undefined) continue;
      for (const n of neighbours) {
        if (out.has(n)) continue;
        out.add(n);
        next.push(n);
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }
}

// Extra fog-reveal hops a planet's modifiers grant (e.g. `sensor-array`).
function sensorBonusHopsFor(modifiers: readonly PlanetModifierId[] | undefined): number {
  let hops = 0;
  for (const id of modifiers ?? []) hops += modifierEffect(id).sensorBonusHops ?? 0;
  return hops;
}

/**
 * The set of system ids visible to `localFactionId`: every system within one
 * lane of a planet or fleet that faction owns. `adjacency` is the
 * undirected system graph from `buildSystemAdjacency` — callers build it once
 * (lanes are static in v1) and reuse it across frames.
 */
export function computeVisibleSystems(
  galaxy: GalaxyState,
  localFactionId: FactionId,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visible = new Set<string>();
  for (const planet of galaxy.planets) {
    if (planet.ownerId !== localFactionId) continue;
    // A `sensor-array` world extends its own reveal radius by an extra ring.
    const depth = 1 + sensorBonusHopsFor(planet.modifiers);
    revealWithinDepth(planet.systemId, adjacency, depth, visible);
  }
  for (const fleet of galaxy.fleets) {
    if (fleet.ownerFactionId !== localFactionId) continue;
    if (fleet.location.kind === 'docked') {
      revealWithinDepth(fleet.location.systemId, adjacency, 1, visible);
    } else {
      // In transit: only the origin contributes vision. The destination stays
      // fogged until the fleet docks, so players can't scout via cancellable
      // lane travel.
      revealWithinDepth(fleet.location.fromSystemId, adjacency, 1, visible);
    }
  }
  return visible;
}

/**
 * Whether a fleet should be rendered to `localFactionId`. Own fleets are always
 * visible. An enemy fleet is visible iff it touches a visible system — docked:
 * its system is visible; transit: either endpoint is visible.
 */
export function isFleetVisible(
  fleet: Fleet,
  localFactionId: FactionId,
  visible: ReadonlySet<string>,
): boolean {
  if (fleet.ownerFactionId === localFactionId) return true;
  if (fleet.location.kind === 'docked') {
    return visible.has(fleet.location.systemId);
  }
  return visible.has(fleet.location.fromSystemId) || visible.has(fleet.location.toSystemId);
}
