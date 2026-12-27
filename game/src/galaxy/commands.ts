// Typed galaxy command shapes for the galaxy reducer.
//
// Per docs/galaxy-commands.md: every galaxy command carries `scope: {
// kind: 'galaxy' }` on the wire, but by the time the Scheduler has
// flattened the per-tick packet the only fields the reducer needs are the
// `type` discriminator and the typed `payload`. The wire-shape `Command`
// (session/types.ts) keeps `payload: unknown`; this module narrows the
// implemented subset (`queue-build`, `cancel-build`, `route-fleet`,
// `cancel-route`, `deploy-garrison`, `scuttle-garrison`, `time-control`)
// into a discriminated union the reducer can switch on without a cast.
//
// **Per-tick reducer ordering**: the Scheduler flattens packets in
// `(peerId asc, command-index-within-packet asc)` order before calling
// into the galaxy reducer. This module receives that pre-ordered list and
// applies commands left-to-right; same-tick races (e.g. route-fleet at
// index 0 + split-fleet at index 1 against the same fleet) resolve under
// that order via the precondition checks in each per-command sub-reducer
// (no-op silently when an ownership / location invariant fails).
//
// **Issuer attribution**: commands carry both `factionId` (resolved by
// the session→reducer seam from the issuing peer's faction binding) and
// `peerId` (the issuing peer's id, kept alongside for the host-only auth
// model that `time-control` uses). Every per-command sub-reducer's first
// precondition check is `Planet.ownerId === factionId` (or
// `Fleet.ownerFactionId === factionId` for fleet-targeted commands);
// `time-control` is the one outlier — it authes by `peerId ===
// hostPeerId` per galaxy-commands.md.

import type {
  BuildOrderId,
  FactionId,
  FleetId,
  PlanetId,
  PlanetModifierId,
  ShipClassId,
  ShipInstanceId,
} from '@core/types';

// Local alias mirroring `session/peer.ts`'s `PeerId = string` shape.
// Duplicated rather than imported so `@galaxy` does not gain a runtime
// dependency edge on `@session` — galaxy reducers stay session-agnostic
// and the lobby bootstrap is the only module that owns the peer ↔
// faction binding. Two strings — same wire shape, no cycle.
export type PeerId = string;

// galaxy-commands.md — `queue-build` payload. `quantity ≥ 1`;
// `newOrderIds.length === quantity`; ids are pre-allocated client-side at
// `Session.submit` and stamped into the payload, mirroring the
// `newFleetId` pattern in fleets.md so a same-tick `cancel-build`
// reference (which uses `orderId`) survives reorderings cleanly.
export type QueueBuildCommandPayload = {
  readonly planetId: PlanetId;
  readonly shipTemplateId: ShipClassId;
  readonly quantity: number;
  readonly newOrderIds: readonly BuildOrderId[];
};

export type QueueBuildCommand = {
  readonly type: 'queue-build';
  readonly payload: QueueBuildCommandPayload;
};

// galaxy-commands.md — `cancel-build` references the order by `id` (NOT
// by queue index, because an append in the same tick would shift it). A
// cancel that targets an order id that no longer exists at apply time
// silently no-ops via the precondition check in the reducer.
export type CancelBuildCommandPayload = {
  readonly planetId: PlanetId;
  readonly orderId: BuildOrderId;
};

export type CancelBuildCommand = {
  readonly type: 'cancel-build';
  readonly payload: CancelBuildCommandPayload;
};

export type UpgradePlanetCommand = {
  readonly type: 'upgrade-planet';
  readonly payload: {
    readonly planetId: PlanetId;
    readonly modifierId: PlanetModifierId;
  };
};

// galaxy-commands.md — `route-fleet` payload. `fleetIds` is sorted
// ascending (the input handler enforces this; the reducer asserts via
// its sorted-iteration invariant — see route reducer comments). Fan-out
// is N independent route operations, one per fleet id, each with its own
// validation pass — an operation that isn't possible skips that fleet,
// never the rest of the batch.
export type RouteFleetCommandPayload = {
  readonly fleetIds: readonly FleetId[];
  readonly destinationPlanetId: PlanetId;
};

export type RouteFleetCommand = {
  readonly type: 'route-fleet';
  readonly payload: RouteFleetCommandPayload;
};

