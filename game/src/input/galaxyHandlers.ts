// Galaxy-scene mouse input — RMB on a planet routes the currently
// selected fleets to it (docs/galaxy-commands.md). Also the command
// dispatch helpers of the planet and fleet panels.
//
// Decoupled from Three.js by design: this module does not import
// `Raycaster` / `PerspectiveCamera`. The host (`main.ts` / GalaxyScene
// wiring) provides a `hitTestPlanet(x, y) → PlanetId | null` callback
// that wraps whatever picking strategy the renderer uses (screen-space
// raycast against planet meshes for v1; GPU picking remains v2 per
// galaxy-commands.md). This keeps:
//   - the unit test harness Three-free (jsdom can stub `hitTestPlanet`);
//   - the Three render layer free of a back-edge into input/;
//   - the future GPU-picking swap localized to one factory in main.ts.
//
// Optimistic UI rejection (galaxy-commands.md, Refused commands): RMB on a
// planet that's *not reachable* from any selected fleet's source — or with a
// selection that isn't a fleet selection — is a no-op at submit time. The
// handler filters the selected fleet list down to the fleets whose source has a
// lane to the clicked planet's system, then submits a single `route-fleet`
// command for that filtered list. If the filter is empty the handler emits no
// command (would be a guaranteed reducer no-op anyway, and skipping the wire
// saves a tick of input-delay latency on the diagnostic).
//
// **Determinism note**: the input handler runs render-side (no entry
// in eslint's deterministic-paths list); it reads no wall-clock for
// any sim-affecting decision. Submitted commands carry no
// timestamps; `issuedAtTick` is stamped by `Session.submit`
// (sessions.md).
//
// **Test seam**: `target` defaults to the document so jsdom tests can
// dispatch `contextmenu` / `mouseup` events on a stub element. The
// production wiring passes `renderer.domElement` so RMB outside the
// canvas (e.g. on the time-control bar) is ignored.
//
// Garrison promotion (`deploy-garrison` / `scuttle-garrison`) is handled
// via the planet panel buttons only — there is no shift-LMB gesture. Garrisons
// move with the same vocabulary as fleets (RMB on planet → route the resulting
// fleet).
//
// Not here:
//   - LMB selection (planet pick / fleet pick / marquee) — marquee.ts.
//     This handler reads it via `getSelection`.
//   - ESC priority chain — galaxyKeymap.ts.
//   - Hotkeys (B / SPACE / `,` / `.`) — galaxyKeymap.ts, timeControlHotkeys.ts.

import { audioBus } from '@audio/bus';
import type {
  BuildOrderId,
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  ShipClassId,
  ShipInstanceId,
  Vec2,
} from '@core/types';

import { buildSystemAdjacency } from '@galaxy/adjacency';
import { findPath } from '@galaxy/pathfinding';
import type { Selection } from '@galaxy/selectionStore';

// Wire-shape command the handler dispatches. Matches the Session's
// `LocalCommand` minus the scope (the handler stamps `scope: { kind:
// 'galaxy' }` itself, since every command this module emits is galaxy-
// scoped). Kept as a structural type so the handler can be unit-tested
// without depending on `@session/types` (which would re-introduce a
// dependency edge from input/ → session/ that's currently absent).
export type GalaxyLocalCommand = {
  readonly scope: { readonly kind: 'galaxy' };
  readonly type: string;
  readonly payload: unknown;
};

export type GalaxyHandlersOpts = {
  // Returns the planet id under the given client-space coordinates, or
  // null if the click missed every planet. Production wires Three.js
  // raycasting; tests inject a deterministic stub.
  readonly hitTestPlanet: (clientX: number, clientY: number) => PlanetId | null;
  readonly getSelection: () => Selection;
  readonly getGalaxy: () => GalaxyState;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
  readonly target?: Window | Document | HTMLElement;
};

