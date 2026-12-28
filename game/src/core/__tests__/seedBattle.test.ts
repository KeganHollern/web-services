// Round-trip tests for the two pure reducers that bridge galaxy ↔ battle.
//
// Covers:
//   - seedBattle collects docked participant ships + participant garrison ships,
//     sorted by id, into per-faction buckets in encounter.participants order.
//   - applyBattleResult folds survivors back into their original fleets/garrison
//     by id-match, drops non-survivors, removes wholly-destroyed fleets, and
//     removes the resolved encounter.
//   - Planet ownership and capture progress are unchanged across the round-trip
//     (architectural decoupling per galaxy.md — ownership is the capture rule's
//     job, not the battle reducer's).
//   - Same input → same output (determinism).
//   - Inputs are not mutated.
//   - Out-of-system ships and non-participant fleets are ignored by both functions.

import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';
import { applyBattleResult } from '../applyBattleResult';
import { seedBattle } from '../seedBattle';
import type {
  BattleResult,
  CaptureProgress,
  Encounter,
  Faction,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
} from '../types';

const charter = 'charter';
const marshalate = 'marshalate';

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

function ship(id: string, hpCurrent = 80, xp = 0): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: hpCurrent, max: 80 },
    xp,
  };
}

function fleet(id: string, ownerFactionId: string, systemId: string, ships: ShipInstance[]): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

function planet(
  id: string,
  systemId: string,
  ownerId: string | null,
  garrison: ShipInstance[],
  captureProgress: CaptureProgress = { factionId: null, progress: 0 },
): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison,
    captureProgress,
    position: { x: 0, y: 0 },
  };
}

function makeGalaxy(): GalaxyState {
  // System 'sys-1' is the contested system. 'sys-2' holds an off-system fleet
  // that must NOT be pulled into the battle.
  const charterFleet = fleet('fleet-charter-a', charter, 'sys-1', [
    ship('ship-cha-1', 80),
    ship('ship-cha-2', 80),
  ]);
  const marshalateFleet = fleet('fleet-marshalate-a', marshalate, 'sys-1', [
    ship('ship-mar-1', 80),
    ship('ship-mar-2', 80),
    ship('ship-mar-3', 80),
  ]);
  // Off-system fleet: same faction as a participant, but at a different system.
  const charterOffSystem = fleet('fleet-charter-b', charter, 'sys-2', [ship('ship-cha-off', 80)]);
  // In-transit fleet at the encounter's destination — must be ignored.
  const charterInTransit: Fleet = {
    id: 'fleet-charter-c',
    ownerFactionId: charter,
    location: {
      kind: 'transit',
      fromSystemId: 'sys-2',
      toSystemId: 'sys-1',
      transitProgress: 5,
    },
    ships: [ship('ship-cha-trans', 80)],
  };

  const contestedPlanet = planet('planet-1', 'sys-1', charter, [ship('ship-cha-garr-1', 80)], {
    factionId: marshalate,
    progress: 0.42,
  });
  const offSystemPlanet = planet('planet-2', 'sys-2', charter, []);

  const encounter: Encounter = {
    id: 'enc-1',
    systemId: 'sys-1',
    participants: [charter, marshalate],
    startedAtTick: 100,
    battleSeed: 0x1234,
  };

  return {
    tick: 100,
    rngSeed: 42,
    era: 'armistice',
    factions: [charterFaction, marshalateFaction],
    planets: [contestedPlanet, offSystemPlanet],
    fleets: [charterFleet, marshalateFleet, charterOffSystem, charterInTransit],
    hyperlanes: [],
    encounters: [encounter],
    techState: { [charter]: {}, [marshalate]: {} },
    victoryRule: 'eliminate',
  };
}

