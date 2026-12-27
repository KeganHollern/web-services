import {
  PLANET_UPGRADES,
  planetUpgradeCost,
  defenseFloorFor,
  maxDefenseFloor,
} from '@core/balance';
import type { FactionId, PlanetModifierId } from '@core/types';
import type { CommandWalkInput } from '../reducerOrder';
import type { CommandTraceEntry, UpgradePlanetCommand } from '../commands';

export type PlanetUpgradeBlock =
  | 'invalid-payload'
  | 'planet-not-found'
  | 'not-owner'
  | 'already-installed'
  | 'maximum-defense'
  | 'system-contested'
  | 'insufficient-credits';

/** Shared by the command reducer and UI; only committed state authorizes a purchase. */
export function planetUpgradeBlock(
  state: Pick<CommandWalkInput, 'planets' | 'factions' | 'fleets' | 'encounters'>,
  factionId: FactionId,
  planetId: string,
  modifierId: PlanetModifierId,
): PlanetUpgradeBlock | null {
  if (!PLANET_UPGRADES.includes(modifierId)) return 'invalid-payload';
  const planet = state.planets.find((p) => p.id === planetId);
  if (planet === undefined) return 'planet-not-found';
  if (planet.ownerId !== factionId) return 'not-owner';
  if (planet.modifiers?.includes(modifierId)) return 'already-installed';
  if (modifierId === 'fortress' && defenseFloorFor(planet) >= maxDefenseFloor) {
    return 'maximum-defense';
  }
  if (
    (planet.captureProgress.factionId !== null && planet.captureProgress.factionId !== factionId) ||
    state.encounters.some((e) => e.systemId === planet.systemId) ||
    state.fleets.some(
      (f) =>
        f.ownerFactionId !== factionId &&
        f.location.kind === 'docked' &&
        f.location.systemId === planet.systemId,
    )
  )
    return 'system-contested';
  const faction = state.factions.find((f) => f.id === factionId);
  if (faction === undefined || faction.credits < planetUpgradeCost(modifierId)) {
    return 'insufficient-credits';
  }
  return null;
}

export function applyUpgradePlanetCommand(
  state: CommandWalkInput,
  factionId: FactionId,
  payload: UpgradePlanetCommand['payload'],
): Pick<CommandWalkInput, 'planets' | 'factions'> & { readonly trace: CommandTraceEntry } {
  const reason =
    payload == null
      ? 'invalid-payload'
      : planetUpgradeBlock(state, factionId, payload.planetId, payload.modifierId);
  if (reason !== null) {
    return {
      planets: state.planets,
      factions: state.factions,
      trace: { factionId, type: 'upgrade-planet', outcome: 'no-op', reason },
    };
  }
  return {
    planets: state.planets.map((p) =>
      p.id === payload.planetId
        ? { ...p, modifiers: [...(p.modifiers ?? []), payload.modifierId].sort() }
        : p,
    ),
    factions: state.factions.map((f) =>
      f.id === factionId ? { ...f, credits: f.credits - planetUpgradeCost(payload.modifierId) } : f,
    ),
    trace: { factionId, type: 'upgrade-planet', outcome: 'applied' },
  };
}
