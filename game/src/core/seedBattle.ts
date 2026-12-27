// seedBattle — galaxy → battle reducer (architecture.md, fleets.md).
//
// Pure function from (GalaxyState, Encounter) to a BattleConfig the battle sim
// can ingest without further galaxy-state lookups. Collects every docked
// participant ship at the encounter's system plus garrison ships of
// participating factions, packs them per faction, and stamps a deterministic
// per-encounter seed.
//
// Determinism contract:
//   - All iteration over fleets, ships, and garrisons is `id`-sorted ascending.
//   - The battle seed is derived from `(galaxy.rngSeed, encounter.id)` via a
//     32-bit FNV-1a hash — no transcendentals, integer ops only, identical
//     across browsers.
//   - No Date.now / Math.random / mutation of inputs.
//
// `systemContext` is the v1 default from `core/balance.ts` (§5):
// `defaultBattleBounds = 1000³` cube + `defaultBattleHazards = []` per
// battle.md.

import { defaultBattleSystemContext } from './balance';
import type {
  BattleConfig,
  BattleConfigFaction,
  Encounter,
  FactionId,
  GalaxyState,
  ShipInstance,
} from './types';

const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

/**
 * Derive a deterministic per-encounter battle seed from the galaxy's
 * RNG seed and the encounter id. FNV-1a 32-bit hash — integer-only,
 * identical across browsers per determinism.md. Exported so the galaxy
 * reducer (encounter spawn) can stamp the same seed onto
 * `Encounter.battleSeed` at detection time, and `seedBattle` here will
 * produce the same `BattleConfig.seed` if called later from the host's
 * encounter handoff path.
 */
export function deriveBattleSeed(rngSeed: number, encounterId: string): number {
  const input = `${rngSeed}::${encounterId}`;
  let hash = FNV_OFFSET_BASIS >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function seedBattle(galaxy: GalaxyState, encounter: Encounter): BattleConfig {
  const participantSet = new Set<FactionId>(encounter.participants);
  const shipsByFaction = new Map<FactionId, ShipInstance[]>();
  for (const factionId of encounter.participants) {
    shipsByFaction.set(factionId, []);
  }

  const sortedFleets = [...galaxy.fleets].sort(compareById);
  for (const fleet of sortedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    if (fleet.location.systemId !== encounter.systemId) continue;
    if (!participantSet.has(fleet.ownerFactionId)) continue;
    const bucket = shipsByFaction.get(fleet.ownerFactionId);
    if (!bucket) continue;
    const sortedShips = [...fleet.ships].sort(compareById);
    for (const ship of sortedShips) {
      bucket.push(ship);
    }
  }

  const sortedPlanets = [...galaxy.planets].sort(compareById);
  for (const planet of sortedPlanets) {
    if (planet.systemId !== encounter.systemId) continue;
    if (planet.ownerId === null) continue;
    if (!participantSet.has(planet.ownerId)) continue;
    const bucket = shipsByFaction.get(planet.ownerId);
    if (!bucket) continue;
    const sortedGarrison = [...planet.garrison].sort(compareById);
    for (const ship of sortedGarrison) {
      bucket.push(ship);
    }
  }

  const factions: BattleConfigFaction[] = encounter.participants.map((id) => ({
    id,
    ships: shipsByFaction.get(id) ?? [],
  }));

  return {
    seed: deriveBattleSeed(galaxy.rngSeed, encounter.id),
    factions,
    systemContext: {
      ...defaultBattleSystemContext,
      systemId: encounter.systemId,
    },
  };
}
