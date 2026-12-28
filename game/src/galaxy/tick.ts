// Galaxy tick reducer (docs/galaxy.md, The order of a tick).
//
// Pure function (galaxy, ...) → { next, encounterEvents, ... }: same input ⇒
// identical output on every peer / browser, per docs/determinism.md. The
// Scheduler-driven host advances the galaxy by one tick by computing `next =
// galaxyTick(prev)`, calling `setGalaxy(next)`, and fanning the returned
// events onto `galaxyBus` for render-side observers.
//
// What it does:
//   - **Fleet transit**: integer-tick advance per fleets.md. Fleets in
//     transit get `transitProgress += 1`; on `transitProgress >= duration`
//     the fleet snaps to `{ kind: 'docked', systemId: toSystemId }`.
//     Per-route duration is a deterministic function of the (from, to) system
//     positions (`transitDurationTicks` below), looked up from a separate
//     table per fleets.md — never stored on the FleetLocation.
//   - **Build-queue progress (minimal)**: planets with non-empty queues
//     decrement `queue[0].ticksRemaining`; on hitting 0 the head pops and a
//     fresh `ShipInstance` of the configured class is appended to the
//     planet's garrison. Completed ships sit in garrison until the player
//     issues `deploy-garrison` (galaxy-commands.md).
//   - **Income + maintenance**: 1 Hz cadence economy phase per economy.md,
//     applied via `applyEconomyStep` after the capture step so ownership
//     flips on this tick are reflected in income. The bankruptcy step follows
//     (bankruptcy.ts).
//   - **Encounter detection**: per galaxy.md, encounter detection is a pure
//     function of galaxy state. Any system with ≥ 2 distinct factions
//     "present" (a docked fleet OR a non-empty owner garrison counts) and no
//     already-running encounter mints a new `Encounter`. Encounter id is
//     derived from `(systemId, tick)` — deterministic, unique because at most
//     one new encounter is spawned per (system, tick). The `battleSeed` is
//     `deriveBattleSeed(galaxy.rngSeed, encounter.id)` (the same FNV-1a
//     `core/seedBattle` uses), so every peer mints the same `Encounter` and
//     the same downstream `BattleConfig.seed`. New encounters are appended to
//     `next.encounters` in id-ascending order, and one `encounterEvents`
//     entry is emitted per new spawn; the host fans them onto `galaxyBus` as
//     `'encounter-spawned'` and calls `seedBattle` +
//     `SceneManager.spawnBattle` from there. Existing encounters in
//     `galaxy.encounters` carry forward unchanged until `applyBattleResult`
//     removes them.
//   - **Reinforcement detection**: (architecture.md, Between the map and a
//     battle): after fleet-transit advance, fleets that newly docked this
//     tick at a system with a **pre-existing** encounter (i.e., one carried
//     in from `galaxy.encounters` — NOT newly minted this same tick) AND
//     whose owner faction is a participant of that encounter, emit one
//     `ReinforcementArrivedEvent`. The host fans these onto `galaxyBus` as
//     `'reinforcement-arrived'`; the bridge calls
//     `SceneManager.getBattle(encounterId).addReinforcement(...)` which
//     spawns ship entities at the deterministic bounds edge for that faction
//     (battle.md — `(y, z)` jitter from `(battleSeed, arrivalTick,
//     shipInstanceId)`). Survivor fold-back extends naturally: the
//     reinforcement fleet is now docked at the encounter's system, so
//     `applyBattleResult`'s structural rule (fleets.md — every
//     docked-at-system + participant-faction fleet is "in battle") includes
//     it without an explicit map. Fleets that arrive at a system whose
//     encounter is being minted this same tick are picked up by `seedBattle`
//     instead — they participate via the normal spawn path, not the
//     reinforcement path.
//
// Not here:
//   - Applying a `time-control` change to the clock (host-only) — main.ts.
//   - View switcher UI / spectator camera handoff — ui/BattlesListPanel.ts.
//
// Determinism notes:
//   - Iteration over `galaxy.fleets` and `galaxy.planets` happens in
//     `id`-sorted ascending order before any per-collection write. The
//     scenarios factory already emits sorted lists; sorting again here is
//     a defensive invariant (a future direct-construction call site that
//     forgets to sort will not silently break replay).
//   - The encounter-detection grouping uses a `Map<systemId, Set<FactionId>>`
//     for collection but reads it back via sorted keys so the per-tick
//     encounter mint order is deterministic.
//   - No wall-clock reads, no `Math.random`, no transcendentals on the hot
//     path. `Math.ceil` / `Math.max` are integer-truncating helpers and
//     do not touch the suspect-list math.

import { hpForClass } from '@core/balance';
import type { SpeedMultiplier } from '@core/clock';
import { deriveBattleSeed } from '@core/seedBattle';
import type {
  Encounter,
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Hp,
  Planet,
  PlanetId,
  ShipClassId,
  ShipInstance,
  Vec2,
} from '@core/types';

