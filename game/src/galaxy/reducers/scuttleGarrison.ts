// `scuttle-garrison` reducer — all-or-nothing garrison wipe. Companion
// to `scuttle-fleet` / `scuttle-ships` for the bankruptcy-recovery path
// where the player wants to shed maintenance burden on garrisoned ships
// without paying the "form a fleet first" detour.
//
// Symmetric with `deploy-garrison`: both verbs take the whole garrison
// (no per-ship subset). A player who wants to scuttle only some ships
// of a garrison runs `deploy-garrison` → `split-fleet` → `scuttle-fleet`
// on the smaller half (or `scuttle-ships` against the deployed fleet).
//
// Validations (in order):
//   1. Source planet exists. Unknown id → no-op (`'planet-not-found'`).
//   2. Source planet owned by the issuing faction. Otherwise → no-op
//      (`'not-owner'`).
//   3. Garrison non-empty (trace-symmetry with `deploy-garrison`: empty
//      garrison no-ops with `'garrison-empty'` rather than emitting a
//      useless 'applied').
//
// **Determinism**: pure function. Returns the input `planets` array by
// reference when no command mutated the planet set.

import type { Planet, PlanetId } from '@core/types';

import type {
  CommandTraceEntry,
  IssuedGalaxyCommand,
  ScuttleGarrisonCommandPayload,
} from '../commands';

export type ApplyScuttleGarrisonCommandsResult = {
  readonly planets: readonly Planet[];
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `scuttle-garrison` command in `commands` to `planets`, in
 * input order. Pure: does not mutate `planets` or its elements. Returns
 * the input array by reference when no command mutated the planet set.
 */
export function applyScuttleGarrisonCommands(
  planets: readonly Planet[],
  commands: readonly IssuedGalaxyCommand[],
): ApplyScuttleGarrisonCommandsResult {
  if (commands.length === 0) {
    return { planets, trace: [] };
  }

  const planetsById = new Map<PlanetId, Planet>();
  for (const p of planets) planetsById.set(p.id, p);

  let mutated = false;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'scuttle-garrison') continue;
    const result = applyOne(issued.factionId, issued.command.payload, planetsById);
    if (result.outcome === 'applied') mutated = true;
    trace.push({
      factionId: issued.factionId,
      type: 'scuttle-garrison',
      outcome: result.outcome,
      ...(result.outcome === 'no-op' ? { reason: result.reason } : {}),
    });
  }

  return {
    planets: mutated ? sortedById([...planetsById.values()]) : planets,
    trace,
  };
}

type ApplyOneResult =
  | { readonly outcome: 'applied' }
  | { readonly outcome: 'no-op'; readonly reason: string };

function applyOne(
  factionId: string,
  payload: ScuttleGarrisonCommandPayload,
  planetsById: Map<PlanetId, Planet>,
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

  planetsById.set(planet.id, { ...planet, garrison: [] });
  return { outcome: 'applied' };
}

function sortedById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}
