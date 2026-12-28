// `scuttle-fleet` reducer — full-fleet self-destruct. Players use this
// as the recovery path out of an upkeep death-spiral: per-ship
// maintenance (frigate 2/sec, cruiser 8/sec, destroyer 25/sec — see
// `core/balance.ts`) means a player whose economy slips into the red
// would otherwise softlock once bankruptcy kicks in (~10s of negative
// credits, see `galaxy/bankruptcy.ts`). Without a way to delete ships
// there is no recovery; this reducer is that escape hatch.
//
// Validations (in order):
//   1. Source fleet exists in `fleetsById`. Unknown id → no-op
//      (`'fleet-not-found'`).
//   2. Source fleet owned by the issuing faction (galaxy-commands.md).
//      Otherwise → no-op (`'not-owner'`).
//
// **No transit-state restriction in v1.** A scuttled in-transit fleet
// vanishes from the galaxy at the tick boundary the command applies —
// the player can recover from upkeep pressure even while ships are
// mid-lane. The garrison-scuttle case is its own command —
// `scuttle-garrison` — handled by `reducers/scuttleGarrison.ts`.
//
// **Determinism**: pure function. Returns the input `fleets` array by
// reference when no command applied (the common case on empty / all-
// no-op tick). When a scuttle applies, the result is a freshly-built
// sorted-ascending-by-id array (mirror of every other fleet reducer).

import type { Fleet, FleetId } from '@core/types';

import type {
  CommandTraceEntry,
  IssuedGalaxyCommand,
  ScuttleFleetCommandPayload,
} from '../commands';

export type ApplyScuttleFleetCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `scuttle-fleet` command in `commands` to `fleets`, in
 * input order (the Scheduler has already flattened in `(peerId asc,
 * cmd-idx asc)` per galaxy-commands.md). Pure: does not mutate `fleets`
 * or its elements. Returns the input array by reference when no command
 * mutated the fleet set.
 */
export function applyScuttleFleetCommands(
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyScuttleFleetCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'scuttle-fleet') continue;
    const result = applyOne(issued.factionId, issued.command.payload, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'scuttle-fleet',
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
  payload: ScuttleFleetCommandPayload,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  const source = fleetsById.get(payload.fleetId);
  if (source === undefined) {
    return { outcome: 'no-op', reason: 'fleet-not-found' };
  }
  if (source.ownerFactionId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  fleetsById.delete(payload.fleetId);
  return { outcome: 'applied' };
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
