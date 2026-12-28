// Unified per-tick command-dispatch walk for the galaxy reducer.
//
// **Where the rule lives.** The Scheduler (`session/scheduler.ts`)
// flattens per-peer command packets into a single `RoutedGalaxyCommand[]`
// using sort key `(peerId asc, command-index-within-packet asc)` per
// galaxy-commands.md. That's the *flatten + sort* half. This module is
// the *galaxy-side dispatch* half: it walks the flattened list once, in
// order, and dispatches each command to its sub-reducer (`buildQueue`,
// `route`, `cancelRoute`, `deployGarrison`, `splitFleet`, …).
// `time-control` is collected and applied at end-of-tick after every
// other command, per galaxy-commands.md.
//
// **Why a single walk instead of per-type batches.** The previous
// implementation in `tick.ts` ran each command type as its own batch
// (build → route → cancel-route → …), which meant cross-type
// races were resolved by *type order* rather than by the documented
// `(peerId, cmd-idx)` rule. A route and a split on the same fleet is the
// canonical observable that requires the strict order — peer A's route at
// idx 0 must run before peer B's split at idx 0 even when they're
// different command types. This module is the seam that makes that
// ordering load-bearing.
//
// **Composition with the rest of `galaxyTick`.** The unified walk only
// covers the *command-driven* mutations. The downstream tick phases —
// fleet-transit advance, build-queue progress, capture step, economy,
// bankruptcy, encounter detection, time-control — run AFTER this walk
// completes, in the order pinned by `tick.ts`. The walk's job is to
// deliver `(factions, planets, fleets)` after every command in the
// tick's flattened list has been applied; the tick reducer takes that
// snapshot as the input to the next phase.
//
// **Determinism** (determinism.md): pure function of `(state, commands,
// currentTick)`. No wall-clock reads, no `Math.random`, no Map / Set
// iteration order dependencies. Each per-command sub-reducer is itself
// pure (their tests pin this); calling them one-command-at-a-time
// preserves that pureness.
//
// **Trace order**: trace entries land in the walked order — i.e., (peerId
// asc, cmd-idx asc) for non-time-control commands, then every
// time-control trace at the end. See docs/galaxy-commands.md, Order.

import type { SpeedMultiplier } from '@core/clock';
import type { Encounter, Faction, Fleet, GalaxyState, Planet } from '@core/types';

import type { BuildQueuedEvent } from './buildQueue';
import { applyBuildCommands } from './buildQueue';
import type { CommandTraceEntry, IssuedGalaxyCommand, PeerId } from './commands';
import { applyCancelRouteCommands } from './reducers/cancelRoute';
import { applyDeployGarrisonCommands } from './reducers/deployGarrison';
import { applyMergeFleetsCommands } from './reducers/mergeFleets';
import { applyRouteCommands } from './reducers/route';
import { applyScuttleFleetCommands } from './reducers/scuttleFleet';
import { applyScuttleGarrisonCommands } from './reducers/scuttleGarrison';
import { applyScuttleShipsCommands } from './reducers/scuttleShips';
import { applySplitFleetCommands } from './reducers/splitFleet';
import { applyTimeControlCommands } from './reducers/timeControl';
import { applyTransferShipsCommands } from './reducers/transferShips';
import { applyUpgradePlanetCommand } from './reducers/upgradePlanet';

/** Snapshot of the mutable galaxy substate the unified walk threads
 * through the per-command sub-reducers. We pull the relevant slices
 * out of `GalaxyState` (rather than passing the whole state) to make
 * the walk's inputs explicit and the sub-reducer-call boundaries
 * easy to audit. `hyperlanes` is read-only — the route reducer needs
 * adjacency for its precondition check but never mutates lanes. */
export type CommandWalkInput = {
  readonly factions: readonly Faction[];
  readonly planets: readonly Planet[];
  readonly fleets: readonly Fleet[];
  readonly hyperlanes: GalaxyState['hyperlanes'];
  // Active encounters carried in from the prior tick. The route reducer
  // reads this to reject `route-fleet` from a participant-faction fleet
  // at an engaged system (fleets.md — a fleet structurally "in the
  // battle" cannot extract itself by routing away mid-engagement).
  readonly encounters: readonly Encounter[];
};

export type CommandWalkResult = {
  readonly factions: readonly Faction[];
  readonly planets: readonly Planet[];
  readonly fleets: readonly Fleet[];
  readonly buildQueuedEvents: readonly BuildQueuedEvent[];
  readonly trace: readonly CommandTraceEntry[];
  // The multiplier of the **last applied** `time-control` command this
  // tick (last-applied-wins per galaxy-commands.md). `null` means no
  // `time-control` was applied (none issued, or every issued one failed
  // the host-only auth check). The tick caller forwards this to
  // `clock.setMultiplier` only when non-null.
  readonly appliedTimeMultiplier: SpeedMultiplier | null;
};