export type GalaxyHandlers = {
  // Idempotent. Detaches the contextmenu/mouseup listeners. After
  // dispose, RMB on the canvas is a no-op (browser default context
  // menu may show through if `contextmenu` is no longer prevented;
  // the host should call dispose only on scene teardown).
  dispose(): void;
};

/**
 * Wire RMB-on-planet to `RouteFleetCommand` submission.
 *
 * The handler listens for `contextmenu` (which is the canonical RMB
 * event on most browsers, fires on press) rather than `mouseup`
 * because:
 *   - `contextmenu` carries a `preventDefault` that suppresses the OS
 *     menu in a single line; `mouseup` would need a sibling
 *     `contextmenu` listener anyway to suppress the menu.
 *   - `mousedown`/`mouseup` button=2 also fires for middle-click on
 *     some pointing devices configured for "right-handed reverse";
 *     `contextmenu` is unambiguously the OS-blessed RMB action.
 *
 * Left-button (`button === 0`) is not handled here — selection and the
 * marquee are in `marquee.ts`.
 */
export function createGalaxyHandlers(opts: GalaxyHandlersOpts): GalaxyHandlers {
  const target = opts.target ?? document;

  const onContextMenu = (e: Event): void => {
    // `contextmenu` events on real DOM are MouseEvent but the
    // EventListener union doesn't carry that. Narrow defensively;
    // jsdom dispatches MouseEvents for this type so the cast holds.
    if (!(e instanceof MouseEvent)) return;
    const planetId = opts.hitTestPlanet(e.clientX, e.clientY);
    if (planetId === null) return;
    // Suppress the OS context menu on a planet click, regardless of
    // whether we end up submitting (a click on a planet with no
    // selection should still behave like "this is a game-board RMB,
    // not a browser-menu RMB").
    e.preventDefault();

    const selection = opts.getSelection();
    if (selection.kind !== 'fleet' || selection.fleetIds.length === 0) {
      // RMB on a planet does nothing while a planet, or nothing, is
      // selected.
      return;
    }
    submitRouteForReachableFleets(selection.fleetIds, planetId, opts.getGalaxy(), opts.submit);
  };

  target.addEventListener('contextmenu', onContextMenu);

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      target.removeEventListener('contextmenu', onContextMenu);
    },
  };
}

/**
 * Compute the routable subset of `fleetIds` for `destinationPlanetId`
 * and submit a single `route-fleet` command if the subset is
 * non-empty.
 *
 * Reachability filter (multi-hop): for each selected fleet, check that a
 * path exists over the lane graph from the fleet's *source* to the
 * destination's system. The source matches the reducer:
 *   - docked fleet → its docked system;
 *   - in-transit fleet that has departed (`transitProgress > 0`) → the system
 *     it is approaching (`toSystemId`); the in-flight leg is never cancelled;
 *   - in-transit fleet that hasn't moved (`transitProgress === 0`, e.g. ordered
 *     while paused) → its origin (`fromSystemId`); the reducer re-plans the
 *     first leg too, so the preview must too.
 * Fleets with no path are dropped so the reducer never sees a guaranteed no-op.
 *
 * `findPath` here is the SAME pure function the reducer uses, over the same
 * graph, so this optimistic filter and the authoritative reducer agree.
 *
 * The output `fleetIds` are sorted ascending per galaxy-commands.md, regardless
 * of the order they appeared in the selection.
 */
