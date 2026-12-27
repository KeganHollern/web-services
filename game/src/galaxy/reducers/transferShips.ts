// `transfer-ships` reducer.
//
// Per docs/fleets.md: moves `shipIds` from `fromFleetId` to
// `toFleetId`. Both fleets retain their ids and locations; only ship
// membership shifts. If `fromFleetId` is left with zero ships, it is
// removed from `GalaxyState.fleets` per the empty-fleet invariant in
// fleets.md.
//
// Validations (in order, per fleets.md):
//   1. `fromFleetId === toFleetId` → no-op (`'transfer-same-fleet'`).
//      Checked first because every later check would still pass on a
//      trivially self-referential payload but the operation has no
//      semantic content; the specific reason makes the trace readable.
//   2. `shipIds` is non-empty. (Empty would be a guaranteed no-op, and
//      the multi-ship duplicate check below relies on a non-empty list
//      to be meaningful.)
//   3. `shipIds` has no duplicates. Checked via Set vs array length —
//      cheap and avoids partial removal from the source on a malformed
//      payload (mirror of split-fleet's duplicate guard).
//   4. Both fleets exist in `fleetsById`. Either missing → no-op
//      (`'fleet-not-found'`).
//   5. Both fleets owned by the issuing faction (galaxy-commands.md).
//      Same-owner uniformity is implied by both fleets being owned by
//      the issuer; no separate `'fleets-not-same-owner'` branch is
//      reachable in v1's authority model.
//   6. Both fleets are `{ kind: 'docked' }` — mid-transit composition
//      is forbidden.
//   7. Both fleets docked at the same `systemId` → otherwise no-op
//      (`'fleets-not-co-located'`).
//   8. Every ship named in `shipIds` is currently in
//      `fromFleet.ships`. Otherwise no-op (`'ship-not-in-fleet'`),
//      with no partial removal.
//
// **Empty-source removal**: unlike split-fleet, transfer is allowed to
// take *every* ship out of the source — the source fleet is simply
// removed in that case. This matches the empty-fleet invariant: a fleet
// without ships is removed from `GalaxyState.fleets` in the same step.
//
// **Determinism**: pure function. Returns the input `fleets` array by
// reference when no command applied (the common case on empty /
// all-no-op tick). When a transfer applies, the returned `fleets` array
// is sorted ascending by id, both fleets' `ships` arrays are sorted
// ascending by id (per fleets.md invariant).

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type {
  CommandTraceEntry,
  IssuedGalaxyCommand,
  TransferShipsCommandPayload,
} from '../commands';

export type ApplyTransferShipsCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `transfer-ships` command in `commands` to `fleets`, in
 * input order (the Scheduler has already flattened in `(peerId asc,
 * cmd-idx asc)` per galaxy-commands.md). Pure: does not mutate `fleets`
 * or its elements. Returns the input array by reference when no command
 * mutated the fleet set.
 */
export function applyTransferShipsCommands(
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyTransferShipsCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'transfer-ships') continue;
    const result = applyOne(issued.factionId, issued.command.payload, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'transfer-ships',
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
  payload: TransferShipsCommandPayload,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  if (payload.fromFleetId === payload.toFleetId) {
    return { outcome: 'no-op', reason: 'transfer-same-fleet' };
  }
  if (payload.shipIds.length === 0) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }
  const shipIdSet = new Set(payload.shipIds);
  if (shipIdSet.size !== payload.shipIds.length) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }

  const from = fleetsById.get(payload.fromFleetId);
  if (from === undefined) {
    return { outcome: 'no-op', reason: 'fleet-not-found' };
  }
  const to = fleetsById.get(payload.toFleetId);
  if (to === undefined) {
    return { outcome: 'no-op', reason: 'fleet-not-found' };
  }

  // Ownership / authority check (galaxy-commands.md). Both fleets must
  // be owned by the issuing faction; this covers a separate same-owner
  // check (`'fleets-not-same-owner'`) — there's no v1 way for two
  // fleets owned by the same non-issuer faction to pass the issuer-owns
  // check and trip a separate uniformity check.
  if (from.ownerFactionId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  if (to.ownerFactionId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }

  // Mid-transit composition is forbidden (fleets.md). Checked before
  // the same-system uniformity check because a transit fleet has no
  // `systemId` to compare; "fleet-not-docked" is the more specific
  // diagnostic.
  if (from.location.kind !== 'docked') {
    return { outcome: 'no-op', reason: 'fleet-not-docked' };
  }
  if (to.location.kind !== 'docked') {
    return { outcome: 'no-op', reason: 'fleet-not-docked' };
  }

  if (from.location.systemId !== to.location.systemId) {
    return { outcome: 'no-op', reason: 'fleets-not-co-located' };
  }

  // Every named ship must currently be in `from.ships`. We resolve
  // ship objects by walking the source's ships once — keeps the
  // partition deterministic regardless of `shipIds` order. Mirror of
  // the split-fleet partition pattern.
  const taken: ShipInstance[] = [];
  const remainder: ShipInstance[] = [];
  for (const ship of from.ships) {
    if (shipIdSet.has(ship.id)) taken.push(ship);
    else remainder.push(ship);
  }
  if (taken.length !== payload.shipIds.length) {
    return { outcome: 'no-op', reason: 'ship-not-in-fleet' };
  }

  // Apply: destination absorbs the union of its existing ships + the
  // taken set (id-sorted). Source either keeps the remainder
  // (id-sorted, already in order from the partition above) or — if the
  // remainder is empty — is removed entirely per the empty-fleet
  // invariant (fleets.md).
  const newToShips = [...to.ships, ...taken].sort(compareById);
  fleetsById.set(to.id, {
    ...to,
    ships: newToShips,
  });
  if (remainder.length === 0) {
    fleetsById.delete(from.id);
  } else {
    fleetsById.set(from.id, {
      ...from,
      ships: remainder,
    });
  }

  return { outcome: 'applied' };
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort(compareById);
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