describe('seedBattle', () => {
  test('collects docked participant ships and garrison, sorted by id', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;

    const config = seedBattle(galaxy, encounter);

    expect(config.factions).toHaveLength(2);
    expect(config.factions[0]?.id).toBe(charter);
    expect(config.factions[1]?.id).toBe(marshalate);

    // Charter: 2 fleet ships + 1 garrison ship. Marshalate: 3 fleet ships.
    const charterShipIds = config.factions[0]!.ships.map((s) => s.id);
    expect(charterShipIds).toEqual(['ship-cha-1', 'ship-cha-2', 'ship-cha-garr-1']);

    const marshalateShipIds = config.factions[1]!.ships.map((s) => s.id);
    expect(marshalateShipIds).toEqual(['ship-mar-1', 'ship-mar-2', 'ship-mar-3']);
  });

  test('ignores off-system, in-transit, and non-participant ships', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;
    const config = seedBattle(galaxy, encounter);

    const allShipIds = config.factions.flatMap((f) => f.ships.map((s) => s.id));
    expect(allShipIds).not.toContain('ship-cha-off'); // sys-2
    expect(allShipIds).not.toContain('ship-cha-trans'); // in transit
  });

  test('emits the documented stub bounds and empty hazards', () => {
    const galaxy = makeGalaxy();
    const config = seedBattle(galaxy, galaxy.encounters[0]!);
    expect(config.systemContext.hazards).toEqual([]);
    expect(config.systemContext.bounds).toEqual({
      min: { x: -500, y: -500, z: -500 },
      max: { x: 500, y: 500, z: 500 },
    });
  });

  test('battle seed is deterministic from (galaxy.rngSeed, encounter.id)', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;

    const a = seedBattle(galaxy, encounter);
    const b = seedBattle(galaxy, encounter);
    expect(a.seed).toBe(b.seed);

    // Differs when rngSeed differs.
    const c = seedBattle({ ...galaxy, rngSeed: 43 }, encounter);
    expect(c.seed).not.toBe(a.seed);

    // Differs when encounter.id differs.
    const d = seedBattle(galaxy, { ...encounter, id: 'enc-2' });
    expect(d.seed).not.toBe(a.seed);
  });

  test('iteration order is independent of input fleet ordering (sorted by id)', () => {
    const galaxy = makeGalaxy();
    const reordered: GalaxyState = {
      ...galaxy,
      fleets: [...galaxy.fleets].reverse(),
      planets: [...galaxy.planets].reverse(),
    };
    const a = seedBattle(galaxy, galaxy.encounters[0]!);
    const b = seedBattle(reordered, reordered.encounters[0]!);
    expect(a).toEqual(b);
  });

  test('does not mutate inputs', () => {
    const galaxy = makeGalaxy();
    const beforeFleetCount = galaxy.fleets.length;
    const beforeFirstFleetShips = galaxy.fleets[0]!.ships.length;
    seedBattle(galaxy, galaxy.encounters[0]!);
    expect(galaxy.fleets.length).toBe(beforeFleetCount);
    expect(galaxy.fleets[0]!.ships.length).toBe(beforeFirstFleetShips);
  });
});

