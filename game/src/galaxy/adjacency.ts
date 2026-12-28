// Lane adjacency — `systemId → set of systems one lane away`.
//
// Extracted from `reducers/route.ts` so the route reducer and the
// presentation-side fog-of-war derivation (`visibility.ts`) build the same
// undirected adjacency from a `GalaxyState`'s lanes rather than each
// carrying its own copy.
//
// Determinism: the returned map is keyed by `systemId` and only ever consumed
// via `Set.has` lookups — never iterated for a sim decision — so the
// iteration-order clause of the determinism contract is not in play. Pure: no
// wall-clock, no `Math.random`.

import type { GalaxyState } from '@core/types';

/**
 * Build the undirected system adjacency map from a lane list. Lane
 * endpoints are stored canonical (a < b); both directions are added explicitly
 * because adjacency is undirected (fleets.md).
 */
export function buildSystemAdjacency(
  hyperlanes: GalaxyState['hyperlanes'],
): ReadonlyMap<string, ReadonlySet<string>> {
  const adj = new Map<string, Set<string>>();
  for (const lane of hyperlanes) {
    addNeighbour(adj, lane.endpointASystemId, lane.endpointBSystemId);
    addNeighbour(adj, lane.endpointBSystemId, lane.endpointASystemId);
  }
  return adj;
}

function addNeighbour(adj: Map<string, Set<string>>, src: string, dst: string): void {
  let bucket = adj.get(src);
  if (bucket === undefined) {
    bucket = new Set();
    adj.set(src, bucket);
  }
  bucket.add(dst);
}