import { buildSystemAdjacency } from './adjacency';
import { applyBankruptcyStep } from './bankruptcy';
import type { BuildQueuedEvent } from './buildQueue';
import type { EncounterSpawnedEvent, ReinforcementArrivedEvent } from './bus';
import {
  applyCaptureStep,
  type CaptureProgressEvent,
  type PlanetCapturedEvent,
  type ShipAttritionEvent,
} from './capture';
import type { CommandTraceEntry, IssuedGalaxyCommand, PeerId } from './commands';
import { applyEconomyStep } from './economy';
import { applyOccupationStep } from './occupation';
import { applyRegenStep } from './regen';
import { applyCommandsInOrder } from './reducerOrder';
import { detectVictory, type FactionEliminatedEvent, type GameVictoryEvent } from './victory';

// Route-duration constant. Keeping it local avoids cluttering
// `core/balance.ts` with an unused-by-other-modules tunable. Formula is
// `ceil(sqDist / N)` so a SMALLER N yields LONGER transit. At the armistice
// grid scale (CELL_SIZE=100), an adjacent-system hop has sqDist ≈ 10000 and
// resolves to ≈ 162 ticks (≈ 5.4 s at 30 Hz); a long-range hop with sqDist ≈
// 90000 resolves to ≈ 1452 ticks (≈ 48 s) — within the 5–60 s tactical window
// the conquest loop is built around. Slow enough to give defenders meaningful
// reaction time.
const TRANSIT_TICKS_PER_SQDIST = 62;

/**
 * Event emitted by `advancePlanetBuildQueue` when a queue head's
 * `ticksRemaining` reaches 0 and the resulting `ShipInstance` is appended
 * to the planet's garrison (economy.md). Host fans these onto `audioBus`
 * as `'build.complete'` for the chime (audio.md).
 */
export type BuildCompleteEvent = {
  readonly planetId: PlanetId;
  readonly shipClass: ShipClassId;
};

export type GalaxyTickResult = {
  readonly next: GalaxyState;
  // New `Encounter`s minted this tick. The host fans these onto
  // `galaxyBus` as `'encounter-spawned'`, then calls `seedBattle(galaxy,
  // encounter)` + `SceneManager.spawnBattle(config, encounter.id)`.
  // Sorted by `encounter.id` ascending — encounters are minted in
  // `systemId`- ascending order and the id format
  // `'encounter::<systemId>::tick-<T>'` preserves that sort under
  // lexicographic compare.
  readonly encounterEvents: readonly EncounterSpawnedEvent[];
  // `planet.captured` events fire whenever a planet's `ownerId`
  // transitions during the capture step (Owned(X) → Unowned half-step OR
  // Unowned → Owned(Y) claim). Sorted by `planetId` ascending — the
  // capture step iterates planets in id order, so events accumulate in
  // that order. Host fans these onto `galaxyBus` as `'planet-captured'`
  // for audio (audio.md) and any other render-side observers.
  readonly capturedEvents: readonly PlanetCapturedEvent[];
  // `capture.progress` events fire once per planet whose capture progress
  // *advanced* this tick (eligible-capturer branch only — see
  // `capture.ts` `CaptureProgressEvent`). Sorted by `planetId` ascending.
  // Host fans these onto `audioBus` as `'capture.progress'`; the audio
  // subscriber throttles per-planet (audio.md) so the sim emits at full
  // cadence and the throttle window lives render-side.
  readonly captureProgressEvents: readonly CaptureProgressEvent[];
  // One entry per ship that took capture attrition damage this tick
  // (every `captureAttritionTickInterval` ticks during active capture;
  // one ship per advancing planet per pulse, round-robin by ship id).
  // Sorted by `(planetId, shipId)` ascending. Render-side can pulse a
  // small "hit" cue and animate the ship's HP bar.
  readonly shipAttritionEvents: readonly ShipAttritionEvent[];
  // `build.queued` events fire once per `BuildOrder` appended to a
  // planet's queue this tick (economy.md). Host fans these onto
  // `audioBus` as `'build.queued'` for the chime.
  readonly buildQueuedEvents: readonly BuildQueuedEvent[];
  // `build.complete` events fire once per `BuildOrder` whose
  // `ticksRemaining` reached 0 this tick (economy.md). Host fans these
  // onto `audioBus` as `'build.complete'`.
  readonly buildCompleteEvents: readonly BuildCompleteEvent[];
  // Per-tick reducer trace for the build commands applied this tick. Each
  // entry records `(factionId, type, outcome, [reason])` — the host can
  // write the trace to `console.info` for replay diagnostics. Empty when
  // no commands were submitted.
  readonly commandTrace: readonly CommandTraceEntry[];
  // `time-control` reducer output. The latest applied multiplier this
  // tick (last-applied-wins per galaxy-commands.md), or `null` if no
  // `time-control` command was applied. Host's tick callback feeds the
  // non-null case into `clock.setMultiplier(...)`. Pure: changing the
  // multiplier is a clock-pacing concern, not a sim-state concern, so
  // this field is intentionally not nested under `next`.
  readonly appliedTimeMultiplier: SpeedMultiplier | null;
  // One entry per fleet that docked at a pre-existing-encounter system
  // this tick. Host fans these onto `galaxyBus` as
  // `'reinforcement-arrived'`; the bridge routes each event into the
  // matching `BattleScene.addReinforcement(...)`. Sorted by
  // `(encounterId, fleetId)` ascending so every peer emits in the same
  // order — battle-side spawn streams stay deterministic.
  readonly reinforcementEvents: readonly ReinforcementArrivedEvent[];
  // One entry per faction whose owned-planet count transitioned from >0
  // to 0 this tick (galaxy.md, Winning). Sorted by `factionId`
  // ascending — the simultaneous-elimination case requires
  // deterministic emission order across peers. Host fans these onto
  // `galaxyBus` as `'faction-eliminated'`; the autosave subscriber uses
  // them as one of the three autosave triggers.
  readonly eliminationEvents: readonly FactionEliminatedEvent[];
  // One entry when the count of non-eliminated factions transitions
  // from >1 to ≤1 (single-survivor → `winnerFactionId` = that faction;
  // all-zero draw → `winnerFactionId` = null per galaxy.md). At most
  // one entry per game (idempotent — once the count is at 1 or 0 the
  // `prev > 1` guard prevents re-firing). Host fans onto `galaxyBus` as
  // `'game-victory'`.
  readonly victoryEvents: readonly GameVictoryEvent[];
};

