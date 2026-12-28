// `deploy-garrison` reducer.
//
// Per docs/galaxy-commands.md: promotes the entire `Planet.garrison` to a
// new docked fleet at the planet's system. Replaces the v0 rally
// auto-launch rule with an explicit player-issued verb — the player now
// decides when and whether garrison ships leave the planet, and the
// destination is set by a follow-up `route-fleet` command (no
// adjacency-bypass; same vocabulary as every other fleet movement).
//
// All-or-nothing: there is no per-ship subset. Players who want fine-
// grained dispatch compose `deploy-garrison` with `split-fleet` and/or
// `scuttle-ships` on the resulting fleet.
//
// Validations (in order):
//   1. Source planet exists. Unknown id → no-op (`'planet-not-found'`).
//   2. Source planet owned by the issuing faction. Otherwise → no-op
//      (`'not-owner'`).
//   3. Garrison non-empty — deploying nothing has no meaningful semantics
//      (`'garrison-empty'`).
//   4. `newFleetId` is not already in `fleetsById` — pre-allocated
//      collision is a session-layer bug; the reducer no-ops with a
//      `'fleet-id-collision'` trace rather than overwriting another
//      fleet (mirror of split-fleet's collision guard).
//
// **Determinism**: pure function. Returns the input `planets` / `fleets`
// arrays by reference when no command applied. When a deploy applies,
// both arrays are returned sorted ascending by id; the new fleet's
// `ships` list is the planet's garrison re-sorted (the garrison is
// already id-sorted by `tick.ts` `advancePlanetBuildQueue`, but the
// defensive sort here makes the invariant local).

import type { Fleet, FleetId, Planet, PlanetId } from '@core/types';

import type {
  CommandTraceEntry,
  DeployGarrisonCommandPayload,
  IssuedGalaxyCommand,
} from '../commands';

export type ApplyDeployGarrisonCommandsResult = {
  readonly planets: readonly Planet[];
  readonly fleets: readonly Fleet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `deploy-garrison` command in `commands` to (`planets`,
 * `fleets`), in input order. Pure: does not mutate inputs or their
 * elements. Returns the input arrays by reference when no command
 * mutated state.
 */
export function applyDeployGarrisonCommands(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyDeployGarrisonCommandsResult {
  if (commands.length === 0) {
    return { planets, fleets, trace: [] };
  }

  const planetsById = new Map<PlanetId, Planet>();
  for (const p of planets) planetsById.set(p.id, p);
  const fleetsById = new Map<FleetId, Fleet>();
  for (const f of fleets) fleetsById.set(f.id, f);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'deploy-garrison') continue;
    const result = applyOne(issued.factionId, issued.command.payload, planetsById, fleetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'deploy-garrison',
      outcome: result.outcome,
      ...(result.outcome === 'no-op' ? { reason: result.reason } : {}),
    });
  }

  return {
    planets: mutated ? sortedById([...planetsById.values()]) : planets,
    fleets: mutated ? sortedById([...fleetsById.values()]) : fleets,
    trace,
  };
}

type ApplyOneResult =
  | { readonly outcome: 'applied' }
  | { readonly outcome: 'no-op'; readonly reason: string };

function applyOne(
  factionId: string,
  payload: DeployGarrisonCommandPayload,
  planetsById: Map<PlanetId, Planet>,
  fleetsById: Map<FleetId, Fleet>,
): ApplyOneResult {
  const planet = planetsById.get(payload.planetId);
  if (planet === undefined) {
    return { outcome: 'no-op', reason: 'planet-not-found' };
  }
  if (planet.ownerId !== factionId) {
    return { outcome: 'no-op', reason: 'not-owner' };
  }
  if (planet.garrison.length === 0) {
    return { outcome: 'no-op', reason: 'garrison-empty' };
  }
  if (fleetsById.has(payload.newFleetId)) {
    return { outcome: 'no-op', reason: 'fleet-id-collision' };
  }

  fleetsById.set(payload.newFleetId, {
    id: payload.newFleetId,
    ownerFactionId: planet.ownerId,
    location: { kind: 'docked', systemId: planet.systemId },
    // Re-sort defensively — the garrison invariant is id-sorted ascending
    // per fleets.md / tick.ts advancePlanetBuildQueue, but the explicit
    // sort here means a future direct-construction call site that forgets
    // to sort will not silently break this reducer's output.
    ships: [...planet.garrison].sort(compareById),
  });
  planetsById.set(planet.id, { ...planet, garrison: [] });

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
