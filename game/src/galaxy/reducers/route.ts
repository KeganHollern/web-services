// `route-fleet` reducer, extended to multi-hop routing + in-transit re-route.
//
// Per docs/galaxy-commands.md: a single `RouteFleetCommand` is N independent
// route operations, one per fleet id in `fleetIds`. Each is validated and
// applied independently — a no-op on fleet F does NOT short-circuit the rest of
// the batch.
//
// **Multi-hop**: the destination doesn't have to be adjacent. The reducer
// computes the shortest-travel-time path over the lane graph (`findPath`,
// deterministic) and stores the remaining hops on `Fleet.route`. A docked fleet
// launches its FIRST leg immediately (preserving the original single-hop
// behaviour) and carries the rest in `route`; the tick reducer's
// `advanceRoutedDockedFleets` pass continues the journey leg-by-leg, briefly
// docking at each intermediate waypoint so capture / encounter logic runs.
//
// **In-transit re-route**: an in-transit fleet CAN now be routed. Behaviour
// depends on whether the fleet has actually departed:
//   - `transitProgress > 0` (mid-lane): the new path is computed from the
//     system it is currently approaching (`toSystemId`) — the in-flight leg is
//     never cancelled, even if a faster path exists from elsewhere (fleets.md,
//     New orders on the way). The current leg stays untouched; only `route` is
//     replaced. Routing to the very system it is approaching clears `route` (it
//     finishes the leg and stops — a natural "halt"). The dedicated
//     `cancel-route` command remains the way to reverse a leg mid-flight.
//   - `transitProgress === 0` (launched but not yet moved — e.g. ordered while
//     paused): the fleet is physically still sitting in `fromSystemId`, so it is
//     re-planned exactly like a docked fleet there — the FIRST leg is
//     reconsidered too, picking a different first hop if the new destination
//     warrants it. Without this, a fleet ordered while paused would be locked
//     into its original heading even though it never left the origin.
//
// Validations (in order):
//   1. Fleet not found → no-op that fleet.
//   2. Fleet not owned by issuing faction → no-op that fleet
//      (galaxy-commands.md — ownership is the only authority model).
//   3. No path to `destinationPlanetId` exists from the fleet's source
//      (its docked system, or the system an in-transit fleet is
//      approaching) → no-op `'no-hyperlane'`. Routing to the source
//      itself is a no-op for the same reason.
//   4. A fleet physically present at a system with an active encounter in
//      which its owner faction is a participant → no-op `'battle-in-progress'`.
//      Per fleets.md, every present-at-system + participant-faction fleet is
//      structurally "in the battle"; letting the player extract it by routing
//      away mid-engagement would (a) duplicate its ships and (b) lose survivors
//      at fold-back time. "Physically present" means a DOCKED fleet (at
//      `systemId`) or a `transitProgress === 0` in-transit fleet (still at
//      `fromSystemId`). A fleet that has actually departed (`transitProgress >
//      0`) is not docked anywhere, so re-route is always allowed for it.
//
// A successful DOCKED route sets `fleet.location = { kind: 'transit',
// fromSystemId, toSystemId: firstHop, transitProgress: 0 }` and
// `fleet.route = remainingHops`. A successful in-transit re-route leaves
// `location` untouched and sets `fleet.route` to the recomputed path.
//
// **Per-tick ordering**: commands arrive pre-flattened in `(peerId asc,
// command-index-within-packet asc)`. Routing a fleet that a same-tick split /
// merge is also targeting resolves under that order — the loser sees a
// precondition fail (fleet no longer docked / no longer owned) and silently
// no-ops via the trace.
//
// **Determinism** (determinism.md): no wall-clock reads, no `Math.random`, no
// transcendentals. The fan-out walks `fleetIds` in payload order (the input
// handler sorts ascending; the reducer preserves that order in trace emission).
// When no fleets actually move, the input `fleets` array is returned by
// reference — the per-tick state hash stays stable for empty-or-all-no-op route
// commands.

import type {
  Encounter,
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  PlanetId,
  Vec2,
} from '@core/types';

import { buildSystemAdjacency } from '../adjacency';
import type { CommandTraceEntry, IssuedGalaxyCommand, RouteFleetCommandPayload } from '../commands';
import { findPath } from '../pathfinding';

export type ApplyRouteCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `route-fleet` command in `commands` to `fleets`, in input
 * order. Pure: does not mutate `fleets` or its elements. Returns the
 * input array by reference when no command moved any fleet.
 *
 * `planets` and `hyperlanes` are read-only inputs from the same
 * `GalaxyState`; this reducer does not modify them.
 */