/**
 * Compute the per-route duration in ticks for a lane between two
 * systems whose XY galaxy-map positions are given. Pure integer-output
 * function of two `Vec2`s; deterministic across browsers / Node.
 *
 * Returns `Infinity` if either position is missing — defensive for the
 * scenario-factory-bug case (a transit referencing a non-existent
 * system): a stuck fleet shows the bug, a fleet that snaps to a phantom
 * destination hides it.
 */
export function transitDurationTicks(from: Vec2 | undefined, to: Vec2 | undefined): number {
  if (from === undefined || to === undefined) return Infinity;
  const dx = from.x - to.x;
  const dy = from.y - to.y;
  const sq = dx * dx + dy * dy;
  return Math.max(1, Math.ceil(sq / TRANSIT_TICKS_PER_SQDIST));
}

/**
 * Advance the galaxy by exactly one tick. Pure: does not mutate `galaxy`,
 * does not touch the bus (the host fans `encounterEvents` onto `galaxyBus`
 * after applying `next`), and reads no wall-clock time. Same input ⇒
 * identical output on every peer.
 *
 * `commands` is the Scheduler-flattened, `(peerId asc, cmd-idx asc)`-
 * ordered list of galaxy commands committed at this tick
 * (galaxy-commands.md). `time-control` is host-only and applied at the end
 * of the tick. Default `[]` so tests can tick without a command list.
 *
 * `hostPeerId` is the peer id of the session host (galaxy-commands.md, Who
 * may do what). Only that peer's `time-control` commands apply; others are
 * dropped with a `'not-host'` trace entry. `null` (the default) drops
 * every `time-control` command — used by tests that have no Session.
 *
 * `currentTimeMultiplier` is the multiplier in effect at the *start*
 * of this tick. The host tracks this from each tick's
 * `appliedTimeMultiplier`. When 0, the reducer runs the command walk
 * normally (so build / route / time-control commands still apply — players
 * queue actions while paused) but skips every time-stepping pass: fleet
 * transit, build-queue advance, capture step, economy, bankruptcy,
 * encounter detection. `galaxy.tick` does NOT increment on a paused tick —
 * sim-time stops, so cadenced rules (1 Hz economy, capture progress,
 * transit duration) resume from where they paused with no lost or gained
 * ticks. The default is 1×, for callers (e.g. determinism tests, perf
 * harness) that don't pass a multiplier.
 */
