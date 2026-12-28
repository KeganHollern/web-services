// Multi-hop fleet pathfinding over the lane graph.
//
// `findPath` returns the ordered sequence of system hops a fleet must dock at
// to travel from one system to another, EXCLUDING the start system. It is the
// authoritative path source for the route reducer (`reducers/route.ts`) AND the
// optimistic reachability filter in the input handler
// (`input/galaxyHandlers.ts`); both call this same pure function over the same
// graph, so every peer derives an identical path from identical galaxy state.
//
// Cost metric: lexicographic (hop count, travel time) — FEWEST HOPS first,
// summed `transitDurationTicks` as the tie-break among equal-hop routes.
// Every intermediate hop docks the fleet at that system, and docking in a
// hostile system triggers an encounter — so a "faster" two-hop shortcut past
// a long direct lane could drag a fleet into a battle the player never chose.
// Minimizing hops makes the route match what the player pointed at: adjacent
// systems ALWAYS take their direct lane, and longer routes detour only when
// the graph forces it. Among routes with the same hop count, shortest travel
// time picks the one a player would call "the fast way".
//
// Determinism (determinism.md): pure, no wall-clock, no `Math.random`, no
// transcendentals. The graph is small (≈ 40 systems), so this is a plain O(V²)
// Dijkstra that scans for the minimum `(hops, ticks, systemId)` frontier node
// each round — `systemId` is the deterministic tie-break, so two equal-cost
// paths always resolve identically across peers. Lexicographic costs are
// additive and non-negative in both components, so Dijkstra's invariant holds
// unchanged. Tick weights come from `transitDurationTicks`, the same
// integer-output function the tick reducer uses for arrival detection.

import type { Vec2 } from '@core/types';

import { transitDurationTicks } from './tick';

// Lexicographic path cost. `hops` dominates; `ticks` breaks ties.
type PathCost = { readonly hops: number; readonly ticks: number };

function costLess(a: PathCost, b: PathCost): boolean {
  return a.hops < b.hops || (a.hops === b.hops && a.ticks < b.ticks);
}

/**
 * Fewest-hop (then shortest-travel-time) path from `fromSystemId` to
 * `toSystemId` over the undirected lane adjacency graph.
 *
 * Returns the ordered hop list **excluding** the start system (so the last
 * element is `toSystemId`). Returns `[]` when:
 *   - `fromSystemId === toSystemId` (already there — nothing to traverse), or
 *   - no path exists (disconnected components / missing system).
 *
 * `adjacency` is the undirected `systemId → neighbour set` map from
 * `buildSystemAdjacency`; `systemPositions` maps every `systemId` to its 2D
 * galaxy-map position for the travel-time tie-break.
 */
export function findPath(
  fromSystemId: string,
  toSystemId: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  systemPositions: ReadonlyMap<string, Vec2>,
): readonly string[] {
  if (fromSystemId === toSystemId) return [];
  if (!adjacency.has(fromSystemId) || !systemPositions.has(toSystemId)) return [];

  // Dijkstra over lexicographic (hops, ticks) costs. `dist`/`prev` keyed by
  // systemId; `visited` is the settled set. Frontier selection is an explicit
  // min-scan (no heap) tie-broken by ascending systemId for cross-peer
  // determinism.
  const dist = new Map<string, PathCost>();
  const prev = new Map<string, string>();
  const visited = new Set<string>();
  dist.set(fromSystemId, { hops: 0, ticks: 0 });

  for (;;) {
    // Pick the unvisited node with the smallest known cost, breaking ties by
    // ascending systemId. Iterating `dist` (insertion order) but selecting by
    // (hops, ticks, id) makes the choice order-independent.
    let current: string | undefined;
    let currentCost: PathCost = { hops: Infinity, ticks: Infinity };
    for (const [systemId, c] of dist) {
      if (visited.has(systemId)) continue;
      if (
        costLess(c, currentCost) ||
        (c.hops === currentCost.hops &&
          c.ticks === currentCost.ticks &&
          (current === undefined || systemId < current))
      ) {
        current = systemId;
        currentCost = c;
      }
    }
    if (current === undefined) break; // frontier exhausted — target unreachable
    if (current === toSystemId) break; // settled the target — done

    visited.add(current);
    const fromPos = systemPositions.get(current);
    const neighbours = adjacency.get(current);
    if (neighbours === undefined) continue;
    for (const next of neighbours) {
      if (visited.has(next)) continue;
      const weight = transitDurationTicks(fromPos, systemPositions.get(next));
      if (!Number.isFinite(weight)) continue; // missing position → impassable
      const candidate: PathCost = {
        hops: currentCost.hops + 1,
        ticks: currentCost.ticks + weight,
      };
      const known = dist.get(next);
      if (known === undefined || costLess(candidate, known)) {
        dist.set(next, candidate);
        prev.set(next, current);
      }
    }
  }

  if (!dist.has(toSystemId)) return [];

  // Reconstruct from target back to source, then reverse. The start system is
  // dropped (it has no `prev` entry), so the result begins at the first hop.
  const reversed: string[] = [];
  let node: string | undefined = toSystemId;
  while (node !== undefined && node !== fromSystemId) {
    reversed.push(node);
    node = prev.get(node);
  }
  if (node !== fromSystemId) return []; // chain broke before reaching source
  reversed.reverse();
  return reversed;
}