export function applyRouteCommands(
  fleets: readonly Fleet[],
  planets: GalaxyState['planets'],
  hyperlanes: GalaxyState['hyperlanes'],
  encounters: readonly Encounter[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyRouteCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  // Build the lookup structures once per tick rather than per fan-out
  // entry. Small constant work even on empty-route ticks; pays off as
  // soon as a single batch routes more than one fleet (the common case
  // for marquee selection).
  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  const planetSystemById = new Map<PlanetId, string>();
  for (const p of planets) planetSystemById.set(p.id, p.systemId);

  // System positions for the path-cost weighting (`findPath` → multi-hop).
  const systemPositions = new Map<string, Vec2>();
  for (const p of planets) systemPositions.set(p.systemId, p.position);

  // Adjacency: for each system, the set of system ids it has a
  // lane to. `Set<string>` is keyed by `systemId` (never iterated
  // for sim decisions — only `Set.has` lookups / deterministic path
  // search), so the iteration order constraint of the determinism
  // contract is not in play here.
  const adjacency = buildSystemAdjacency(hyperlanes);

  // (systemId → set of factions engaged in an active encounter at that
  // system). Lookup-only; iteration order does not influence sim
  // decisions, so the determinism contract is satisfied.
  const engagedAtSystem = buildEngagedFactionsBySystem(encounters);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'route-fleet') continue;
    const factionId = issued.factionId;
    const payload = issued.command.payload;
    fanOutRoute(
      payload,
      factionId,
      fleetsById,
      planetSystemById,
      adjacency,
      systemPositions,
      engagedAtSystem,
      trace,
      () => {
        mutated = true;
      },
    );
  }

  return {
    fleets: mutated ? sortedById([...fleetsById.values()]) : fleets,
    trace,
  };
}