// galaxy-commands.md — `cancel-route` payload. Restricted to in-transit
// fleets; the reducer reverses the route by swapping `fromSystemId` ↔
// `toSystemId` and mirroring `transitProgress` (`progress' = duration -
// progress`). The fleet stays in transit and retraces its arc back to
// the original source at the same speed, arriving after the same number
// of ticks it had already travelled forward. There is still NO "stop at
// midpoint" location kind — the two `FleetLocation` variants (`docked`
// / `transit`) cover the reversed-transit case without invention.
export type CancelRouteCommandPayload = {
  readonly fleetIds: readonly FleetId[];
};

export type CancelRouteCommand = {
  readonly type: 'cancel-route';
  readonly payload: CancelRouteCommandPayload;
};

// galaxy-commands.md — `deploy-garrison` payload. Promotes the entire
// `Planet.garrison` to a new docked fleet at the planet's system.
// All-or-nothing: there is no per-ship subset; the v1 player who wants
// per-ship granularity composes `deploy-garrison` with `split-fleet` /
// `scuttle-ships` on the resulting fleet. `newFleetId` is pre-allocated
// client-side at submit time (same pattern as `split-fleet` /
// `queue-build`) so cross-peer apply lands on the same fleet id.
//
// Validations (in order):
//   1. Source planet exists.
//   2. Planet.ownerId === issuingFactionId.
//   3. Garrison is non-empty (the all-or-nothing case has no meaningful
//      "deploy nothing" semantics — no-op with a trace entry).
//   4. `newFleetId` is not already in `fleetsById` — pre-allocated
//      collision is a session-layer bug; the reducer no-ops with a
//      `'fleet-id-collision'` trace rather than overwriting.
export type DeployGarrisonCommandPayload = {
  readonly planetId: PlanetId;
  readonly newFleetId: FleetId;
};

export type DeployGarrisonCommand = {
  readonly type: 'deploy-garrison';
  readonly payload: DeployGarrisonCommandPayload;
};

// `scuttle-garrison` payload. All-or-nothing wipe of `Planet.garrison`.
// Symmetric companion to `deploy-garrison`: where deploy promotes the
// whole garrison into a fleet, scuttle-garrison deletes it outright.
// Recovery path for upkeep death-spiral when the player can't even
// afford to form a fleet (per-ship maintenance still applies to
// garrisoned ships — see `galaxy/economy.ts`).
//
// Validations (in order):
//   1. Source planet exists.
//   2. Planet.ownerId === issuingFactionId.
//   3. Garrison non-empty (trace-symmetry with scuttle-fleet: empty
//      garrison no-ops rather than emitting a useless 'applied').
export type ScuttleGarrisonCommandPayload = {
  readonly planetId: PlanetId;
};

export type ScuttleGarrisonCommand = {
  readonly type: 'scuttle-garrison';
  readonly payload: ScuttleGarrisonCommandPayload;
};

// fleets.md — `split-fleet` payload. Removes `takeShipIds` from the
// source fleet `fleetId` and creates a new fleet with id `newFleetId`,
// owner = source owner, location = source location (necessarily docked
// per fleets.md), `ships` = the removed ships. The source keeps the
// remainder.
//
// `newFleetId` is **pre-allocated** by `Session.submit` at the issuing
// peer and stamped into the payload, so every peer applies the same id
// at gate-open. This matches the `newOrderIds` pattern in
// QueueBuildCommand and the order rule in galaxy-commands.md — a
// downstream cancel-route or transfer that names the new fleet resolves
// identically on every peer regardless of arrival order.
export type SplitFleetCommandPayload = {
  readonly fleetId: FleetId;
  readonly takeShipIds: readonly ShipInstanceId[];
  readonly newFleetId: FleetId;
};

export type SplitFleetCommand = {
  readonly type: 'split-fleet';
  readonly payload: SplitFleetCommandPayload;
};

// fleets.md — `transfer-ships` payload. Moves `shipIds` from
// `fromFleetId` to `toFleetId`. Both fleets retain their ids and
// locations; only ship membership shifts. If `fromFleetId` is left with
// zero ships, it is removed from `GalaxyState.fleets` per the
// empty-fleet invariant in fleets.md.
//
// Pre-condition wiring: the reducer no-ops with a trace entry when
// `fromFleetId === toFleetId`, when either fleet is not docked, when
// the two are docked at different systems, when either fleet is not
// owned by the issuing faction, when `shipIds` is empty / has
// duplicates, or when any named ship is not currently in `fromFleetId`.
export type TransferShipsCommandPayload = {
  readonly fromFleetId: FleetId;
  readonly toFleetId: FleetId;
  readonly shipIds: readonly ShipInstanceId[];
};