export function galaxyTick(
  galaxy: GalaxyState,
  commands: readonly IssuedGalaxyCommand[] = [],
  hostPeerId: PeerId | null = null,
  currentTimeMultiplier: SpeedMultiplier = 1,
): GalaxyTickResult {
  // Single ordered walk over the Scheduler-flattened command list
  // (galaxy-commands.md). The walk dispatches each command (build /
  // route / cancel-route / deploy-garrison / split-fleet / merge-fleets
  // / transfer-ships / scuttle-* ) to its sub-reducer one at a time, in
  // the same `(peerId asc, cmd-idx asc)` order the Scheduler produced —
  // this is what makes cross-type races (e.g. route + split on the same
  // fleet) resolve under the strict ordering rule rather than by
  // command-type batch order. `time-control` is collected and applied
  // at end-of-tick after every other command per galaxy-commands.md.
  //
  // Routes / cancels are applied BEFORE the downstream fleet-transit
  // advance so a route issued this tick gets its first +1 progress
  // increment this tick (mirrors how a queue-build appended this tick
  // has its head's ticksRemaining decremented this tick — symmetric
  // "command lands, then progress runs"). A cancel-route issued this
  // tick lands the fleet back at its source before transit advance —
  // the transit-advance pass sees a docked fleet and skips it.
  const commandWalk = applyCommandsInOrder(
    {
      factions: galaxy.factions,
      planets: galaxy.planets,
      fleets: galaxy.fleets,
      hyperlanes: galaxy.hyperlanes,
      encounters: galaxy.encounters,
    },
    commands,
    galaxy.tick + 1,
    hostPeerId,
  );

  // galaxy-commands.md. When the current multiplier is 0 the gate
  // continues to advance (clock paces simCb at base rate so the Session
  // keeps draining `localPending`), but the reducer's time-stepping
  // passes all skip. galaxy.tick is held constant — sim-time stops, so
  // cadenced rules (1 Hz economy, capture progress, transit duration)
  // resume from where they paused. The command walk above already
  // applied this tick's commands (build/route/time-control etc.) so a
  // player can queue actions while paused and the unpause command can
  // land in the very same tick that pause ends.
  if (currentTimeMultiplier === 0) {
    return {
      next: {
        ...galaxy,
        factions: commandWalk.factions,
        planets: commandWalk.planets,
        fleets: commandWalk.fleets,
      },
      encounterEvents: [],
      capturedEvents: [],
      captureProgressEvents: [],
      shipAttritionEvents: [],
      buildQueuedEvents: commandWalk.buildQueuedEvents,
      buildCompleteEvents: [],
      commandTrace: commandWalk.trace,
      appliedTimeMultiplier: commandWalk.appliedTimeMultiplier,
      reinforcementEvents: [],
      // Paused tick: no capture step runs, so no `ownerId` can flip.
      // The elimination/victory predicate is unchanged from the prior
      // tick — emit nothing rather than re-evaluating against an
      // identity-mapped state.
      eliminationEvents: [],
      victoryEvents: [],
    };
  }

  // Garrison promotion is now a player-issued `deploy-garrison`
  // command (handled inside the command walk above) — the v0 per-tick
  // rally auto-launch rule is gone. Builds still settle into garrison
  // via `advancePlanetBuildQueue` below; the player decides when those
  // ships leave the planet.
  const systemPositions = systemPositionMap(galaxy);

  // Multi-hop continuation: a fleet that docked at an intermediate waypoint
  // (it carries a non-empty `route`) launches its next leg here — UNLESS it is
  // engaged in a battle at that system, in which case the journey halts and
  // `route` is cleared. Runs BEFORE `advanceFleetTransit` so a continued leg
  // advances one tick this turn (matching a freshly-routed fleet), and on the
  // PRE-tick encounter set (`galaxy.encounters`) so an encounter minted last
  // tick — when the fleet first docked at the hostile waypoint — is visible
  // here. Fleets that arrive THIS tick are still in transit at this point
  // (they dock in `advanceFleetTransit` below) and so are not double-launched.
  const routedFleets = advanceRoutedDockedFleets(
    commandWalk.fleets,
    galaxy.hyperlanes,
    galaxy.encounters,
  );

  const sortedFleets = [...routedFleets].sort(compareById);
  const newFleets: Fleet[] = sortedFleets.map((fleet) =>
    advanceFleetTransit(fleet, systemPositions),
  );

  // Reinforcement detection. A fleet that newly docked this tick at a
  // system carrying a **pre-existing** encounter (sourced from
  // `galaxy.encounters` — not newly minted below) AND whose faction is a
  // participant of that encounter emits a `ReinforcementArrivedEvent`.
  // `galaxy.encounters` (the pre-tick set) is the correct lookup: a fleet
  // arriving at a system whose first encounter is being minted this same
  // tick must NOT also be flagged as a reinforcement — `seedBattle` will
  // pick it up via the normal post-transit-docked spawn path. Sorted by
  // `(encounterId, fleetId)` ascending so peers emit in the same order.
  const reinforcementEvents = detectReinforcements(
    sortedFleets,
    newFleets,
    galaxy.encounters,
    galaxy.tick + 1,
  );

  const sortedPlanets = [...commandWalk.planets].sort(compareById);
  const buildCompleteEvents: BuildCompleteEvent[] = [];
  const planetsAfterBuild = sortedPlanets.map((planet) =>
    advancePlanetBuildQueue(planet, buildCompleteEvents),
  );
  // Capture step (advance + transitions). Runs after fleet-transit +
  // build-queue advance so a fleet that arrives this tick contributes to
  // capture this tick (matches encounter detection below). The capture
  // step also fires ownership transitions on `progress >= 1`, clears the
  // build queue on transitions (economy.md), and emits
  // `PlanetCapturedEvent`s for each transition (audio.md). Pass
  // `galaxy.tick + 1` as the post-advance tick so the round-robin
  // attrition selection is keyed to the tick the capture step represents.
  // The result's `fleets` reflects any ships destroyed / fleets emptied
  // by attrition and replaces `newFleets` for all downstream reducers.
  const captureResult = applyCaptureStep(planetsAfterBuild, newFleets, galaxy.tick + 1);
  const fleetsAfterCapture: readonly Fleet[] = captureResult.fleets;

  // Occupation phase. Runs between capture and economy so a world claimed
  // THIS tick is already seeded to full resistance and its (negative)
  // effective income is reflected on this tick's economy fire. Seeds
  // resistance on `PlanetCapturedEvent` claims, clears it on the decapture
  // half-step, and decays owned worlds on the 1 Hz cadence (faster when
  // garrisoned — `fleetsAfterCapture` supplies docked owner presence).
  // `newPlanets` (and thus every downstream consumer — economy, encounter /
  // victory detection, committed state) is this reducer's output.
  const occupiedPlanets: Planet[] = applyOccupationStep(
    captureResult.planets,
    fleetsAfterCapture,
    captureResult.events,
    galaxy.tick + 1,
  ) as Planet[];

  // Docked-repair phase (ship HP regen — galaxy/regen.ts). Runs after the
  // capture step so a world claimed THIS tick already counts as friendly
  // (and a world that flipped away stops healing the same tick), and reads
  // the PRE-tick encounter set (`galaxy.encounters`) — same causal posture
  // as routed-fleet hostile-waypoint detection above. 1 Hz cadence; heals
  // docked fleets + garrisons at friendly, peaceful worlds. Its outputs
  // (`fleetsAfterRegen`/`newPlanets`) feed every downstream consumer so the
  // committed state carries the healed HP.
  const regenResult = applyRegenStep(
    fleetsAfterCapture,
    occupiedPlanets,
    galaxy.encounters,
    galaxy.tick + 1,
  );
  const fleetsAfterRegen: readonly Fleet[] = regenResult.fleets;
  const newPlanets: readonly Planet[] = regenResult.planets;

  // Economy phase (income + upkeep, economy.md). Runs after the capture step
  // so `Planet.ownerId` flips on this tick are already reflected in the
  // per-faction `ownedCount` (a planet that decaptures on tick T contributes
  // 0 income to its previous owner from tick T onward). No-op on non-cadence
  // ticks; on cadence ticks (`(galaxy.tick + 1) % 30 === 0`) returns a fresh
  // array with each faction's `credits` adjusted. `commandWalk.factions`
  // already reflects this tick's enqueue/cancel credit moves — economy stacks
  // on top.
  const factionsAfterEconomy: readonly Faction[] = applyEconomyStep(
    commandWalk.factions,
    fleetsAfterRegen,
    newPlanets,
    galaxy.tick + 1,
  );

  // Bankruptcy phase (economy.md). Runs every tick (NOT gated by the 1 Hz
  // economy cadence) so the active-edge counter advances while credits hold
  // their predicate. The economy phase has already moved credits this tick
  // (on cadence ticks), so the bankruptcy predicate sees post-economy
  // values; on non-cadence ticks credits are unchanged from the prior tick
  // and the counter continues to accumulate the streak.
  const newFactions: readonly Faction[] = applyBankruptcyStep(factionsAfterEconomy);

  // Encounter detection. Pure function of the post-transit /
  // post-capture state: any system with ≥ 2 distinct factions present
  // and no already-running encounter mints a new `Encounter`. Sorted
  // iteration over systems + factions; ids are derived from `(systemId,
  // tick+1)` so every peer produces bit-identical encounters at the
  // same tick (sessions.md).
  const { newEncounters, encounterEvents } = detectEncounters(
    galaxy.encounters,
    fleetsAfterRegen,
    newPlanets,
    galaxy.tick + 1,
    galaxy.rngSeed,
  );
  const nextEncounters: readonly Encounter[] =
    newEncounters.length === 0
      ? galaxy.encounters
      : [...galaxy.encounters, ...newEncounters].sort(compareById);

  // Victory / elimination detection. Runs AFTER capture (the sole
  // owner-flip channel per economy.md) so `newPlanets` already reflects
  // this tick's ownership changes. `galaxy.planets` is the pre-tick
  // view; the transition is computed per-faction by comparing
  // owned-counts on both sides. Pure / id-sorted iteration — see
  // `victory.ts` for the rule table and determinism notes.
  const { eliminationEvents, victoryEvents } = detectVictory(
    newFactions,
    galaxy.planets,
    newPlanets,
    galaxy.tick + 1,
    galaxy.victoryRule,
  );

  return {
    next: {
      ...galaxy,
      tick: galaxy.tick + 1,
      factions: newFactions,
      fleets: fleetsAfterRegen,
      planets: newPlanets,
      encounters: nextEncounters,
    },
    encounterEvents,
    capturedEvents: captureResult.events,
    captureProgressEvents: captureResult.progressEvents,
    shipAttritionEvents: captureResult.attritionEvents,
    buildQueuedEvents: commandWalk.buildQueuedEvents,
    buildCompleteEvents,
    commandTrace: commandWalk.trace,
    appliedTimeMultiplier: commandWalk.appliedTimeMultiplier,
    reinforcementEvents,
    eliminationEvents,
    victoryEvents,
  };
}

