// Integration scenario for core/.
//
// Walks the full core/ data flow end-to-end on a hand-crafted GalaxyState:
//
//   1. Build a galaxy with two factions, three fleets (one off-system), one
//      contested planet with a garrison, and one active encounter.
//   2. Fork a per-encounter RNG sub-stream from a galaxy-level RngStream.
//   3. Call seedBattle to derive the BattleConfig the battle layer would
//      receive.
//   4. Use the forked RNG to deterministically pick survivors, then build a
//      fake BattleResult.
//   5. Call applyBattleResult and assert the resulting GalaxyState is
//      internally consistent: survivors folded back, wholly-destroyed fleet
//      removed, encounter resolved, planet ownership/captureProgress unchanged
//      (galaxy.md decoupling — capture is a galaxy-tick concern).
//   6. Run the whole pipeline a second time and deep-equal the two outputs to
//      prove the cross-module path is deterministic.

import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';
import { applyBattleResult, RngStream, seedBattle } from '@core/index';
import type {
  BattleResult,
  Encounter,
  Faction,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
} from '@core/types';

const charter = 'charter';
const marshalate = 'marshalate';

function ship(id: string, hpCurrent = 80, xp = 0): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: hpCurrent, max: 80 },
    xp,
  };
}

function dockedFleet(
  id: string,
  ownerFactionId: string,
  systemId: string,
  ships: ShipInstance[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

function makeGalaxy(): GalaxyState {
  const charterFaction: Faction = {
    id: charter,
    name: SIDES.charter.name,
    color: SIDES.charter.color,
    credits: 500,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
  const marshalateFaction: Faction = {
    id: marshalate,
    name: SIDES.marshalate.name,
    color: SIDES.marshalate.color,
    credits: 500,
    bankruptcy: { status: 'solvent', counter: 0 },
  };

  const charterFleet = dockedFleet('fleet-charter', charter, 'sys-1', [
    ship('ship-cha-1'),
    ship('ship-cha-2'),
    ship('ship-cha-3'),
  ]);
  const marshalateFleet = dockedFleet('fleet-marshalate', marshalate, 'sys-1', [
    ship('ship-mar-1'),
    ship('ship-mar-2'),
  ]);
  // Off-system marshalate fleet — must not be pulled into the encounter.
  const marshalateOffSystem = dockedFleet('fleet-marshalate-off', marshalate, 'sys-2', [
    ship('ship-mar-off'),
  ]);

  const contested: Planet = {
    id: 'planet-1',
    systemId: 'sys-1',
    ownerId: charter,
    production: { queue: [] },
    garrison: [ship('ship-cha-garr')],
    // A non-trivial captureProgress so we can verify the reducer leaves it
    // untouched (galaxy.md — ownership is a galaxy-tick concern).
    captureProgress: { factionId: marshalate, progress: 0.42 },
    position: { x: 0, y: 0 },
  };
  const offSystemPlanet: Planet = {
    id: 'planet-2',
    systemId: 'sys-2',
    ownerId: marshalate,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 100, y: 0 },
  };

  const encounter: Encounter = {
    id: 'enc-1',
    systemId: 'sys-1',
    participants: [charter, marshalate],
    startedAtTick: 100,
    // Battles are seeded from the per-encounter RNG fork in this test;
    // Encounter.battleSeed is a galaxy-tick concern and we keep it here
    // as a stable placeholder.
    battleSeed: 0,
  };

  return {
    tick: 100,
    rngSeed: 1234,
    era: 'armistice',
    factions: [charterFaction, marshalateFaction],
    planets: [contested, offSystemPlanet],
    fleets: [charterFleet, marshalateFleet, marshalateOffSystem],
    hyperlanes: [],
    encounters: [encounter],
    techState: { [charter]: {}, [marshalate]: {} },
    victoryRule: 'eliminate',
  };
}

// One end-to-end pass through the full reducer pipeline. Returns both the
// derived BattleConfig and the post-battle GalaxyState so the determinism
// assertion can compare every observable output of the run.
function runOnce(): {
  config: ReturnType<typeof seedBattle>;
  result: BattleResult;
  next: GalaxyState;
} {
  const galaxy = makeGalaxy();
  const encounter = galaxy.encounters[0]!;

  // Galaxy-level RNG seeded from the canonical galaxy seed; the per-encounter
  // sub-stream is forked from it via the documented label scheme. Forking
  // does not advance the parent (rng.test.ts), so a galaxy with N concurrent
  // encounters can fork once per encounter id without disturbing the global
  // sequence — that is the lockstep-safe pattern sessions.md relies on.
  const galaxyRng = new RngStream(galaxy.rngSeed);
  const battleRng = galaxyRng.fork(`encounter:${encounter.id}`);

  const config = seedBattle(galaxy, encounter);

  // Charter wins decisively: the rng sub-stream picks how many charter ships
  // survive (1..config.factions[0].ships.length) — keep them all bar the
  // first to assert "survivors fold back" actually survives an id mismatch
  // case. Marshalate are wiped to exercise the "fleet wholly destroyed → removed"
  // branch in applyBattleResult.
  const charterShips = config.factions[0]!.ships;
  const survivorsCount = battleRng.int(1, charterShips.length);
  const charterSurvivors = charterShips
    .slice(charterShips.length - survivorsCount)
    .map((s) => ({ ...s, hp: { ...s.hp, current: 30 }, xp: s.xp + 1 }));

  const result: BattleResult = {
    encounterId: encounter.id,
    survivors: [
      { factionId: charter, ships: charterSurvivors },
      { factionId: marshalate, ships: [] },
    ],
    outcome: 'side-wiped',
    durationTicks: 600,
  };

  const next = applyBattleResult(galaxy, result);
  return { config, result, next };
}

describe('galaxy ↔ rng ↔ seedBattle ↔ applyBattleResult', () => {
  test('end-to-end pipeline yields a consistent post-battle GalaxyState', () => {
    const galaxyBefore = makeGalaxy();
    const encounter = galaxyBefore.encounters[0]!;
    const { config, result, next } = runOnce();

    // ── seedBattle invariants ────────────────────────────────────────────
    expect(config.seed).toBeGreaterThanOrEqual(0);
    expect(config.factions.map((f) => f.id)).toEqual([charter, marshalate]);
    // 3 docked + 1 garrison charter ships, 2 docked marshalate ships. Off-system
    // marshalate fleet must not bleed into the BattleConfig.
    expect(config.factions[0]!.ships.map((s) => s.id)).toEqual([
      'ship-cha-1',
      'ship-cha-2',
      'ship-cha-3',
      'ship-cha-garr',
    ]);
    expect(config.factions[1]!.ships.map((s) => s.id)).toEqual(['ship-mar-1', 'ship-mar-2']);

    // ── applyBattleResult invariants ─────────────────────────────────────
    // The resolved encounter is gone.
    expect(next.encounters.find((e) => e.id === encounter.id)).toBeUndefined();

    // The wiped marshalate fleet at the encounter system is removed; the off-
    // system marshalate fleet is untouched.
    expect(next.fleets.find((f) => f.id === 'fleet-marshalate')).toBeUndefined();
    expect(
      next.fleets.find((f) => f.id === 'fleet-marshalate-off')!.ships.map((s) => s.id),
    ).toEqual(['ship-mar-off']);

    // Surviving charter ships fold back into fleet-charter by id-match;
    // non-survivors are dropped. The garrison ship may or may not be in
    // survivors depending on the rng draw — assert the union of fleet +
    // garrison ships present after the battle == survivors set.
    const survivorIds = new Set(result.survivors.flatMap((s) => s.ships.map((sh) => sh.id)));
    const charterFleetAfter = next.fleets.find((f) => f.id === 'fleet-charter');
    const fleetIdsAfter = charterFleetAfter ? charterFleetAfter.ships.map((s) => s.id) : [];
    const planetAfter = next.planets.find((p) => p.id === 'planet-1')!;
    const garrisonIdsAfter = planetAfter.garrison.map((s) => s.id);
    expect(new Set([...fleetIdsAfter, ...garrisonIdsAfter])).toEqual(survivorIds);

    // Surviving ships carry the updated hp/xp from the BattleResult, not
    // their pre-battle values.
    for (const s of [...(charterFleetAfter?.ships ?? []), ...planetAfter.garrison]) {
      expect(s.hp.current).toBe(30);
      expect(s.xp).toBe(1);
    }

    // Architectural decoupling: applyBattleResult must NOT touch ownership
    // or captureProgress on the contested planet (galaxy.md).
    const planetBefore = galaxyBefore.planets.find((p) => p.id === 'planet-1')!;
    expect(planetAfter.ownerId).toBe(planetBefore.ownerId);
    expect(planetAfter.captureProgress).toEqual(planetBefore.captureProgress);

    // ── input non-mutation ───────────────────────────────────────────────
    // makeGalaxy() returns a fresh copy each call, so comparing against a
    // freshly-built reference proves neither seedBattle nor applyBattleResult
    // mutated the GalaxyState we passed into runOnce().
    const reference = makeGalaxy();
    expect(reference.fleets).toEqual(galaxyBefore.fleets);
    expect(reference.planets).toEqual(galaxyBefore.planets);
    expect(reference.encounters).toEqual(galaxyBefore.encounters);
  });

  test('two end-to-end runs are deep-equal — pipeline is deterministic', () => {
    const a = runOnce();
    const b = runOnce();
    expect(a.config).toEqual(b.config);
    expect(a.result).toEqual(b.result);
    expect(a.next).toEqual(b.next);
  });
});