export type TransferShipsCommand = {
  readonly type: 'transfer-ships';
  readonly payload: TransferShipsCommandPayload;
};

// fleets.md — `merge-fleets` payload. Collapses every fleet in
// `fleetIds` into one. The result fleet keeps the lowest id of the set
// (sorted ascending), inherits its location and owner, and contains the
// union of every input fleet's ships. Other input fleets are removed
// from `GalaxyState.fleets`.
//
// Choosing `min(fleetIds)` rather than minting a new id keeps UI
// selection state stable through merges (the user sees their selected
// fleet absorb the others rather than vanish into a stranger), avoids
// growing the id allocation surface, and is deterministic by the same
// sorted-comparison rule used everywhere else in `core/`.
//
// Pre-condition wiring: the reducer no-ops with a trace entry when any
// referenced fleet is not docked, when not every fleet shares the same
// `systemId`, when ownership is not uniform, or when fewer than 2
// distinct ids are supplied.
export type MergeFleetsCommandPayload = {
  readonly fleetIds: readonly FleetId[];
};

export type MergeFleetsCommand = {
  readonly type: 'merge-fleets';
  readonly payload: MergeFleetsCommandPayload;
};

// `scuttle-fleet` payload. Removes the entire fleet from
// `GalaxyState.fleets`. Player-facing recovery path for upkeep death-
// spirals: per-ship maintenance (`core/balance.ts`) plus bankruptcy
// onset (`galaxy/bankruptcy.ts`) means an over-extended player needs a
// way to delete ships or softlock once credits go negative.
//
// Pre-condition wiring (reducer-side):
//   - `fleet-not-found` — payload references an unknown fleet id.
//   - `not-owner` — Fleet.ownerFactionId !== factionId.
// No transit-state restriction in v1 — scuttle is allowed mid-lane so
// the recovery path doesn't require waiting for arrival.
export type ScuttleFleetCommandPayload = {
  readonly fleetId: FleetId;
};

export type ScuttleFleetCommand = {
  readonly type: 'scuttle-fleet';
  readonly payload: ScuttleFleetCommandPayload;
};

// `scuttle-ships` payload. Removes a named subset of ships from one
// fleet. Companion to `scuttle-fleet` for the partial-fleet case. If
// the operation would leave the fleet with zero ships, the fleet is
// removed too per the empty-fleet invariant (fleets.md) — the UI
// prefers a `scuttle-fleet` for the whole-fleet case, but the reducer
// handles either path safely.
//
// Pre-condition wiring (reducer-side):
//   - `fleet-not-found` — payload references an unknown fleet id.
//   - `not-owner` — Fleet.ownerFactionId !== factionId.
//   - `invalid-payload` — empty / duplicate `shipIds`.
//   - `ship-not-in-fleet` — any named ship is not currently in the
//     source fleet (no partial removal on a malformed payload).
export type ScuttleShipsCommandPayload = {
  readonly fleetId: FleetId;
  readonly shipIds: readonly ShipInstanceId[];
};

export type ScuttleShipsCommand = {
  readonly type: 'scuttle-ships';
  readonly payload: ScuttleShipsCommandPayload;
};

// galaxy-commands.md — `time-control` payload. The four player-facing
// modes (`pause / 1× / 2× / 4×`); the `0.2×` slow-motion debug step the
// clock also accepts is a developer affordance exposed only by the lil-gui
// debug panel and is intentionally absent from this wire shape.
//
// **Authority**: host-only. Enforcement is gate-locally — the non-host UI
// never calls `Session.submit`, but the reducer also drops any
// `time-control` command with `peerId !== hostPeerId` (with a `'not-host'`
// trace entry) so a forked or buggy client cannot tilt the wall-clock
// pacing.
export type TimeControlMode = 'pause' | '1x' | '2x' | '4x';

export type TimeControlCommandPayload = {
  readonly mode: TimeControlMode;
};

export type TimeControlCommand = {
  readonly type: 'time-control';
  readonly payload: TimeControlCommandPayload;
};