// -----------------------------------------------------------------------------
// Fleet transit
// -----------------------------------------------------------------------------

function advanceFleetTransit(fleet: Fleet, systemPositions: ReadonlyMap<string, Vec2>): Fleet {
  if (fleet.location.kind !== 'transit') return fleet;
  const advancedProgress = fleet.location.transitProgress + 1;
  const duration = transitDurationTicks(
    systemPositions.get(fleet.location.fromSystemId),
    systemPositions.get(fleet.location.toSystemId),
  );
  if (advancedProgress >= duration) {
    // Arrival docks the fleet at the leg's target. Any remaining `route` is
    // left intact — `advanceRoutedDockedFleets` picks it up next tick (after
    // this tick's capture / encounter detection has had a chance to fire at
    // the waypoint), continuing or halting the journey accordingly.
    return {
      ...fleet,
      location: { kind: 'docked', systemId: fleet.location.toSystemId },
    };
  }
  return {
    ...fleet,
    location: { ...fleet.location, transitProgress: advancedProgress },
  };
}

/**
 * Continue (or halt) multi-hop journeys for fleets that are docked at an
 * intermediate waypoint with a non-empty `route`. Pure: returns the input
 * array by reference when no fleet carries a pending route.
 *
 * For each such docked fleet, id-iteration-order-independent (the map is a
 * plain `.map`, output order = input order; the caller sorts afterward):
 *   - engaged in a battle at the current system → HALT: clear `route`, stay
 *     docked (the fleet is structurally in that battle per fleets.md).
 *   - otherwise → launch the next leg toward `route[0]` with
 *     `transitProgress: 0` and carry `route.slice(1)`.
 *
 * Determinism: builds adjacency + engaged-by-system as `Set.has` lookup tables
 * (never iterated for a decision); no wall-clock, no `Math.random`.
 */