export function submitRouteForReachableFleets(
  fleetIds: readonly FleetId[],
  destinationPlanetId: PlanetId,
  galaxy: GalaxyState,
  submit: (cmd: GalaxyLocalCommand) => void,
): void {
  const destination = galaxy.planets.find((p) => p.id === destinationPlanetId);
  if (destination === undefined) return;
  const destSystemId = destination.systemId;

  const adjacency = buildSystemAdjacency(galaxy.hyperlanes);
  const systemPositions = new Map<string, Vec2>();
  for (const p of galaxy.planets) systemPositions.set(p.systemId, p.position);

  const fleetsById = new Map<FleetId, GalaxyState['fleets'][number]>();
  for (const f of galaxy.fleets) fleetsById.set(f.id, f);

  const reachable: FleetId[] = [];
  for (const id of fleetIds) {
    const fleet = fleetsById.get(id);
    if (fleet === undefined) continue;
    const loc = fleet.location;
    const source =
      loc.kind === 'docked'
        ? loc.systemId
        : loc.transitProgress === 0
          ? loc.fromSystemId
          : loc.toSystemId;
    if (source === destSystemId) {
      // Routing to the source system. For a docked fleet — or a progress-0
      // in-transit fleet routed back to its origin, which the reducer treats
      // exactly like a docked fleet routing to itself — this is a guaranteed
      // no-op, so skip the wire. For a fleet that has departed
      // (`transitProgress > 0`) with pending waypoints, routing to the
      // approached system is a meaningful "halt extra hops" command, so let it
      // through.
      const hasPendingHops = fleet.route !== undefined && fleet.route.length > 0;
      if (loc.kind === 'transit' && loc.transitProgress > 0 && hasPendingHops) reachable.push(id);
      continue;
    }
    const path = findPath(source, destSystemId, adjacency, systemPositions);
    if (path.length === 0) continue;
    // A not-yet-moved in-transit fleet (`transitProgress === 0`) is re-planned
    // from its origin (mirroring the reducer). If the re-plan reproduces the
    // current heading AND the same remaining hops, the reducer no-ops it by
    // reference — skip the wire so we don't fire a route-confirm for a fleet
    // that doesn't actually change course.
    if (loc.kind === 'transit' && loc.transitProgress === 0) {
      const rest = path.slice(1);
      const current = fleet.route ?? [];
      const unchanged =
        path[0] === loc.toSystemId &&
        current.length === rest.length &&
        current.every((s, i) => s === rest[i]);
      if (unchanged) continue;
    }
    reachable.push(id);
  }

  if (reachable.length === 0) return;

  reachable.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  submit({
    scope: { kind: 'galaxy' },
    type: 'route-fleet',
    payload: {
      fleetIds: reachable,
      destinationPlanetId,
    },
  });

  // Fire the route-confirm ack at the UI seam, NOT after the gate
  // commits (audio.md: routing through the sim would delay click
  // feedback by up to one MP round-trip). Audio cares about the
  // *system* (the transit endpoint per galaxy-commands.md), not the
  // specific planet within it; we already have `destination` in hand
  // from the reachability filter above.
  audioBus.emit('route.confirmed', {
    fleetIds: reachable,
    targetSystemId: destSystemId,
  });
}

// -----------------------------------------------------------------------------
// Build / cancel-build dispatch helpers (galaxy-commands.md)
//
// The reducer body lives in `@galaxy/buildQueue`; this module is the UI-side
// seam that mints `BuildOrderId`s and shapes the wire payload before handing the
// command off to `Session.submit`. The planet panel calls these directly from
// its Build / Cancel button handlers — keeping the payload-shaping logic in one
// tested module instead of inlined in the Solid component.
//
// Per galaxy-commands.md (determinism), `newOrderIds[]` is pre-allocated
// **client-side** at submit time so a same-tick `cancel-build` can reference the
// order by id and survive Scheduler-side reorderings. The id space must be
// unique **across peers** (every peer applies the same id at gate-open): the
// generator factory takes a peer-unique prefix so two peers' counters never
// collide. The conventional source for the prefix is the local peer id; main.ts
// will pass `selfPeer.id` when wiring the factory.
// -----------------------------------------------------------------------------

/**
 * Create a monotonic `BuildOrderId` factory scoped to one peer.
 *
 * Two callers in the same process must NOT share a generator (the counter
 * is per-instance; sharing would race across panels in pathological cases).
 * Two peers in a multiplayer session MUST share a `peerPrefix` namespace
 * convention but their counters are independent — the prefix is what
 * keeps `peer A counter 5` distinct from `peer B counter 5` on the wire.
 *
 * The output shape is `${peerPrefix}-build-${n}` with `n` strictly
 * monotonic. The prefix is opaque to the reducer; it only reads the id
 * for `findIndex` lookups against `Planet.production.queue`.
 */
