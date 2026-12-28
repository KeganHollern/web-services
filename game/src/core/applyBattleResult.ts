// applyBattleResult — battle → galaxy reducer (architecture.md, fleets.md).
//
// Pure function from (GalaxyState, BattleResult) to a NEW GalaxyState with:
//   - Surviving ships folded back into their original fleets by id-match
//     (ShipInstance.id is stable across the battle round-trip per fleets.md).
//   - Surviving garrison ships folded back into Planet.garrison by the same rule.
//   - Fleets that lost every ship in the battle removed (fleets.md invariant).
//   - The resolved Encounter removed.
//
// CRITICAL: this reducer does NOT modify Planet.ownerId or Planet.captureProgress.
// Per galaxy.md, ownership is a three-state machine (Owned(X) → Unowned → Owned(Y)) driven
// entirely by the per-tick capture rule. Winning the battle in orbit just means your ships
// are alone in the system; the capture rule then translates that into ownership over time.
//
// "Original fleet" is recovered structurally: every ship currently in a fleet
// docked at the encounter's system, owned by a participant faction, was part of
// the battle. Same for garrison ships of participant factions on planets at that
// system. Survivors replace their counterparts in place; non-survivors are dropped.
// This keeps the per-encounter ship→fleet map implicit rather than threading an extra data
// structure through GalaxyState.
//
// Reinforcement fold-back: a fleet whose transit completed at the encounter's system
// mid-battle is, by the time the BattleResult lands, already docked there with its faction in
// `encounter.participants`. The structural rule above naturally includes it — no explicit map
// extension is needed because the "ship→fleet" mapping is recovered from the post-tick galaxy
// state, not from a stored set captured at `seedBattle` time. Reinforcement survivors emitted
// by the BattleScene (`scene.ts` survivor emission walks every live entity with a
// `shipInstanceLink`, including those added via `addReinforcement`) fold into their
// reinforcement fleet by id-match here, with the same xp+1 rule.
//
// Determinism: pure transformation of input arrays into new arrays; no Date.now,
// no Math.random, no mutation of inputs.

import type {
  BattleResult,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
  ShipInstanceId,
} from './types';

export function applyBattleResult(galaxy: GalaxyState, result: BattleResult): GalaxyState {
  const encounter = galaxy.encounters.find((e) => e.id === result.encounterId);
  if (!encounter) return galaxy;

  const survivorById = new Map<ShipInstanceId, ShipInstance>();
  for (const side of result.survivors) {
    for (const ship of side.ships) {
      survivorById.set(ship.id, ship);
    }
  }

  const participantSet = new Set(encounter.participants);

  const foldShips = (ships: readonly ShipInstance[]): ShipInstance[] => {
    const out: ShipInstance[] = [];
    for (const ship of ships) {
      const survivor = survivorById.get(ship.id);
      if (survivor) out.push(survivor);
    }
    return out;
  };

  const newFleets: Fleet[] = [];
  for (const fleet of galaxy.fleets) {
    const inBattle =
      fleet.location.kind === 'docked' &&
      fleet.location.systemId === encounter.systemId &&
      participantSet.has(fleet.ownerFactionId);
    if (!inBattle) {
      newFleets.push(fleet);
      continue;
    }
    const folded = foldShips(fleet.ships);
    if (folded.length === 0) continue;
    newFleets.push({ ...fleet, ships: folded });
  }

  const newPlanets: Planet[] = galaxy.planets.map((planet) => {
    if (planet.systemId !== encounter.systemId) return planet;
    if (planet.ownerId === null) return planet;
    if (!participantSet.has(planet.ownerId)) return planet;
    if (planet.garrison.length === 0) return planet;
    return { ...planet, garrison: foldShips(planet.garrison) };
  });

  const newEncounters = galaxy.encounters.filter((e) => e.id !== result.encounterId);

  return {
    ...galaxy,
    fleets: newFleets,
    planets: newPlanets,
    encounters: newEncounters,
  };
}