// Discriminated union of every galaxy command the reducer handles.
// Adding a new command type is a one-place edit: append the variant here
// and a matching `case` in the appropriate sibling reducer.
export type GalaxyCommand =
  | UpgradePlanetCommand
  | QueueBuildCommand
  | CancelBuildCommand
  | RouteFleetCommand
  | CancelRouteCommand
  | DeployGarrisonCommand
  | SplitFleetCommand
  | MergeFleetsCommand
  | TransferShipsCommand
  | ScuttleFleetCommand
  | ScuttleShipsCommand
  | ScuttleGarrisonCommand
  | TimeControlCommand;

// Issuer-resolved command, the form the reducer consumes. The
// session→reducer seam fills `factionId` from the peer's faction binding
// and `peerId` from the peer's wire id. Every per-command sub-reducer's
// first precondition is `Planet.ownerId === factionId` (or
// `Fleet.ownerFactionId === factionId`) per galaxy-commands.md; the
// `time-control` reducer is the one outlier and authes by `peerId ===
// hostPeerId`.
export type IssuedGalaxyCommand = {
  readonly factionId: FactionId;
  readonly peerId: PeerId;
  readonly command: GalaxyCommand;
};

// One entry per command (or per fan-out fleet, for route-fleet /
// cancel-route) applied this tick. Used for replay diagnostics: when a
// command no-ops (e.g. insufficient credits, head-cancel attempted,
// fleet not docked), the reason lands here so the host can log it
// without the reducer reading console / wall-clock state.
//
// Fan-out commands (`route-fleet`, `cancel-route`) emit one trace entry
// per fleet id in `fleetIds` — each fan-out element is an independent
// operation, and the trace must surface that granularity so a same-tick
// split-then-route or partial-batch race is debuggable.
export type CommandTraceEntry = {
  readonly factionId: FactionId;
  readonly type: GalaxyCommand['type'];
  readonly outcome: 'applied' | 'no-op';
  // Present when `outcome === 'no-op'`. One of:
  //   - `'planet-not-found'` — payload references an unknown planet id
  //   - `'not-owner'` — Planet.ownerId !== factionId (planet commands)
  //                     OR Fleet.ownerFactionId !== factionId (fleet)
  //   - `'insufficient-credits'` — faction.credits < cost (enqueue only)
  //   - `'invalid-quantity'` — quantity < 1 or newOrderIds.length mismatch
  //   - `'order-not-found'` — cancel-build orderId not present in queue
  //   - `'head-not-cancellable'` — cancel-build at queue index 0 (head)
  //   - `'fleet-not-found'` — route/cancel-route references unknown fleet
  //   - `'fleet-not-docked'` — route-fleet on an in-transit fleet
  //   - `'fleet-not-in-transit'` — cancel-route on a docked fleet
  //   - `'no-hyperlane'` — route-fleet to a destination not adjacent to
  //                        the fleet's source system
  //   - `'battle-in-progress'` — route-fleet on a fleet whose source
  //                              system has an active encounter and
  //                              whose owner faction is a participant
  //                              (fleets.md — fleets structurally "in the
  //                              battle" cannot extract themselves by
  //                              routing away)
  //   - `'invalid-payload'` — empty / duplicate fleetIds, or other
  //                           malformed payload caught at reducer entry
  //   - `'garrison-empty'` — deploy-garrison or scuttle-garrison on a
  //                          planet whose garrison has zero ships
  //   - `'ship-not-in-fleet'` — split-fleet `takeShipIds` names a ship
  //                             not present in the source fleet
  //   - `'split-takes-all'` — split-fleet would empty the source (rename,
  //                           not split — fleets.md)
  //   - `'fleet-id-collision'` — split-fleet's pre-allocated `newFleetId`
  //                              already exists on another fleet
  //   - `'fleets-not-co-located'` — merge-fleets references fleets at
  //                                 different docked systemIds
  //   - `'fleets-not-same-owner'` — merge-fleets references fleets owned
  //                                 by different factions
  //   - `'transfer-same-fleet'` — transfer-ships with `fromFleetId
  //                               === toFleetId`
  //   - `'not-host'` — time-control issued by a peer whose
  //                    `peerId !== hostPeerId` (galaxy-commands.md)
  readonly reason?: string;
};