describe('applyBattleResult', () => {
  test('folds survivors back to their original fleets and garrison by id-match', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;
    const config = seedBattle(galaxy, encounter);

    // Construct a result: charter loses ship-cha-1; marshalate lose ship-mar-2 and ship-mar-3.
    // Survivors carry updated hp/xp.
    const charterSurvivors: ShipInstance[] = config.factions[0]!.ships.filter(
      (s) => s.id !== 'ship-cha-1',
    ).map((s) => ({ ...s, hp: { ...s.hp, current: 40 }, xp: s.xp + 1 }));
    const marshalateSurvivors: ShipInstance[] = config.factions[1]!.ships.filter(
      (s) => s.id === 'ship-mar-1',
    ).map((s) => ({ ...s, hp: { ...s.hp, current: 10 }, xp: s.xp + 1 }));

    const result: BattleResult = {
      encounterId: encounter.id,
      survivors: [
        { factionId: charter, ships: charterSurvivors },
        { factionId: marshalate, ships: marshalateSurvivors },
      ],
      outcome: 'side-wiped',
      durationTicks: 600,
    };

    const next = applyBattleResult(galaxy, result);

    // Charter fleet now has ship-cha-2 only (cha-1 destroyed, cha-garr-1 was garrison).
    const charterFleet = next.fleets.find((f) => f.id === 'fleet-charter-a')!;
    expect(charterFleet.ships.map((s) => s.id)).toEqual(['ship-cha-2']);
    expect(charterFleet.ships[0]!.hp.current).toBe(40);
    expect(charterFleet.ships[0]!.xp).toBe(1);

    // Marshalate fleet now has ship-mar-1 only (others destroyed).
    const marshalateFleet = next.fleets.find((f) => f.id === 'fleet-marshalate-a')!;
    expect(marshalateFleet.ships.map((s) => s.id)).toEqual(['ship-mar-1']);
    expect(marshalateFleet.ships[0]!.hp.current).toBe(10);

    // Off-system and in-transit charter fleets are untouched.
    expect(next.fleets.find((f) => f.id === 'fleet-charter-b')!.ships.map((s) => s.id)).toEqual([
      'ship-cha-off',
    ]);
    expect(next.fleets.find((f) => f.id === 'fleet-charter-c')!.ships.map((s) => s.id)).toEqual([
      'ship-cha-trans',
    ]);

    // Garrison: ship-cha-garr-1 was a survivor → stays in garrison with updated hp.
    const contested = next.planets.find((p) => p.id === 'planet-1')!;
    expect(contested.garrison.map((s) => s.id)).toEqual(['ship-cha-garr-1']);
    expect(contested.garrison[0]!.hp.current).toBe(40);
  });

  test('removes a fleet whose ships were all destroyed', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;

    // Result: charter wiped (no survivors), marshalate keep one ship.
    const result: BattleResult = {
      encounterId: encounter.id,
      survivors: [
        { factionId: charter, ships: [] },
        {
          factionId: marshalate,
          ships: [{ ...ship('ship-mar-1', 5, 1) }],
        },
      ],
      outcome: 'side-wiped',
      durationTicks: 600,
    };

    const next = applyBattleResult(galaxy, result);
    expect(next.fleets.find((f) => f.id === 'fleet-charter-a')).toBeUndefined();

    // Garrison ship-cha-garr-1 was in the battle and not in survivors → removed.
    const contested = next.planets.find((p) => p.id === 'planet-1')!;
    expect(contested.garrison).toEqual([]);
  });

  test('removes the resolved encounter and leaves others intact', () => {
    const galaxy0 = makeGalaxy();
    const otherEncounter: Encounter = {
      id: 'enc-2',
      systemId: 'sys-2',
      participants: [charter, marshalate],
      startedAtTick: 100,
      battleSeed: 0x9999,
    };
    const galaxy: GalaxyState = {
      ...galaxy0,
      encounters: [...galaxy0.encounters, otherEncounter],
    };

    const result: BattleResult = {
      encounterId: 'enc-1',
      survivors: [
        { factionId: charter, ships: [] },
        { factionId: marshalate, ships: [] },
      ],
      outcome: 'mutual-destruction',
      durationTicks: 700,
    };

    const next = applyBattleResult(galaxy, result);
    expect(next.encounters.map((e) => e.id)).toEqual(['enc-2']);
  });

  test('round-trip leaves planet ownership and captureProgress unchanged', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;
    const config = seedBattle(galaxy, encounter);

    // Charter wins decisively — every charter ship survives, every marshalate ship destroyed.
    const result: BattleResult = {
      encounterId: encounter.id,
      survivors: [
        { factionId: charter, ships: config.factions[0]!.ships },
        { factionId: marshalate, ships: [] },
      ],
      outcome: 'side-wiped',
      durationTicks: 800,
    };

    const before = galaxy.planets.find((p) => p.id === 'planet-1')!;
    const next = applyBattleResult(galaxy, result);
    const after = next.planets.find((p) => p.id === 'planet-1')!;

    // Architectural decoupling: applyBattleResult must not touch ownership.
    expect(after.ownerId).toBe(before.ownerId);
    expect(after.captureProgress).toEqual(before.captureProgress);
  });

  test('is deterministic — same input → same output', () => {
    const galaxy = makeGalaxy();
    const encounter = galaxy.encounters[0]!;
    const result: BattleResult = {
      encounterId: encounter.id,
      survivors: [
        { factionId: charter, ships: [ship('ship-cha-2', 30, 1)] },
        { factionId: marshalate, ships: [ship('ship-mar-1', 50, 1)] },
      ],
      outcome: 'side-wiped',
      durationTicks: 600,
    };
    const a = applyBattleResult(galaxy, result);
    const b = applyBattleResult(galaxy, result);
    expect(a).toEqual(b);
  });

  test('does not mutate inputs', () => {
    const galaxy = makeGalaxy();
    const beforeFleetCount = galaxy.fleets.length;
    const beforeEncounterCount = galaxy.encounters.length;
    const beforeFirstFleetShipCount = galaxy.fleets[0]!.ships.length;

    const result: BattleResult = {
      encounterId: galaxy.encounters[0]!.id,
      survivors: [
        { factionId: charter, ships: [] },
        { factionId: marshalate, ships: [] },
      ],
      outcome: 'mutual-destruction',
      durationTicks: 600,
    };

    applyBattleResult(galaxy, result);
    expect(galaxy.fleets.length).toBe(beforeFleetCount);
    expect(galaxy.encounters.length).toBe(beforeEncounterCount);
    expect(galaxy.fleets[0]!.ships.length).toBe(beforeFirstFleetShipCount);
  });

  test('no-op when the encounter id is not present in galaxy state', () => {
    const galaxy = makeGalaxy();
    const result: BattleResult = {
      encounterId: 'enc-unknown',
      survivors: [],
      outcome: 'side-wiped',
      durationTicks: 0,
    };
    const next = applyBattleResult(galaxy, result);
    expect(next).toBe(galaxy);
  });
});