function advanceRoutedDockedFleets(
  fleets: readonly Fleet[],
  hyperlanes: GalaxyState['hyperlanes'],
  encounters: readonly Encounter[],
): readonly Fleet[] {
  let hasRouted = false;
  for (const f of fleets) {
    if (f.location.kind === 'docked' && f.route !== undefined && f.route.length > 0) {
      hasRouted = true;
      break;
    }
  }
  if (!hasRouted) return fleets;

  const adjacency = buildSystemAdjacency(hyperlanes);
  const engagedAtSystem = buildEngagedFactionsBySystem(encounters);

  return fleets.map((fleet) => {
    if (fleet.location.kind !== 'docked') return fleet;
    const route = fleet.route;
    if (route === undefined || route.length === 0) return fleet;
    const systemId = fleet.location.systemId;
    const engaged = engagedAtSystem.get(systemId);
    if (engaged !== undefined && engaged.has(fleet.ownerFactionId)) {
      return { ...fleet, route: undefined };
    }
    const nextHop = route[0]!;
    // Defensive: the path was built on this graph, but guard against a graph
    // that changed out from under the route — halt rather than launch into a
    // lane that no longer exists.
    const neighbours = adjacency.get(systemId);
    if (neighbours === undefined || !neighbours.has(nextHop)) {
      return { ...fleet, route: undefined };
    }
    const rest = route.slice(1);
    return {
      ...fleet,
      location: {
        kind: 'transit',
        fromSystemId: systemId,
        toSystemId: nextHop,
        transitProgress: 0,
      },
      route: rest.length > 0 ? rest : undefined,
    };
  });
}

/**
 * `systemId → set of factions engaged in an active encounter there`. Lookup-
 * only (iteration order does not influence a sim decision), so the
 * determinism contract's iteration-order clause is not in play.
 */
function buildEngagedFactionsBySystem(
  encounters: readonly Encounter[],
): ReadonlyMap<string, ReadonlySet<FactionId>> {
  const m = new Map<string, Set<FactionId>>();
  for (const enc of encounters) {
    let bucket = m.get(enc.systemId);
    if (bucket === undefined) {
      bucket = new Set<FactionId>();
      m.set(enc.systemId, bucket);
    }
    for (const f of enc.participants) bucket.add(f);
  }
  return m;
}

// -----------------------------------------------------------------------------
// Build queue progress + completion
// -----------------------------------------------------------------------------

