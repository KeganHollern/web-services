// Galaxy build-queue reducer.
//
// Owns the ENQUEUE and CANCEL halves of the build-queue lifecycle per
// economy.md. The PROGRESS and COMPLETE halves live in `tick.ts`'s
// `advancePlanetBuildQueue` because they run unconditionally each tick
// alongside fleet transit; this module only kicks in when a per-tick
// command packet contains `queue-build` or `cancel-build`.
//
// Lifecycle stages:
//   - **Enqueue** (`queue-build`): validate `Planet.ownerId === issuer`;
//     compute `cost = costFor(shipClass) * quantity`; if `faction.credits
//     < cost`, no-op the *whole* command (no partial enqueue); else
//     `faction.credits -= cost` and append `quantity` fresh `BuildOrder`
//     records using the pre-allocated `newOrderIds[]` in order. One
//     `build.queued` event is emitted per appended order.
//   - **Cancel** (`cancel-build`): locate the order by `id` (NOT by queue
//     index per galaxy-commands.md — same-tick races against an append
//     would shift indices). A cancel of the **head** (queue index
//     0) silently no-ops — committed credits are spent and the ship is
//     under construction. A waiting order (index ≥ 1) refunds
//     `creditsPaid` in full.
//   - **Capture**: handled by `applyCaptureStep` in `capture.ts`; this
//     module is not involved. Queue clears in full with NO refund on any
//     `Planet.ownerId` transition.
//
// **Per-tick reducer ordering**: commands arrive pre-ordered by the
// Scheduler in `(peerId asc, command-index-within-packet asc)`. Worked
// example C from the doc: peer A's `queue-build` runs first → order O17
// appended → peer B's `cancel-build { O17 }` runs next → if O17 is now at
// queue index ≥ 1 it refunds; if O17 is the head (queue was empty before
// A's append) the cancel no-ops because the head is non-cancellable.
// Either way the outcome is deterministic.
//
// **Determinism** (determinism.md):
//   - Integer arithmetic only (`faction.credits` ± integer cost).
//   - The `quantity` expansion walks `newOrderIds[]` in payload order;
//     no sort, no shuffling. The Scheduler-flattened command list is the
//     authority on order, not this reducer.
//   - When the input planets / factions are unchanged this reducer
//     returns the same array references, so the per-tick state hash
//     stays stable on long stretches with no commands.

import { buildCostForPlanet, buildTicksForPlanet } from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { BuildOrder, Faction, FactionId, Planet, PlanetId, ShipClassId } from '@core/types';

import type {
  CancelBuildCommandPayload,
  CommandTraceEntry,
  IssuedGalaxyCommand,
  QueueBuildCommandPayload,
} from './commands';

/**
 * One `build.queued` event per appended `BuildOrder` — one click on
 * "Build 5 frigates" emits 5 events, matching audio.md. The host fans
 * these onto `audioBus` after the tick commits; the reducer never
 * touches the audio bus directly so it stays render-side-free.
 */
export type BuildQueuedEvent = {
  readonly planetId: PlanetId;
  readonly shipClass: ShipClassId;
};

