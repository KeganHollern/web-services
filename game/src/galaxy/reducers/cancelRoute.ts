// `cancel-route` reducer.
//
// Per docs/galaxy-commands.md: for each fleet id in `fleetIds`, if
// `location.kind === 'transit'`, **reverse the route**. The fleet
// retraces its arc back to the source system at the same speed, taking
// the same remaining sim time it had already travelled forward. We
// achieve this by swapping `fromSystemId` ↔ `toSystemId` and setting
// `transitProgress = duration - transitProgress` (the integer-tick
// mirror of "progress = 1 - currentProgress"). The fleet stays in
// transit; arrival at the original source fires through the normal
// `advanceFleetTransit` path when progress reaches the (symmetric)
// duration. No new `FleetLocation` kind, no wall-clock reads, no
// snap-to-source jump.
//
// Fan-out is N independent operations matching the route reducer:
//   - Fleet not found → no-op that fleet.
//   - Fleet not owned by issuing faction → no-op that fleet.
//   - Fleet is docked (not in transit) → no-op that fleet (silent;
//     the UI's "Cancel route" button is disabled when no selected
//     fleet is in transit, but the reducer doubles up for safety).
//
// **Determinism**: pure function of `(fleets, planets, commands)`.
// `transitDurationTicks` is the same integer-output function the tick
// reducer uses for arrival detection, so the reversed transit hits
// `progress >= duration` on the symmetric tick. Returns the input
// `fleets` array by reference when no fleet's location changed.

import type { Fleet, FleetId, GalaxyState, Vec2 } from '@core/types';

import type {
  CancelRouteCommandPayload,
  CommandTraceEntry,
  IssuedGalaxyCommand,
} from '../commands';
import { transitDurationTicks } from '../tick';

export type ApplyCancelRouteCommandsResult = {
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `cancel-route` command in `commands` to `fleets`, in
 * input order. Pure: does not mutate `fleets`, `planets`, or any
 * element. Returns the input `fleets` array by reference when no
 * command moved any fleet.
 *
 * `planets` is a read-only input from the same `GalaxyState`; used
 * only to look up system positions for the symmetric per-route
 * duration that mirrors `transitProgress`.
 */
export function applyCancelRouteCommands(
  fleets: readonly Fleet[],
  planets: GalaxyState['planets'],
  commands: readonly IssuedGalaxyCommand[],
): ApplyCancelRouteCommandsResult {
  if (commands.length === 0) {
    return { fleets, trace: [] };
  }

  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  const systemPositions = new Map<string, Vec2>();
  for (const p of planets) systemPositions.set(p.systemId, p.position);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'cancel-route') continue;
    fanOutCancelRoute(
      issued.command.payload,
      issued.factionId,
      fleetsById,
      systemPositions,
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

function fanOutCancelRoute(
  payload: CancelRouteCommandPayload,
  factionId: string,
  fleetsById: Map<FleetId, Fleet>,
  systemPositions: ReadonlyMap<string, Vec2>,
  trace: CommandTraceEntry[],
  markMutated: () => void,
): void {
  if (payload.fleetIds.length === 0) {
    trace.push({
      factionId,
      type: 'cancel-route',
      outcome: 'no-op',
      reason: 'invalid-payload',
    });
    return;
  }

  for (const fleetId of payload.fleetIds) {
    const fleet = fleetsById.get(fleetId);
    if (fleet === undefined) {
      trace.push({
        factionId,
        type: 'cancel-route',
        outcome: 'no-op',
        reason: 'fleet-not-found',
      });
      continue;
    }
    if (fleet.ownerFactionId !== factionId) {
      trace.push({
        factionId,
        type: 'cancel-route',
        outcome: 'no-op',
        reason: 'not-owner',
      });
      continue;
    }
    if (fleet.location.kind !== 'transit') {
      trace.push({
        factionId,
        type: 'cancel-route',
        outcome: 'no-op',
        reason: 'fleet-not-in-transit',
      });
      continue;
    }
    // Reverse direction: swap endpoints and mirror progress. The
    // per-route duration is symmetric in (from, to), so D - P measured
    // against the swapped pair lands the fleet back at the original
    // source after exactly P forward-ticks worth of return travel
    // through the normal `advanceFleetTransit` path.
    const duration = transitDurationTicks(
      systemPositions.get(fleet.location.fromSystemId),
      systemPositions.get(fleet.location.toSystemId),
    );
    fleetsById.set(fleetId, {
      ...fleet,
      location: {
        kind: 'transit',
        fromSystemId: fleet.location.toSystemId,
        toSystemId: fleet.location.fromSystemId,
        transitProgress: duration - fleet.location.transitProgress,
      },
      // Aborting the journey: drop any remaining multi-hop waypoints so the
      // fleet returns to the leg's origin and stops there rather than
      // resuming a route it was pulled off of.
      route: undefined,
    });
    trace.push({ factionId, type: 'cancel-route', outcome: 'applied' });
    markMutated();
  }
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