export function createBuildOrderIdGenerator(peerPrefix: string): () => BuildOrderId {
  let n = 0;
  return () => {
    const id = `${peerPrefix}-build-${n}`;
    n += 1;
    return id;
  };
}

/**
 * Submit a single `queue-build` command for `quantity` ships of one
 * class on one planet.
 *
 * Per galaxy-commands.md: a click on "Build 5 frigates" sends ONE
 * command with `quantity: 5` and 5 pre-allocated `newOrderIds`, not 5
 * commands. The reducer expands the batch internally; cost is checked
 * once for the full quantity and the entire command no-ops if the
 * faction can't afford it.
 *
 * No optimistic credit / ownership check here — that filtering belongs
 * on the Build button (`isQueueBuildButtonDisabled`) so a tooltip can
 * surface the reason. If the panel calls this helper anyway (e.g. via
 * a hotkey path that bypasses the button's disabled state), the command
 * still goes on the wire and the reducer no-ops it — the UI gets a
 * `no-op` trace entry for diagnostics, not a thrown error.
 *
 * `quantity < 1` or non-integer quantity returns without submitting:
 * the reducer would no-op these as `invalid-quantity` anyway and
 * skipping the wire saves a tick of input-delay on the trace.
 */
export function submitQueueBuild(args: {
  readonly planetId: PlanetId;
  readonly shipTemplateId: ShipClassId;
  readonly quantity: number;
  readonly mintOrderId: () => BuildOrderId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { planetId, shipTemplateId, quantity, mintOrderId, submit } = args;
  if (!Number.isInteger(quantity) || quantity < 1) return;
  const newOrderIds: BuildOrderId[] = [];
  for (let i = 0; i < quantity; i++) {
    newOrderIds.push(mintOrderId());
  }
  submit({
    scope: { kind: 'galaxy' },
    type: 'queue-build',
    payload: {
      planetId,
      shipTemplateId,
      quantity,
      newOrderIds,
    },
  });
}

/**
 * Submit a single `cancel-build` command targeting one order by id.
 *
 * Per galaxy-commands.md the reference is `BuildOrderId`, NOT the queue
 * index — same-tick races against an append would shift indices. The
 * panel's per-row Cancel button calls this with `queue[i].id`.
 *
 * No optimistic head-row / ownership check here — that belongs on the
 * Cancel button (`isCancelBuildButtonDisabled`). A click on a still-
 * enabled button that has since become a head order (e.g. the head
 * popped between render and click) still fires; the reducer no-ops
 * with reason `head-not-cancellable`, which is the same outcome the
 * UI optimistic-disable would have produced one frame earlier.
 */
export function submitCancelBuild(args: {
  readonly planetId: PlanetId;
  readonly orderId: BuildOrderId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { planetId, orderId, submit } = args;
  submit({
    scope: { kind: 'galaxy' },
    type: 'cancel-build',
    payload: { planetId, orderId },
  });
}

/**
 * Optimistic disable for the per-row Cancel button in the build queue
 * widget (galaxy-commands.md / economy.md).
 *
 * Returns `true` (button disabled) when ANY of:
 *   - `orderIndex === 0` — the head order is non-cancellable; its
 *     credits are committed and the ship is under construction.
 *   - `planet.ownerId !== localFactionId` — non-owners can't cancel
 *     even though they can read the queue (spectator panel mode).
 *
 * Pure: takes a Planet snapshot and returns a boolean. The Solid
 * component re-evaluates on each `GalaxyState` snapshot; no DOM /
 * Three.js / wall-clock dependency.
 */
export function isCancelBuildButtonDisabled(
  planet: Planet,
  orderIndex: number,
  localFactionId: FactionId,
): boolean {
  if (planet.ownerId !== localFactionId) return true;
  if (orderIndex === 0) return true;
  return false;
}

/**
 * Optimistic disable for the planet panel's Build button
 * (galaxy-commands.md, Refused commands).
 *
 * Returns `true` (button disabled) when ANY of:
 *   - planet not owned by local faction (the build-new control is
 *     hidden in this case — but the predicate stays defensive so a
 *     hotkey path that bypasses the visibility gate still no-ops on the
 *     UI side);
 *   - faction has fewer credits than the full batch cost (economy.md:
 *     insufficient credits no-ops the entire command, no partial
 *     enqueue).
 *
 * `costPerShip` is sourced from `@core/balance.costFor`; the panel
 * passes it in so this module stays free of an `@core/balance`
 * import dependency edge. (The planet panel already depends on
 * balance for the cost-tag rendering.)
 */
export function isQueueBuildButtonDisabled(args: {
  readonly planet: Planet;
  readonly localFactionId: FactionId;
  readonly factionCredits: number;
  readonly costPerShip: number;
  readonly quantity: number;
}): boolean {
  const { planet, localFactionId, factionCredits, costPerShip, quantity } = args;
  if (planet.ownerId !== localFactionId) return true;
  if (!Number.isInteger(quantity) || quantity < 1) return true;
  if (factionCredits < costPerShip * quantity) return true;
  return false;
}

// -----------------------------------------------------------------------------
// Garrison dispatch helpers (galaxy-commands.md)
//
// `deploy-garrison` promotes the entire planet garrison to a docked fleet
// at the planet's system. `scuttle-garrison` deletes the garrison outright
// (bankruptcy-recovery path that does not require forming a fleet first).
//
// Both verbs are all-or-nothing — there is no per-ship subset. v1 players
// who want per-ship granularity compose `deploy-garrison` with
// `split-fleet` / `scuttle-ships` on the resulting fleet.
//
// The planet panel's Deploy button mints `newFleetId` via
// `createFleetIdGenerator` at submit time (same pattern as split-fleet),
// then calls `submitDeployGarrison` with that id stamped into the payload.
// Cross-peer apply lands on the same fleet id because the generator's
// prefix namespace is peer-unique.
// -----------------------------------------------------------------------------

export function submitDeployGarrison(args: {
  readonly planetId: PlanetId;
  readonly newFleetId: FleetId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { planetId, newFleetId, submit } = args;
  submit({
    scope: { kind: 'galaxy' },
    type: 'deploy-garrison',
    payload: { planetId, newFleetId },
  });
}

export function submitScuttleGarrison(args: {
  readonly planetId: PlanetId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { planetId, submit } = args;
  submit({
    scope: { kind: 'galaxy' },
    type: 'scuttle-garrison',
    payload: { planetId },
  });
}

/**
 * Optimistic disable for the planet panel's Deploy / Scuttle garrison
 * buttons. Both verbs require the local faction to own the planet AND
 * the garrison to be non-empty.
 */
export function isGarrisonActionDisabled(planet: Planet, localFactionId: FactionId): boolean {
  if (planet.ownerId !== localFactionId) return true;
  if (planet.garrison.length === 0) return true;
  return false;
}

// -----------------------------------------------------------------------------
// Fleet command dispatch helpers
//
// The fleet panel's action buttons and the cancel-route header button reach
// `Session.submit` through these (galaxy-commands.md, Commands). Same pattern
// as the build helpers above: pure payload-shaping, optimistic-disable
// predicates, and a pre-allocated id generator for the one fan-out command
// (split) that mints a new fleet id at submit time.
//
// Determinism notes:
//   - `fleetIds` arrays in cancel-route and merge are sorted ascending here
//     before submission (galaxy-commands.md / fleets.md). Sorting at the input
//     boundary lets the reducer trust the wire payload and skip a defensive
//     re-sort on the hot path.
//   - `newFleetId` for split is pre-allocated client-side at submit time and
//     stamped into the payload (fleets.md, mirrors the `newOrderIds` pattern in
//     QueueBuildCommand). The id generator is per-peer with a prefix so two
//     peers never collide on the wire.
// -----------------------------------------------------------------------------

/**
 * Create a monotonic `FleetId` factory scoped to one peer.
 *
 * Mirror of `createBuildOrderIdGenerator`. Two peers MUST share a prefix
 * convention but their counters are independent — the prefix keeps
 * "peer A counter 5" distinct from "peer B counter 5" on the wire.
 */
export function createFleetIdGenerator(peerPrefix: string): () => FleetId {
  let n = 0;
  return () => {
    const id = `${peerPrefix}-fleet-${n}`;
    n += 1;
    return id;
  };
}

/**
 * Submit a single `cancel-route` command for the in-transit subset of
 * `fleetIds` (galaxy-commands.md).
 *
 * Reachability filter (mirror of `submitRouteForReachableFleets`):
 *   - Drop fleets not present in `GalaxyState.fleets`.
 *   - Drop fleets not owned by `localFactionId` (the reducer would no-op
 *     these as `'not-owner'`; skipping the wire saves a guaranteed-no-op
 *     trace at the cost of one tick of input-delay on the diagnostic).
 *   - Drop fleets whose `location.kind !== 'transit'` (the reducer would
 *     no-op as `'fleet-not-in-transit'`).
 *
 * Output `fleetIds` are sorted ascending. If the filtered list is empty,
 * the handler does NOT submit (the wire would be a guaranteed no-op).
 */
export function submitCancelRoute(args: {
  readonly fleetIds: readonly FleetId[];
  readonly galaxy: GalaxyState;
  readonly localFactionId: FactionId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fleetIds, galaxy, localFactionId, submit } = args;
  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of galaxy.fleets) fleetsById.set(f.id, f);
  const inTransit: FleetId[] = [];
  for (const id of fleetIds) {
    const fleet = fleetsById.get(id);
    if (fleet === undefined) continue;
    if (fleet.ownerFactionId !== localFactionId) continue;
    if (fleet.location.kind !== 'transit') continue;
    inTransit.push(id);
  }
  if (inTransit.length === 0) return;
  inTransit.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  submit({
    scope: { kind: 'galaxy' },
    type: 'cancel-route',
    payload: { fleetIds: inTransit },
  });
}

/**
 * Submit a `split-fleet` command (fleets.md).
 *
 * `newFleetId` is minted by the caller's `createFleetIdGenerator` at
 * submit time. The handler does NOT validate that the source fleet is
 * docked or that `takeShipIds` is non-empty / non-full — those are
 * reducer preconditions per fleets.md. The panel's button-disable
 * predicates (`isFleetReorgDisabled`, `isSplitButtonDisabled`) cover
 * the optimistic-rejection case.
 */
export function submitSplitFleet(args: {
  readonly fleetId: FleetId;
  readonly takeShipIds: readonly ShipInstanceId[];
  readonly newFleetId: FleetId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fleetId, takeShipIds, newFleetId, submit } = args;
  submit({
    scope: { kind: 'galaxy' },
    type: 'split-fleet',
    payload: { fleetId, takeShipIds, newFleetId },
  });
}

/**
 * Submit a `merge-fleets` command (fleets.md).
 *
 * Sorts `fleetIds` ascending before submission. Survivor id is `min(fleetIds)`
 * by reducer rule; pre-sorting makes the survivor the head of the array, which
 * the reducer can trust without resorting.
 *
 * The handler does NOT validate same-system / same-owner / docked
 * preconditions — those are reducer-side per fleets.md. The panel's Merge
 * picker filters to eligible targets before reaching this helper, so reaching
 * the wire with an ineligible payload is rare.
 */
export function submitMergeFleets(args: {
  readonly fleetIds: readonly FleetId[];
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fleetIds, submit } = args;
  if (fleetIds.length < 2) return;
  const sorted = [...fleetIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  submit({
    scope: { kind: 'galaxy' },
    type: 'merge-fleets',
    payload: { fleetIds: sorted },
  });
}

/**
 * Group docked fleets by `systemId` and return the groups that contain
 * 2+ fleets — i.e. the set of merge commands a multi-fleet MERGE gesture
 * (the panel's multi-select button OR the `G` hotkey) should fire (one
 * per group).
 *
 * Behavior:
 *   - In-transit fleets are skipped (the reducer rejects them anyway
 *     per fleets.md); skipping at the UI saves a no-op command.
 *   - Fleets at a system on their own are skipped — no merge to
 *     perform, no error.
 *   - Each returned group's `fleetIds` is sorted ascending so the
 *     reducer's `min(id)` survivor pick is the head of the array.
 *   - Groups themselves are returned in ascending `systemId` order so
 *     the submit order is deterministic across runs and platforms.
 *
 * Ownership uniformity inside a group is *not* enforced here — the
 * marquee gesture (`selectFleetsInsideRect`) only adds fleets owned by
 * `localFactionId`, so every group is already same-owner by
 * construction. The reducer's same-owner check (mergeFleets.ts) is the
 * authoritative guard for the rare path where a future
 * additive-selection feature drops in a cross-faction fleet.
 */
export function multiMergeGroups(
  fleets: readonly Fleet[],
): readonly { readonly systemId: string; readonly fleetIds: readonly FleetId[] }[] {
  const bySystem = new Map<string, FleetId[]>();
  for (const f of fleets) {
    if (f.location.kind !== 'docked') continue;
    const sys = f.location.systemId;
    const bucket = bySystem.get(sys);
    if (bucket === undefined) bySystem.set(sys, [f.id]);
    else bucket.push(f.id);
  }
  const groups: { systemId: string; fleetIds: readonly FleetId[] }[] = [];
  for (const [systemId, ids] of bySystem) {
    if (ids.length < 2) continue;
    const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    groups.push({ systemId, fleetIds: sorted });
  }
  groups.sort((a, b) => (a.systemId < b.systemId ? -1 : a.systemId > b.systemId ? 1 : 0));
  return groups;
}

/**
 * Submit a `transfer-ships` command (fleets.md).
 *
 * `fromFleetId === toFleetId` is a guaranteed reducer no-op; skip the wire
 * when the panel slips one through.
 */
export function submitTransferShips(args: {
  readonly fromFleetId: FleetId;
  readonly toFleetId: FleetId;
  readonly shipIds: readonly ShipInstanceId[];
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fromFleetId, toFleetId, shipIds, submit } = args;
  if (fromFleetId === toFleetId) return;
  if (shipIds.length === 0) return;
  submit({
    scope: { kind: 'galaxy' },
    type: 'transfer-ships',
    payload: { fromFleetId, toFleetId, shipIds },
  });
}

/**
 * Submit a `scuttle-fleet` command for the entire fleet.
 *
 * Recovery path for the upkeep death-spiral (per-ship maintenance in
 * `core/balance.ts` + bankruptcy onset in `galaxy/bankruptcy.ts`).
 *
 * No optimistic owner / existence check here — that belongs on the
 * Scuttle button (`isScuttleFleetDisabled`). A click on a still-enabled
 * button against a fleet that vanished between render and click still
 * fires; the reducer no-ops with `'fleet-not-found'` / `'not-owner'`
 * and the trace surfaces the diagnostic.
 */
export function submitScuttleFleet(args: {
  readonly fleetId: FleetId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fleetId, submit } = args;
  submit({
    scope: { kind: 'galaxy' },
    type: 'scuttle-fleet',
    payload: { fleetId },
  });
}

/**
 * Submit a `scuttle-ships` command targeting a subset of one fleet.
 *
 * `shipIds` are sorted ascending before submission — matches the
 * sorted-iteration convention used throughout the galaxy reducer.
 * Empty shipIds returns without submitting (guaranteed reducer no-op).
 */
export function submitScuttleShips(args: {
  readonly fleetId: FleetId;
  readonly shipIds: readonly ShipInstanceId[];
  readonly submit: (cmd: GalaxyLocalCommand) => void;
}): void {
  const { fleetId, shipIds, submit } = args;
  if (shipIds.length === 0) return;
  const sorted = [...shipIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  submit({
    scope: { kind: 'galaxy' },
    type: 'scuttle-ships',
    payload: { fleetId, shipIds: sorted },
  });
}

/**
 * Optimistic disable for the fleet panel's Scuttle (whole-fleet) button.
 * Enabled when the local faction owns the fleet. No docked-only
 * restriction — scuttle is allowed mid-transit so the recovery path
 * doesn't stall waiting for arrival.
 */
export function isScuttleFleetDisabled(fleet: Fleet, localFactionId: FactionId): boolean {
  return fleet.ownerFactionId !== localFactionId;
}

/**
 * Optimistic disable for the fleet panel's "Scuttle selected" button.
 * Enabled when the local faction owns the fleet AND at least one ship
 * is currently selected. Selecting every ship is allowed — the reducer
 * removes the fleet entirely via the fleets.md empty-fleet invariant
 * (same path as transfer-ships when the source is emptied).
 */
export function isScuttleShipsDisabled(args: {
  readonly fleet: Fleet;
  readonly localFactionId: FactionId;
  readonly selectedShipCount: number;
}): boolean {
  const { fleet, localFactionId, selectedShipCount } = args;
  if (fleet.ownerFactionId !== localFactionId) return true;
  if (selectedShipCount === 0) return true;
  return false;
}

/**
 * Optimistic disable for the fleet panel's reorg buttons (Split / Split
 * half / Merge / Transfer): enabled only when `location.kind ===
 * 'docked'` (fleets.md). Also disabled when the local faction does not
 * own the fleet (galaxy-commands.md).
 *
 * Pure: takes a single `Fleet` snapshot. The Solid component re-evaluates
 * on each `GalaxyState` snapshot.
 */
export function isFleetReorgDisabled(fleet: Fleet, localFactionId: FactionId): boolean {
  if (fleet.ownerFactionId !== localFactionId) return true;
  if (fleet.location.kind !== 'docked') return true;
  return false;
}

/**
 * Optimistic disable for the fleet panel's "Cancel route" button
 * (galaxy-commands.md): enabled only while at least one selected fleet
 * is owned by the local faction AND in transit.
 */
export function isCancelRouteDisabled(args: {
  readonly fleetIds: readonly FleetId[];
  readonly galaxy: GalaxyState;
  readonly localFactionId: FactionId;
}): boolean {
  const { fleetIds, galaxy, localFactionId } = args;
  if (fleetIds.length === 0) return true;
  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of galaxy.fleets) fleetsById.set(f.id, f);
  for (const id of fleetIds) {
    const fleet = fleetsById.get(id);
    if (fleet === undefined) continue;
    if (fleet.ownerFactionId !== localFactionId) continue;
    if (fleet.location.kind === 'transit') return false;
  }
  return true;
}

/**
 * Convenience selection: deterministic "split half" subset of a fleet's
 * ships (fleets.md). The lower-id half (rounded down) goes into the new
 * fleet; the source keeps the higher-id remainder. Ties broken by id
 * comparison — same rule as every sorted-iteration site in the reducer.
 *
 * Returns an empty array for fleets with fewer than 2 ships (split-half
 * of 0 or 1 ships is meaningless — fleets.md forbids splits that would
 * empty the source or take all ships).
 */
export function splitHalfTakeShipIds(fleet: Fleet): readonly ShipInstanceId[] {
  if (fleet.ships.length < 2) return [];
  const sorted = [...fleet.ships].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const half = Math.floor(sorted.length / 2);
  return sorted.slice(0, half).map((s) => s.id);
}
