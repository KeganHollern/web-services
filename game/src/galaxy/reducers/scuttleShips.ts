// `scuttle-ships` reducer — partial fleet self-destruct. Companion to
// `scuttle-fleet`: removes a named subset of ships from a single fleet,
// keeping the rest of the fleet intact. Same economic-recovery
// motivation as the full-fleet variant (`scuttleFleet.ts` header) — a
// player can shed a single destroyer (25 credits/sec maintenance) out
// of a fleet without losing every escort.
//
// Validations (in order, mirroring `splitFleet` / `transferShips` for
// consistency):
//   1. Source fleet exists in `fleetsById`. Unknown id → no-op
//      (`'fleet-not-found'`).
//   2. Source fleet owned by the issuing faction (galaxy-commands.md).
//      Otherwise → no-op (`'not-owner'`).
//   3. `shipIds` is non-empty. Otherwise → no-op (`'invalid-payload'`).
//   4. `shipIds` has no duplicates. Otherwise → no-op
//      (`'invalid-payload'`). Mirrors the split-fleet / transfer-ships
//      duplicate guard so partial removal doesn't happen on a malformed
//      payload.
//   5. Every ship named in `shipIds` is currently in the source fleet's
//      `ships`. Otherwise → no-op (`'ship-not-in-fleet'`), with no
//      partial removal.
//
// **No transit-state restriction in v1.** Mirror of scuttle-fleet —
// mid-lane scuttle is allowed; the player can shed ships during transit
// to recover from upkeep pressure.
//
// **Empty-source removal** (fleets.md empty-fleet invariant): scuttling
// every ship in the fleet removes the fleet from `GalaxyState.fleets`
// in the same step. transfer-ships does the same. Preferring
// scuttle-fleet for a whole fleet is a UI affordance, not a reducer
// invariant.
//
// **Determinism**: pure function. Returns the input `fleets` array by
// reference when no command applied. When a scuttle applies, the
// surviving source fleet's `ships` array preserves its original
// order (already id-sorted by the fleets.md invariant), and the
// returned `fleets` array is sorted ascending by id.

import type { Fleet, FleetId, ShipInstance, ShipInstanceId } from '@core/types';

import type {
  CommandTraceEntry,
  IssuedGalaxyCommand,
  ScuttleShipsCommandPayload,
} from '../commands';

export type ApplyScuttleShipsCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `scuttle-ships` command in `commands` to `fleets`, in
 * input order. Pure: does not mutate `fleets` or its elements. Returns
 * the input array by reference when no command mutated the fleet set.
 */
export function applyScuttleShipsCommands(
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyScuttleShipsCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'scuttle-ships') continue;
    const result = applyOne(issued.factionId, issued.command.payload, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'scuttle-ships',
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
  payload: ScuttleShipsCommandPayload,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  const source = fleetsById.get(payload.fleetId);
  if (source === undefined) {
    return { outcome: 'no-op', reason: 'fleet-not-found' };
  }
  if (source.ownerFactionId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  if (payload.shipIds.length === 0) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }
  const shipIdSet = new Set<ShipInstanceId>(payload.shipIds);
  if (shipIdSet.size !== payload.shipIds.length) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }

  // Partition the source's ships: kept survive, removed are dropped.
  // Mirror of the split-fleet / transfer-ships partition pattern —
  // single pass over the source's ship list, deterministic regardless
  // of `shipIds` order.
  const remainder: ShipInstance[] = [];
  let removedCount = 0;
  for (const ship of source.ships) {
    if (shipIdSet.has(ship.id)) removedCount += 1;
    else remainder.push(ship);
  }
  if (removedCount !== payload.shipIds.length) {
    // At least one named id was not in the source's `ships`.
    return { outcome: 'no-op', reason: 'ship-not-in-fleet' };
  }

  if (remainder.length === 0) {
    // Empty-fleet invariant (fleets.md) — scuttling every ship removes
    // the fleet too. Equivalent to a scuttle-fleet on the same fleet;
    // the UI prefers scuttle-fleet for the whole-fleet case, but the
    // reducer handles either path safely.
    fleetsById.delete(source.id);
  } else {
    fleetsById.set(source.id, {
      ...source,
      ships: remainder,
    });
  }

  return { outcome: 'applied' };
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
