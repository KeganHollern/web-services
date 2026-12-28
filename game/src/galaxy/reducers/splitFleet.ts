// `split-fleet` reducer (docs/fleets.md, Splitting, merging, moving
// ships).
//
// Per docs/fleets.md: removes `takeShipIds` from the source fleet
// `fleetId` and creates a new fleet with id `newFleetId`, owner =
// source owner, location = source location (necessarily `{ kind:
// 'docked', systemId }` per fleets.md — mid-transit splits are
// forbidden), `ships` = the removed ships (in `id`-sorted ascending
// order to keep the determinism contract). The source keeps the
// remainder, also `id`-sorted.
//
// Validations (in order, per fleets.md):
//   1. Source fleet exists.
//   2. Source fleet owned by the issuing faction (galaxy-commands.md —
//      ownership is the only authority model).
//   3. Source fleet is `{ kind: 'docked' }` — mid-transit splits are
//      forbidden. So when one player routes a fleet and the other
//      splits it in the same tick, the later split no-ops on every
//      peer.
//   4. `takeShipIds` is non-empty, has no duplicates, and every named
//      ship is currently in the source fleet's `ships`.
//   5. `takeShipIds.length !== source.ships.length` — taking everything
//      is a rename, not a split.
//   6. `newFleetId` is not already in `fleetsById` — pre-allocated
//      collision is a session-layer bug; the reducer no-ops with a
//      `'fleet-id-collision'` trace entry rather than overwriting.
//
// **Determinism**: pure function. Returns the input `fleets` array by
// reference when no command applied (the common case on empty /
// all-no-op tick). When a split applies, the returned `fleets` array is
// sorted ascending by id, the new fleet's `ships` is sorted ascending
// by id, and the source's `ships` remainder preserves its original
// order (already id-sorted by the fleets.md invariant).

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { CommandTraceEntry, IssuedGalaxyCommand, SplitFleetCommandPayload } from '../commands';

export type ApplySplitFleetCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `split-fleet` command in `commands` to `fleets`, in input
 * order (the Scheduler has already flattened in `(peerId asc, cmd-idx
 * asc)` per galaxy-commands.md). Pure: does not mutate `fleets` or its
 * elements. Returns the input array by reference when no command
 * mutated the fleet set.
 */
export function applySplitFleetCommands(
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplySplitFleetCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'split-fleet') continue;
    const result = applyOne(issued.factionId, issued.command.payload, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'split-fleet',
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
  payload: SplitFleetCommandPayload,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  const source = fleetsById.get(payload.fleetId);
  if (source === undefined) {
    return { outcome: 'no-op', reason: 'fleet-not-found' };
  }
  if (source.ownerFactionId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  // Mid-transit splits are forbidden (fleets.md). This makes the race
  // of a route and a split on the same fleet deterministic — once an
  // earlier command in the flattened list routes the fleet, this check
  // fails for any subsequent split against the same fleet in the same
  // tick.
  if (source.location.kind !== 'docked') {
    return { outcome: 'no-op', reason: 'fleet-not-docked' };
  }
  if (payload.takeShipIds.length === 0) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }
  // Duplicate-id check via Set vs array length — cheap and avoids
  // partial removal from the source on a malformed payload.
  const takeIdSet = new Set(payload.takeShipIds);
  if (takeIdSet.size !== payload.takeShipIds.length) {
    return { outcome: 'no-op', reason: 'invalid-payload' };
  }

  // Every named ship must currently be in the source fleet. We resolve
  // ship objects by walking the source's ships once — keeps the
  // partition deterministic regardless of `takeShipIds` order. This
  // check runs BEFORE the takes-all rule below so a malformed list
  // (e.g. ['real-ship', 'ghost']) reports the more-specific
  // 'ship-not-in-fleet' rather than 'split-takes-all' on a coincidental
  // length match.
  const taken: ShipInstance[] = [];
  const remainder: ShipInstance[] = [];
  for (const ship of source.ships) {
    if (takeIdSet.has(ship.id)) taken.push(ship);
    else remainder.push(ship);
  }
  if (taken.length !== payload.takeShipIds.length) {
    // At least one named id was not in the source's `ships`.
    return { outcome: 'no-op', reason: 'ship-not-in-fleet' };
  }
  // Taking everything is a rename, not a split (fleets.md).
  if (taken.length === source.ships.length) {
    return { outcome: 'no-op', reason: 'split-takes-all' };
  }

  // Pre-allocated id collision. v1 producers mint `newFleetId` at
  // submit time and never reuse one, but a buggy / forked client could
  // submit a payload that collides with an existing fleet — silently
  // overwriting another fleet would be a determinism bomb, so we
  // no-op with a trace entry instead.
  if (fleetsById.has(payload.newFleetId)) {
    return { outcome: 'no-op', reason: 'fleet-id-collision' };
  }

  const sourceSystemId = source.location.systemId;
  fleetsById.set(source.id, {
    ...source,
    ships: remainder,
  });
  fleetsById.set(payload.newFleetId, {
    id: payload.newFleetId,
    ownerFactionId: source.ownerFactionId,
    location: { kind: 'docked', systemId: sourceSystemId },
    // Sort ascending — `fleets.md` invariant.
    ships: [...taken].sort(compareById),
  });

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