function fanOutRoute(
  payload: RouteFleetCommandPayload,
  factionId: string,
  fleetsById: Map<FleetId, Fleet>,
  planetSystemById: Map<PlanetId, string>,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  systemPositions: ReadonlyMap<string, Vec2>,
  engagedAtSystem: ReadonlyMap<string, ReadonlySet<FactionId>>,
  trace: CommandTraceEntry[],
  markMutated: () => void,
): void {
  // Defensive payload validation. The wire encoder doesn't enforce
  // length; an empty fleetIds list reaches us as a malformed command.
  // No fan-out, a single trace entry: the whole batch is one command
  // from the player.
  if (payload.fleetIds.length === 0) {
    trace.push({
      factionId,
      type: 'route-fleet',
      outcome: 'no-op',
      reason: 'invalid-payload',
    });
    return;
  }

  // Resolve the destination's system once. A missing destination
  // planet fails every fan-out fleet with the same reason — one no-op
  // per fleet keeps the trace per fleet, like every other route result.
  const destSystemId = planetSystemById.get(payload.destinationPlanetId);

  for (const fleetId of payload.fleetIds) {
    const fleet = fleetsById.get(fleetId);
    if (fleet === undefined) {
      trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'fleet-not-found' });
      continue;
    }
    if (fleet.ownerFactionId !== factionId) {
      trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'not-owner' });
      continue;
    }
    if (destSystemId === undefined) {
      trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
      continue;
    }

    if (fleet.location.kind === 'docked') {
      const sourceSystemId = fleet.location.systemId;
      // A docked fleet engaged in a battle at its own system cannot be
      // extracted by routing away (fleets.md).
      const engagedFactions = engagedAtSystem.get(sourceSystemId);
      if (engagedFactions !== undefined && engagedFactions.has(fleet.ownerFactionId)) {
        trace.push({
          factionId,
          type: 'route-fleet',
          outcome: 'no-op',
          reason: 'battle-in-progress',
        });
        continue;
      }
      // Shortest-time path from the docked system. `null` ⇒ unreachable or
      // routing-to-self ⇒ no-hyperlane no-op.
      const launched = launchFromSystem(
        fleet,
        sourceSystemId,
        destSystemId,
        adjacency,
        systemPositions,
      );
      if (launched === null) {
        trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
        continue;
      }
      fleetsById.set(fleetId, launched);
      trace.push({ factionId, type: 'route-fleet', outcome: 'applied' });
      markMutated();
      continue;
    }

    // Progress-0 in-transit re-route. The fleet launched but hasn't moved
    // (`transitProgress === 0`), so it is physically still at `fromSystemId` —
    // re-plan the whole path from there, reconsidering the first leg, exactly
    // like a docked fleet. (Common when ordered while paused.)
    if (fleet.location.transitProgress === 0) {
      const sourceSystemId = fleet.location.fromSystemId;
      // Physically present at fromSystemId, so the same battle anti-extraction
      // guard as the docked case applies (fleets.md).
      const engagedFactions = engagedAtSystem.get(sourceSystemId);
      if (engagedFactions !== undefined && engagedFactions.has(fleet.ownerFactionId)) {
        trace.push({
          factionId,
          type: 'route-fleet',
          outcome: 'no-op',
          reason: 'battle-in-progress',
        });
        continue;
      }
      const relaunched = launchFromSystem(
        fleet,
        sourceSystemId,
        destSystemId,
        adjacency,
        systemPositions,
      );
      if (relaunched === null) {
        trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
        continue;
      }
      // Re-planning to the same heading + remaining hops is a logical no-op;
      // keep the fleets array referentially stable so the per-tick hash does
      // not move (mirrors the routesEqual guard in the `> 0` branch).
      if (
        relaunched.location.kind === 'transit' &&
        relaunched.location.toSystemId === fleet.location.toSystemId &&
        routesEqual(fleet.route, relaunched.route ?? [])
      ) {
        trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
        continue;
      }
      fleetsById.set(fleetId, relaunched);
      trace.push({ factionId, type: 'route-fleet', outcome: 'applied' });
      markMutated();
      continue;
    }

    // In-transit re-route (already departed, `transitProgress > 0`). The new
    // path begins from the system the fleet is approaching; the current leg is
    // never cancelled. Routing to that very system clears the remaining route
    // (the fleet finishes its leg and stops).
    const approaching = fleet.location.toSystemId;
    const newRoute =
      destSystemId === approaching
        ? []
        : findPath(approaching, destSystemId, adjacency, systemPositions);
    if (destSystemId !== approaching && newRoute.length === 0) {
      // Unreachable from the approached system.
      trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
      continue;
    }
    if (routesEqual(fleet.route, newRoute)) {
      // No state change (e.g. re-routing to where it is already headed with
      // no pending hops). Silent no-op keeps the fleets array reference
      // stable for the empty-effect case.
      trace.push({ factionId, type: 'route-fleet', outcome: 'no-op', reason: 'no-hyperlane' });
      continue;
    }
    fleetsById.set(fleetId, {
      ...fleet,
      route: newRoute.length > 0 ? newRoute : undefined,
    });
    trace.push({ factionId, type: 'route-fleet', outcome: 'applied' });
    markMutated();
  }
}

/**
 * Re-plan `fleet` to launch its first leg from `currentSystemId` toward
 * `destSystemId` over the lane graph. Returns the updated fleet
 * (`location = transit{from: currentSystemId, to: firstHop, progress: 0}`,
 * `route = remaining hops`), or `null` when no path exists (unreachable, or
 * routing to `currentSystemId` itself) — the caller emits the `no-hyperlane`
 * no-op. Shared by the docked-launch and progress-0 re-route branches: both
 * compute a full path from a system the fleet is physically sitting in.
 */
function launchFromSystem(
  fleet: Fleet,
  currentSystemId: string,
  destSystemId: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  systemPositions: ReadonlyMap<string, Vec2>,
): Fleet | null {
  const path = findPath(currentSystemId, destSystemId, adjacency, systemPositions);
  if (path.length === 0) return null;
  const rest = path.slice(1);
  return {
    ...fleet,
    location: {
      kind: 'transit',
      fromSystemId: currentSystemId,
      toSystemId: path[0]!,
      transitProgress: 0,
    },
    route: rest.length > 0 ? rest : undefined,
  };
}

function routesEqual(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const left = a ?? [];
  if (left.length !== b.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== b[i]) return false;
  }
  return true;
}

function buildEngagedFactionsBySystem(
  encounters: readonly Encounter[],
): ReadonlyMap<string, ReadonlySet<FactionId>> {
  const m = new Map<string, Set<FactionId>>();
  for (const enc of encounters) {
    let bucket = m.get(enc.systemId);
    if (bucket === undefined) {
      bucket = new Set<FactionId>();
      m.set(enc.systemId, bucket);
    }
    for (const f of enc.participants) bucket.add(f);
  }
  return m;
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