function advancePlanetBuildQueue(planet: Planet, completeEventsOut: BuildCompleteEvent[]): Planet {
  const queue = planet.production.queue;
  if (queue.length === 0) return planet;
  const head = queue[0]!;
  const nextTicks = head.ticksRemaining - 1;
  if (nextTicks > 0) {
    // In-progress: tick the head, leave the rest of the queue alone.
    const newQueue = [{ ...head, ticksRemaining: nextTicks }, ...queue.slice(1)];
    return { ...planet, production: { queue: newQueue } };
  }
  // Complete (economy.md). Pop the head, append a fresh `ShipInstance`
  // of the configured class to the garrison. Garrison is re-sorted by
  // id ascending per fleets.md. Emit a `build.complete` event so the
  // host can fan it onto `audioBus` (audio.md).
  const newQueue = queue.slice(1);
  const ship = spawnGarrisonShip(head.id, head.shipClass);
  const newGarrison: ShipInstance[] = [...planet.garrison, ship].sort(compareById);
  completeEventsOut.push({
    planetId: planet.id,
    shipClass: head.shipClass,
  });
  return {
    ...planet,
    production: { queue: newQueue },
    garrison: newGarrison,
  };
}

function spawnGarrisonShip(
  buildOrderId: string,
  shipClass: ShipInstance['shipClass'],
): ShipInstance {
  const max = hpForClass(shipClass);
  const hp: Hp = { current: max, max };
  return {
    // Derived from `BuildOrder.id` (pre-allocated client-side at
    // Session.submit time per economy.md / galaxy-commands.md), so the
    // resulting ship id is deterministic on every peer without the
    // reducer having to mint its own id.
    id: `ship-${buildOrderId}`,
    shipClass,
    hp,
    xp: 0,
  };
}

// -----------------------------------------------------------------------------
// Encounter detection
// -----------------------------------------------------------------------------

/**
 * Build the deterministic `Encounter.id` from `(systemId, tick)`. At
 * most one new encounter is spawned per (system, tick), so `(systemId,
 * tick)` is unique. The format is chosen so that lexicographic id sort
 * coincides with `(systemId asc, tick asc)` — which is the iteration
 * order the detection loop produces, so the appended `next.encounters`
 * array stays id-sorted without re-sorting.
 */
function encounterIdFor(systemId: string, tick: number): string {
  return `encounter::${systemId}::tick-${String(tick).padStart(10, '0')}`;
}

/**
 * Pure detection pass: returns the new `Encounter` rows for systems
 * that have ≥ 2 distinct factions present this tick and no
 * already-running encounter, plus one `EncounterSpawnedEvent` per row.
 *
 * "Faction present at a system" =
 *   - the faction owns a `docked` fleet at that system, OR
 *   - the faction owns the planet at that system AND its garrison is
 *     non-empty (garrison ships count as present).
 *
 * In-transit fleets are excluded per galaxy.md (in-transit fleets do
 * not count; only ships at the system) — this matches what `seedBattle`
 * will collect for the resulting battle.
 */
function detectEncounters(
  prevEncounters: readonly Encounter[],
  fleets: readonly Fleet[],
  planets: readonly Planet[],
  currentTick: number,
  rngSeed: number,
): {
  readonly newEncounters: readonly Encounter[];
  readonly encounterEvents: readonly EncounterSpawnedEvent[];
} {
  // Index existing encounters by system so we don't double-spawn while
  // a battle is still running at the same system (arrivals join the
  // existing encounter as reinforcements).
  const systemsWithRunningEncounter = new Set<string>();
  for (const e of prevEncounters) {
    systemsWithRunningEncounter.add(e.systemId);
  }

  const factionsPresent = new Map<string, Set<FactionId>>();
  const noteFaction = (systemId: string, factionId: FactionId): void => {
    let bucket = factionsPresent.get(systemId);
    if (bucket === undefined) {
      bucket = new Set<FactionId>();
      factionsPresent.set(systemId, bucket);
    }
    bucket.add(factionId);
  };

  // Fleets iterated in id-ascending order; the caller has already
  // id-sorted `fleets` (see `galaxyTick` above), but the Set-of-factions
  // collection is order-agnostic so we don't have to re-sort here.
  for (const fleet of fleets) {
    if (fleet.location.kind !== 'docked') continue;
    noteFaction(fleet.location.systemId, fleet.ownerFactionId);
  }
  // Garrison ships of the planet's owner. Per galaxy.md, garrison ships
  // count as "ships present" for their owner, so a Marshalate fleet
  // landing on a Charter planet whose only defender is the garrison
  // still triggers an encounter.
  for (const planet of planets) {
    if (planet.ownerId === null) continue;
    if (planet.garrison.length === 0) continue;
    noteFaction(planet.systemId, planet.ownerId);
  }

  // Sorted systemIds → deterministic mint order. The id format pins the
  // lexicographic sort to `(systemId asc, tick asc)`, so the resulting
  // encounter list stays id-sorted under simple append.
  const sortedSystemIds = [...factionsPresent.keys()].sort();
  const newEncounters: Encounter[] = [];
  const encounterEvents: EncounterSpawnedEvent[] = [];
  for (const systemId of sortedSystemIds) {
    if (systemsWithRunningEncounter.has(systemId)) continue;
    const present = factionsPresent.get(systemId)!;
    if (present.size < 2) continue;
    const participants: readonly FactionId[] = [...present].sort();
    const id = encounterIdFor(systemId, currentTick);
    const encounter: Encounter = {
      id,
      systemId,
      participants,
      startedAtTick: currentTick,
      battleSeed: deriveBattleSeed(rngSeed, id),
    };
    newEncounters.push(encounter);
    encounterEvents.push({ encounter });
  }
  return { newEncounters, encounterEvents };
}