export type ApplyBuildCommandsResult = {
  readonly factions: readonly Faction[];
  readonly planets: readonly Planet[];
  readonly queuedEvents: readonly BuildQueuedEvent[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `queue-build` / `cancel-build` command in `commands` to the
 * (factions, planets) snapshot, in the input order (which the Scheduler
 * has already flattened in `(peerId asc, cmd-idx asc)` per
 * galaxy-commands.md).
 *
 * Pure: does not mutate `factions`, `planets`, or any element. Returns
 * fresh arrays only when something changed; otherwise the input arrays
 * pass through by reference so the per-tick state hash is stable across
 * empty-command ticks (the common case).
 *
 * `currentTick` is stamped into `BuildOrder.enqueuedAtTick` for replay
 * diagnostics (economy.md type shapes); it is not read for any
 * sim-affecting decision.
 */
export function applyBuildCommands(
  factions: readonly Faction[],
  planets: readonly Planet[],
  commands: readonly IssuedGalaxyCommand[],
  currentTick: number,
): ApplyBuildCommandsResult {
  if (commands.length === 0) {
    return {
      factions,
      planets,
      queuedEvents: [],
      trace: [],
    };
  }

  // Mutable working maps keyed by id for O(1) lookup-and-replace as we
  // walk the command list. The maps are seeded from the input arrays and
  // re-emitted as sorted arrays at the end. Any keys we never touch keep
  // their original object reference so reference equality survives the
  // pass-through case.
  const factionsById = new Map<FactionId, Faction>();
  for (const f of factions) factionsById.set(f.id, f);
  const planetsById = new Map<PlanetId, Planet>();
  for (const p of planets) planetsById.set(p.id, p);

  let factionsMutated = false;
  let planetsMutated = false;
  const queuedEvents: BuildQueuedEvent[] = [];
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    const { factionId, command } = issued;
    if (command.type === 'queue-build') {
      const result = applyQueueBuild(
        factionId,
        command.payload,
        factionsById,
        planetsById,
        currentTick,
      );
      if (result.outcome === 'applied') {
        factionsMutated = true;
        planetsMutated = true;
        for (const e of result.events) queuedEvents.push(e);
      }
      trace.push({
        factionId,
        type: 'queue-build',
        outcome: result.outcome,
        ...(result.outcome === 'no-op' ? { reason: result.reason } : {}),
      });
    } else if (command.type === 'cancel-build') {
      const result = applyCancelBuild(factionId, command.payload, factionsById, planetsById);
      if (result.outcome === 'applied') {
        factionsMutated = true;
        planetsMutated = true;
      }
      trace.push({
        factionId,
        type: 'cancel-build',
        outcome: result.outcome,
        ...(result.outcome === 'no-op' ? { reason: result.reason } : {}),
      });
    }
  }

  return {
    factions: factionsMutated ? sortedById([...factionsById.values()]) : factions,
    planets: planetsMutated ? sortedById([...planetsById.values()]) : planets,
    queuedEvents,
    trace,
  };
}

// -----------------------------------------------------------------------------
// queue-build
// -----------------------------------------------------------------------------

type QueueBuildResult =
  | { readonly outcome: 'applied'; readonly events: readonly BuildQueuedEvent[] }
  | { readonly outcome: 'no-op'; readonly reason: string };

function applyQueueBuild(
  factionId: FactionId,
  payload: QueueBuildCommandPayload,
  factionsById: Map<FactionId, Faction>,
  planetsById: Map<PlanetId, Planet>,
  currentTick: number,
): QueueBuildResult {
  const planet = planetsById.get(payload.planetId);
  if (planet === undefined) {
    return { outcome: 'no-op', reason: 'planet-not-found' };
  }
  // Ownership check (galaxy-commands.md): only the planet's owner can
  // queue builds on it. Decapture half-step (`ownerId === null`) also
  // fails this check — production is gated on owned-by-issuer state, no
  // "no-man's-land queue" carve-out.
  if (planet.ownerId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  if (
    !Number.isInteger(payload.quantity) ||
    payload.quantity < 1 ||
    payload.newOrderIds.length !== payload.quantity
  ) {
    return { outcome: 'no-op', reason: 'invalid-quantity' };
  }

  const faction = factionsById.get(factionId);
  if (faction === undefined) {
    // Defensive: a peer claiming an unknown factionId is a session-layer
    // bug. The reducer no-ops and the trace surfaces the diagnostic.
    return { outcome: 'no-op', reason: 'not-owner' };
  }

  // Cost and build time both fold in this planet's modifiers (e.g. `foundry`
  // cheapens, `shipyard` speeds up). Resolved once at enqueue; the discounted
  // cost is stored on each order's `creditsPaid` so cancel-refund returns it.
  const perOrderCost = buildCostForPlanet(planet, payload.shipTemplateId);
  const totalCost = perOrderCost * payload.quantity;
  // Insufficient credits ⇒ entire command no-ops. No partial enqueue.
  if (faction.credits < totalCost) {
    return { outcome: 'no-op', reason: 'insufficient-credits' };
  }

  const ticksRemaining = buildTicksForPlanet(planet, payload.shipTemplateId, SIM_TICK_HZ);
  const newOrders: BuildOrder[] = payload.newOrderIds.map((id) => ({
    id,
    shipClass: payload.shipTemplateId,
    creditsPaid: perOrderCost,
    ticksRemaining,
    enqueuedAtTick: currentTick,
  }));

  factionsById.set(factionId, {
    ...faction,
    credits: faction.credits - totalCost,
  });
  planetsById.set(planet.id, {
    ...planet,
    production: {
      queue: [...planet.production.queue, ...newOrders],
    },
  });

  const events: BuildQueuedEvent[] = newOrders.map(() => ({
    planetId: planet.id,
    shipClass: payload.shipTemplateId,
  }));
  return { outcome: 'applied', events };
}

// -----------------------------------------------------------------------------
// cancel-build
// -----------------------------------------------------------------------------

type CancelBuildResult =
  | { readonly outcome: 'applied' }
  | { readonly outcome: 'no-op'; readonly reason: string };

function applyCancelBuild(
  factionId: FactionId,
  payload: CancelBuildCommandPayload,
  factionsById: Map<FactionId, Faction>,
  planetsById: Map<PlanetId, Planet>,
): CancelBuildResult {
  const planet = planetsById.get(payload.planetId);
  if (planet === undefined) {
    return { outcome: 'no-op', reason: 'planet-not-found' };
  }
  if (planet.ownerId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  const faction = factionsById.get(factionId);
  if (faction === undefined) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }

  const queue = planet.production.queue;
  const index = queue.findIndex((o) => o.id === payload.orderId);
  if (index === -1) {
    return { outcome: 'no-op', reason: 'order-not-found' };
  }
  // Head order is non-cancellable per economy.md — the committed credits
  // are being spent and the ship is under construction.
  if (index === 0) {
    return { outcome: 'no-op', reason: 'head-not-cancellable' };
  }

  const cancelled = queue[index]!;
  const newQueue = [...queue.slice(0, index), ...queue.slice(index + 1)];

  factionsById.set(factionId, {
    ...faction,
    credits: faction.credits + cancelled.creditsPaid,
  });
  planetsById.set(planet.id, {
    ...planet,
    production: { queue: newQueue },
  });

  return { outcome: 'applied' };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
