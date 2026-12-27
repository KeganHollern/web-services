// `merge-fleets` reducer.
//
// Per docs/fleets.md: collapses every fleet in `fleetIds` into one. The
// result fleet keeps the lowest id of the set (sorted ascending),
// inherits its location and owner, and contains the union of every input
// fleet's ships in `id`-sorted ascending order. The other input fleets
// are removed from `GalaxyState.fleets`.
//
// Validations (in order, per fleets.md):
//   1. `fleetIds` resolves to fewer than 2 distinct ids → no-op.
//      Distinct-id check is via Set vs array length so a payload with
//      duplicates collapses to the same outcome as a too-short list
//      (nothing to merge).
//   2. Any referenced fleet not present in `fleets` → no-op.
//   3. Any referenced fleet not owned by the issuing faction → no-op
//      (galaxy-commands.md — ownership is the only authority model).
//   4. Any referenced fleet not `{ kind: 'docked' }` → no-op (mid-transit
//      composition is forbidden, fleets.md).
//   5. Not every referenced fleet shares the same owner → no-op.
//   6. Not every referenced fleet docked at the same `systemId` → no-op.
//
// **Determinism**: pure function. Returns the input `fleets` array by
// reference when no command applied (the common case on empty / all-
// no-op tick). When a merge applies, the returned `fleets` array is
// sorted ascending by id, the survivor's `ships` is sorted ascending
// by id (the union iteration walks each absorbed fleet in input order
// then re-sorts, so the output is deterministic regardless of which
// callsite supplied which order).

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type {
  CommandTraceEntry,
  IssuedGalaxyCommand,
  MergeFleetsCommandPayload,
} from '../commands';

export type ApplyMergeFleetsCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `merge-fleets` command in `commands` to `fleets`, in
 * input order (the Scheduler has already flattened in `(peerId asc,
 * cmd-idx asc)` per galaxy-commands.md). Pure: does not mutate `fleets`
 * or its elements. Returns the input array by reference when no command
 * mutated the fleet set.
 */
export function applyMergeFleetsCommands(
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyMergeFleetsCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'merge-fleets') continue;
    const result = applyOne(issued.factionId, issued.command.payload, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'merge-fleets',
      outcome: result.outcome,
      ...(result.outcome === 'no-op' ? { reason: result.reason } : {}),
    });
  }

  return {
    fleets: mutated ? sortedById([...fleetsById.values()]) : fleets,
    trace,
  };
}

type ApplyOneResult =
  | { readonly outcome: 'applied' }
  | { readonly outcome: 'no-op'; readonly reason: string };

function applyOne(
  factionId: string,
  payload: MergeFleetsCommandPayload,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  const distinctIds = new Set(payload.fleetIds);
  if (distinctIds.size < 2) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }

  // Resolve each id and bail early on the first missing fleet.
  const resolved: Fleet[] = [];
  for (const id of distinctIds) {
    const fleet = fleetsById.get(id);
    if (fleet === undefined) {
      return { outcome: 'no-op', reason: 'fleet-not-found' };
    }
    resolved.push(fleet);
  }

  // Ownership / authority check (galaxy-commands.md).
  for (const fleet of resolved) {
    if (fleet.ownerFactionId !== factionId) {
      return { outcome: 'no-op', reason: 'not-owner' };
    }
  }

  // Mid-transit composition is forbidden (fleets.md). Checked before
  // the same-system / same-owner uniformity checks because a transit
  // fleet has no `systemId` to compare; "fleet-not-docked" is the more
  // specific diagnostic.
  for (const fleet of resolved) {
    if (fleet.location.kind !== 'docked') {
      return { outcome: 'no-op', reason: 'fleet-not-docked' };
    }
  }

  // Same-owner uniformity. Ownership-against-the-issuer was already
  // verified above, so this collapses to "every fleet has the same
  // owner as the first" — but a paranoid future case (issuer impersonation,
  // or a v2 hand-off command that transfers ownership mid-tick) would
  // make this a distinct surface, so keep the check.
  const expectedOwner = resolved[0]!.ownerFactionId;
  for (const fleet of resolved) {
    if (fleet.ownerFactionId !== expectedOwner) {
      return { outcome: 'no-op', reason: 'fleets-not-same-owner' };
    }
  }

  // Same-system uniformity. Every fleet is docked at this point; pull
  // the systemId from the first and check the rest match.
  const expectedSystemId = (resolved[0]!.location as { systemId: string }).systemId;
  for (const fleet of resolved) {
    if (fleet.location.kind !== 'docked') {
      // Unreachable — narrowing guard mirrors the loop above for TS.
      return { outcome: 'no-op', reason: 'fleet-not-docked' };
    }
    if (fleet.location.systemId !== expectedSystemId) {
      return { outcome: 'no-op', reason: 'fleets-not-co-located' };
    }
  }

  // Pick survivor — min(id) per fleets.md.
  const survivorId = pickMinId(distinctIds);
  const survivor = fleetsById.get(survivorId)!;

  // Union of every absorbed fleet's ships, in id-sorted ascending order.
  const unionShips: ShipInstance[] = [];
  for (const fleet of resolved) {
    for (const ship of fleet.ships) unionShips.push(ship);
  }
  unionShips.sort(compareById);

  // Apply: survivor takes the union; the other input fleets are removed.
  fleetsById.set(survivor.id, {
    ...survivor,
    ships: unionShips,
  });
  for (const fleet of resolved) {
    if (fleet.id === survivor.id) continue;
    fleetsById.delete(fleet.id);
  }

  return { outcome: 'applied' };
}

function pickMinId(ids: ReadonlySet<FleetId>): FleetId {
  let min: FleetId | null = null;
  for (const id of ids) {
    if (min === null || id < min) min = id;
  }
  return min!;
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort(compareById);
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