// -----------------------------------------------------------------------------
// Reinforcement detection
// -----------------------------------------------------------------------------

/**
 * Diff `pre` (pre-transit-advance) and `post` (post-transit-advance) fleets
 * by `id`, find fleets that transitioned `transit → docked` this tick at a
 * system carrying a pre-existing `Encounter` whose participants include the
 * fleet's owner faction, and emit one event per matching arrival.
 *
 * Both arrays are id-sorted ascending (caller's contract — `galaxyTick`
 * sorts before calling). We walk in lockstep over the two id-sorted arrays
 * so the resulting events come out in `fleetId` order; events are then
 * sorted by `(encounterId, fleetId)` for the final emission order.
 *
 * Determinism: pure function of inputs; no Date.now, no Math.random.
 */
function detectReinforcements(
  preFleets: readonly Fleet[],
  postFleets: readonly Fleet[],
  prevEncounters: readonly Encounter[],
  arrivalTick: number,
): readonly ReinforcementArrivedEvent[] {
  // Index pre-existing encounters by systemId for O(1) lookup, carrying the
  // participants Set so we can check faction-is-participant in O(1) too.
  const encounterBySystem = new Map<string, { id: string; participants: Set<FactionId> }>();
  for (const e of prevEncounters) {
    encounterBySystem.set(e.systemId, {
      id: e.id,
      participants: new Set<FactionId>(e.participants),
    });
  }
  if (encounterBySystem.size === 0) return [];

  // Lockstep walk over the two id-sorted arrays. Both lists contain the
  // same fleet ids in the same order (the transit advance never adds or
  // removes a fleet), so a single index covers both. Defensive: if a
  // future reducer step changes that invariant, fall back to map-lookup.
  const events: ReinforcementArrivedEvent[] = [];
  const sameLengthSameIds =
    preFleets.length === postFleets.length && preFleets.every((f, i) => f.id === postFleets[i]!.id);
  if (sameLengthSameIds) {
    for (let i = 0; i < preFleets.length; i++) {
      const pre = preFleets[i] as Fleet;
      const post = postFleets[i] as Fleet;
      if (pre.location.kind !== 'transit') continue;
      if (post.location.kind !== 'docked') continue;
      const enc = encounterBySystem.get(post.location.systemId);
      if (enc === undefined) continue;
      if (!enc.participants.has(post.ownerFactionId)) continue;
      events.push({
        encounterId: enc.id,
        factionId: post.ownerFactionId,
        fleetId: post.id,
        arrivalTick,
        ships: post.ships,
      });
    }
  } else {
    const preById = new Map<string, Fleet>();
    for (const f of preFleets) preById.set(f.id, f);
    for (const post of postFleets) {
      if (post.location.kind !== 'docked') continue;
      const pre = preById.get(post.id);
      if (pre === undefined) continue;
      if (pre.location.kind !== 'transit') continue;
      const enc = encounterBySystem.get(post.location.systemId);
      if (enc === undefined) continue;
      if (!enc.participants.has(post.ownerFactionId)) continue;
      events.push({
        encounterId: enc.id,
        factionId: post.ownerFactionId,
        fleetId: post.id,
        arrivalTick,
        ships: post.ships,
      });
    }
  }
  if (events.length <= 1) return events;
  // Sort `(encounterId, fleetId)` ascending so the emission order is
  // deterministic across peers — battle-side spawn streams consume the
  // arrivals in this order, so any cross-peer drift here would diverge
  // the battle world hash.
  return events.slice().sort((a, b) => {
    if (a.encounterId < b.encounterId) return -1;
    if (a.encounterId > b.encounterId) return 1;
    if (a.fleetId < b.fleetId) return -1;
    if (a.fleetId > b.fleetId) return 1;
    return 0;
  });
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function systemPositionMap(galaxy: GalaxyState): ReadonlyMap<string, Vec2> {
  const map = new Map<string, Vec2>();
  for (const planet of galaxy.planets) {
    map.set(planet.systemId, planet.position);
  }
  return map;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