/**
 * Apply every command in `commands` to `state`, in input order (the
 * Scheduler has already flattened in `(peerId asc, cmd-idx asc)`).
 *
 * Per-command commands (`queue-build`, `cancel-build`, `route-fleet`,
 * `cancel-route`, `deploy-garrison`, `split-fleet`, `merge-fleets`,
 * `transfer-ships`, `scuttle-fleet`, `scuttle-ships`, `scuttle-garrison`)
 * dispatch to their sub-reducer one at a time so that cross-type same-
 * tick races resolve
 * under the strict flatten order (galaxy-commands.md, Order).
 * `time-control` is collected and applied at end-of-tick — after every
 * other command — per galaxy-commands.md.
 *
 * `currentTick` is the tick number being committed (i.e., `galaxy.tick
 * + 1`); it's stamped into `BuildOrder.enqueuedAtTick` for replay
 * diagnostics (economy.md).
 *
 * `hostPeerId` is the peer id of the session host. Only that peer's
 * `time-control` commands apply; others land a `'not-host'` trace entry.
 * `null` (the default) drops every `time-control` — used by pre-bootstrap
 * test fixtures and by the single-player fast-path that hasn't yet wired
 * the Session.
 */
export function applyCommandsInOrder(
  state: CommandWalkInput,
  commands: readonly IssuedGalaxyCommand[],
  currentTick: number,
  hostPeerId: PeerId | null = null,
): CommandWalkResult {
  if (commands.length === 0) {
    return {
      factions: state.factions,
      planets: state.planets,
      fleets: state.fleets,
      buildQueuedEvents: [],
      trace: [],
      appliedTimeMultiplier: null,
    };
  }

  let factions = state.factions;
  let planets = state.planets;
  let fleets = state.fleets;
  const trace: CommandTraceEntry[] = [];
  const queuedEvents: BuildQueuedEvent[] = [];

  // First pass — every command except `time-control`, in order. Each
  // sub-reducer is called with a single-element list so the unified
  // walk's order is the only ordering rule that matters; the existing
  // batch reducers' internal "skip non-matching command type" loops
  // are a no-op when only one command of the matching type is passed.
  // Performance: at v1's tick budget (~30 Hz, ~5 peers, a few commands
  // per peer per tick), this is dozens of sub-reducer calls per tick
  // over <50 fleets / planets — well within the determinism contract's
  // headroom (determinism.md).
  for (const issued of commands) {
    const type = issued.command.type;
    if (type === 'time-control') continue;

    if (issued.command.type === 'upgrade-planet') {
      const r = applyUpgradePlanetCommand(
        { ...state, factions, planets, fleets },
        issued.factionId,
        issued.command.payload,
      );
      factions = r.factions;
      planets = r.planets;
      trace.push(r.trace);
    } else if (type === 'queue-build' || type === 'cancel-build') {
      const r = applyBuildCommands(factions, planets, [issued], currentTick);
      factions = r.factions;
      planets = r.planets;
      for (const e of r.queuedEvents) queuedEvents.push(e);
      for (const t of r.trace) trace.push(t);
    } else if (type === 'route-fleet') {
      const r = applyRouteCommands(fleets, planets, state.hyperlanes, state.encounters, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'cancel-route') {
      const r = applyCancelRouteCommands(fleets, planets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'deploy-garrison') {
      const r = applyDeployGarrisonCommands(planets, fleets, [issued]);
      planets = r.planets;
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'split-fleet') {
      const r = applySplitFleetCommands(fleets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'merge-fleets') {
      const r = applyMergeFleetsCommands(fleets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'transfer-ships') {
      const r = applyTransferShipsCommands(fleets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'scuttle-fleet') {
      const r = applyScuttleFleetCommands(fleets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'scuttle-ships') {
      const r = applyScuttleShipsCommands(fleets, [issued]);
      fleets = r.fleets;
      for (const t of r.trace) trace.push(t);
    } else if (type === 'scuttle-garrison') {
      const r = applyScuttleGarrisonCommands(planets, [issued]);
      planets = r.planets;
      for (const t of r.trace) trace.push(t);
    }
    // No `else` — adding a new GalaxyCommand variant is a single-place
    // edit (`commands.ts` discriminated union + a new `else if` here).
    // TypeScript exhaustiveness over `type` would require pinning the
    // union here, which would couple this seam to the union; keeping
    // the dispatch open-ended matches the "skip unknown" pattern the
    // sub-reducers already use.
  }

  // Time-control runs LAST (galaxy-commands.md). The reducer walks the
  // full command list itself — it filters non-time-control entries
  // internally, so passing the unsplit list gives the right
  // last-applied-wins behaviour.
  const tcResult = applyTimeControlCommands(commands, hostPeerId);
  for (const t of tcResult.trace) trace.push(t);

  return {
    factions,
    planets,
    fleets,
    buildQueuedEvents: queuedEvents,
    trace,
    appliedTimeMultiplier: tcResult.appliedMultiplier,
  };
}
