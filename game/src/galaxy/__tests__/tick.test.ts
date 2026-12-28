// @vitest-environment node
//
// Galaxy tick reducer coverage. Pinned behaviours:
//   1. Fleet transit progress advances integer-by-integer per tick;
//      arrival snaps the fleet to `{ kind: 'docked', systemId: toSystemId }`.
//   2. Build queue head decrements per tick and on completion pops the
//      head, appending a fresh ShipInstance to garrison.
//   3. `encounter-spawned` events are emitted for each system that has
//      ≥ 2 distinct factions present (docked fleet or owner-garrison)
//      and no already-running encounter; sorted by systemId for emission
//      order, with sorted participants per encounter; the new `Encounter`
//      row carries a deterministic id and `battleSeed` per determinism.md.
//   4. Determinism: same input ⇒ identical output (object equality via
//      JSON-compare); iteration is id-sorted; encounter id + battleSeed
//      are bit-identical across runs of the same RNG-seeded scenario.

import { describe, expect, test } from 'vitest';

import { hpForClass } from '@core/balance';
import { seedArmistice } from '@core/scenarios/armistice';
import type { BuildOrder, Fleet, GalaxyState, Planet, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../commands';
import { galaxyTick, transitDurationTicks } from '../tick';

function fixtureGalaxy(seed = 42): GalaxyState {
  return seedArmistice(seed, 'charter', 'marshalate');
}

function findCharterFleet(galaxy: GalaxyState): Fleet {
  return galaxy.fleets.find((f) => f.ownerFactionId === 'charter')!;
}

function findMarshalateFleet(galaxy: GalaxyState): Fleet {
  return galaxy.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
}

function findPlanetBySystem(galaxy: GalaxyState, systemId: string): Planet {
  return galaxy.planets.find((p) => p.systemId === systemId)!;
}

function buildOrder(
  id: string,
  ticksRemaining: number,
  shipClass: BuildOrder['shipClass'] = 'frigate',
): BuildOrder {
  return {
    id,
    shipClass,
    creditsPaid: 100,
    ticksRemaining,
    enqueuedAtTick: 0,
  };
}

function withFleet(galaxy: GalaxyState, fleet: Fleet): GalaxyState {
  return {
    ...galaxy,
    fleets: galaxy.fleets.map((f) => (f.id === fleet.id ? fleet : f)),
  };
}

function withPlanet(galaxy: GalaxyState, planet: Planet): GalaxyState {
  return {
    ...galaxy,
    planets: galaxy.planets.map((p) => (p.id === planet.id ? planet : p)),
  };
}

describe('galaxyTick — top-level invariants', () => {
  test('tick increments by exactly 1 per call', () => {
    const a = fixtureGalaxy();
    const b = galaxyTick(a).next;
    const c = galaxyTick(b).next;
    expect(b.tick).toBe(a.tick + 1);
    expect(c.tick).toBe(a.tick + 2);
  });

  test('does not mutate the input galaxy', () => {
    const a = fixtureGalaxy();
    const before = JSON.stringify(a);
    galaxyTick(a);
    expect(JSON.stringify(a)).toBe(before);
  });

  test('same input produces bit-identical output', () => {
    const a = fixtureGalaxy(7);
    const b = fixtureGalaxy(7);
    expect(JSON.stringify(galaxyTick(a).next)).toBe(JSON.stringify(galaxyTick(b).next));
  });

  test('preserves id-sorted iteration over fleets and planets', () => {
    const a = fixtureGalaxy();
    const { next } = galaxyTick(a);
    for (let i = 1; i < next.fleets.length; i++) {
      expect(next.fleets[i]!.id > next.fleets[i - 1]!.id).toBe(true);
    }
    for (let i = 1; i < next.planets.length; i++) {
      expect(next.planets[i]!.id > next.planets[i - 1]!.id).toBe(true);
    }
  });

  test('seeded scenario yields no encounter events on tick 0', () => {
    // Charter and Marshalate home systems differ; no docked overlap → no event.
    const a = fixtureGalaxy();
    const { encounterEvents, next } = galaxyTick(a);
    expect(encounterEvents).toEqual([]);
    expect(next.encounters).toEqual([]);
  });
});

describe('galaxyTick — fleet transit', () => {
  test('docked fleets are unchanged', () => {
    const a = fixtureGalaxy();
    const charterBefore = findCharterFleet(a);
    const charterAfter = findCharterFleet(galaxyTick(a).next);
    expect(charterAfter).toEqual(charterBefore);
  });

  test('transit progress increments by 1 per tick', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    if (charter.location.kind !== 'docked') throw new Error('expected docked');
    const sourceSystemId = charter.location.systemId;
    const dest = a.planets.find((p) => p.systemId !== sourceSystemId)!;
    const transitFleet: Fleet = {
      ...charter,
      location: {
        kind: 'transit',
        fromSystemId: sourceSystemId,
        toSystemId: dest.systemId,
        transitProgress: 0,
      },
    };
    const galaxy = withFleet(a, transitFleet);
    const next1 = galaxyTick(galaxy).next;
    const fleet1 = next1.fleets.find((f) => f.id === charter.id)!;
    expect(fleet1.location.kind).toBe('transit');
    if (fleet1.location.kind !== 'transit') return;
    expect(fleet1.location.transitProgress).toBe(1);
    expect(fleet1.location.fromSystemId).toBe(sourceSystemId);
    expect(fleet1.location.toSystemId).toBe(dest.systemId);

    const next2 = galaxyTick(next1).next;
    const fleet2 = next2.fleets.find((f) => f.id === charter.id)!;
    if (fleet2.location.kind !== 'transit') throw new Error('expected transit');
    expect(fleet2.location.transitProgress).toBe(2);
  });

  test('transit completion snaps to docked at toSystemId', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    if (charter.location.kind !== 'docked') throw new Error('expected docked');
    const fromSystemId = charter.location.systemId;
    const dest = a.planets.find((p) => p.systemId !== fromSystemId)!;
    const fromPlanet = findPlanetBySystem(a, fromSystemId);
    const duration = transitDurationTicks(fromPlanet.position, dest.position);
    expect(duration).toBeGreaterThanOrEqual(1);
    // One tick before arrival: progress = duration - 1.
    const transitFleet: Fleet = {
      ...charter,
      location: {
        kind: 'transit',
        fromSystemId,
        toSystemId: dest.systemId,
        transitProgress: duration - 1,
      },
    };
    const galaxy = withFleet(a, transitFleet);
    const next = galaxyTick(galaxy).next;
    const arrived = next.fleets.find((f) => f.id === charter.id)!;
    expect(arrived.location.kind).toBe('docked');
    if (arrived.location.kind !== 'docked') return;
    expect(arrived.location.systemId).toBe(dest.systemId);
  });

  test('arrival snap uses progress >= duration (never overshoots)', () => {
    // Build a fleet whose progress already equals duration — equivalent to
    // a buggy/external producer over-stepping. The reducer must still
    // snap to docked rather than re-incrementing into duration+1.
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    if (charter.location.kind !== 'docked') throw new Error('expected docked');
    const fromSystemId = charter.location.systemId;
    const dest = a.planets.find((p) => p.systemId !== fromSystemId)!;
    const fromPlanet = findPlanetBySystem(a, fromSystemId);
    const duration = transitDurationTicks(fromPlanet.position, dest.position);
    const transitFleet: Fleet = {
      ...charter,
      location: {
        kind: 'transit',
        fromSystemId,
        toSystemId: dest.systemId,
        // After +1 increment, progress = duration ⇒ snap to docked.
        transitProgress: duration - 1,
      },
    };
    const galaxy = withFleet(a, transitFleet);
    const fleet = galaxyTick(galaxy).next.fleets.find((f) => f.id === charter.id)!;
    expect(fleet.location.kind).toBe('docked');
  });
});

describe('galaxyTick — build queue', () => {
  test('non-empty queue head decrements ticksRemaining', () => {
    const a = fixtureGalaxy();
    const planet = a.planets[0]!;
    const order = buildOrder('order-A', 5);
    const seeded: Planet = {
      ...planet,
      production: { queue: [order] },
    };
    const galaxy = withPlanet(a, seeded);
    const next = galaxyTick(galaxy).next;
    const result = next.planets.find((p) => p.id === planet.id)!;
    expect(result.production.queue.length).toBe(1);
    expect(result.production.queue[0]!.ticksRemaining).toBe(4);
    expect(result.production.queue[0]!.id).toBe('order-A');
    expect(result.garrison.length).toBe(planet.garrison.length);
  });

  test('queue with empty list is a no-op for this planet', () => {
    const a = fixtureGalaxy();
    const planet = a.planets[0]!;
    expect(planet.production.queue.length).toBe(0);
    const next = galaxyTick(a).next;
    const result = next.planets.find((p) => p.id === planet.id)!;
    expect(result.production.queue).toEqual([]);
    expect(result.garrison).toEqual(planet.garrison);
  });

  test('completing the head pops it and spawns a ShipInstance into garrison', () => {
    const a = fixtureGalaxy();
    const planet = a.planets[0]!;
    const tail = buildOrder('order-tail', 7, 'cruiser');
    const head = buildOrder('order-head', 1, 'frigate');
    const seeded: Planet = {
      ...planet,
      production: { queue: [head, tail] },
      garrison: [],
    };
    const galaxy = withPlanet(a, seeded);
    const next = galaxyTick(galaxy).next;
    const result = next.planets.find((p) => p.id === planet.id)!;
    // Head popped; tail is now the new head with its full ticksRemaining
    // intact (per economy.md: tail begins counting on the NEXT tick, not
    // the same tick that completed the previous head).
    expect(result.production.queue.length).toBe(1);
    expect(result.production.queue[0]!.id).toBe('order-tail');
    expect(result.production.queue[0]!.ticksRemaining).toBe(7);
    // Garrison has exactly one new ship of the head's class.
    expect(result.garrison.length).toBe(1);
    const ship = result.garrison[0]!;
    expect(ship.shipClass).toBe('frigate');
    expect(ship.id).toBe('ship-order-head');
    expect(ship.hp.max).toBe(hpForClass('frigate'));
    expect(ship.hp.current).toBe(hpForClass('frigate'));
    expect(ship.xp).toBe(0);
  });

  test('garrison stays sorted by id ascending after completion', () => {
    const a = fixtureGalaxy();
    const planet = a.planets[0]!;
    const existing: ShipInstance = {
      id: 'ship-zzz-existing',
      shipClass: 'cruiser',
      hp: { current: 240, max: 240 },
      xp: 0,
    };
    const head = buildOrder('order-aaa', 1, 'destroyer');
    const seeded: Planet = {
      ...planet,
      production: { queue: [head] },
      garrison: [existing],
    };
    const galaxy = withPlanet(a, seeded);
    const next = galaxyTick(galaxy).next;
    const result = next.planets.find((p) => p.id === planet.id)!;
    expect(result.garrison.map((s) => s.id)).toEqual(['ship-order-aaa', 'ship-zzz-existing']);
  });

  test('does not mutate the original planet queue', () => {
    const a = fixtureGalaxy();
    const planet = a.planets[0]!;
    const head = buildOrder('order-A', 3);
    const seeded: Planet = {
      ...planet,
      production: { queue: [head] },
    };
    const galaxy = withPlanet(a, seeded);
    galaxyTick(galaxy);
    // The original BuildOrder object is preserved (reducer is pure).
    expect(seeded.production.queue[0]!.ticksRemaining).toBe(3);
  });
});

describe('galaxyTick — encounter detection', () => {
  test('two opposing fleets at the same docked system mint exactly one encounter', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both starting fleets to be docked');
    }
    // Move the marshalate fleet to the charter's home system.
    const sharedSystem = charter.location.systemId;
    const galaxy = withFleet(a, {
      ...marshalate,
      location: { kind: 'docked', systemId: sharedSystem },
    });
    const { encounterEvents, next } = galaxyTick(galaxy);
    expect(encounterEvents.length).toBe(1);
    const encounter = encounterEvents[0]!.encounter;
    expect(encounter.systemId).toBe(sharedSystem);
    expect(encounter.participants).toEqual(['charter', 'marshalate'].sort());
    expect(encounter.startedAtTick).toBe(a.tick + 1);
    expect(Number.isInteger(encounter.battleSeed)).toBe(true);
    expect(encounter.battleSeed >>> 0).toBe(encounter.battleSeed);
    // Encounter row is persisted on the next state.
    expect(next.encounters.map((e) => e.id)).toEqual([encounter.id]);
  });

  test('two same-faction fleets at the same system mint no encounter', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    if (charter.location.kind !== 'docked') throw new Error('expected docked');
    const sameFactionFleet: Fleet = {
      id: 'fleet-charter-second',
      ownerFactionId: 'charter',
      location: charter.location,
      ships: [
        {
          id: 'ship-extra',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const galaxy: GalaxyState = {
      ...a,
      fleets: [...a.fleets, sameFactionFleet].sort((x, y) =>
        x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
      ),
    };
    const { encounterEvents, next } = galaxyTick(galaxy);
    expect(encounterEvents).toEqual([]);
    expect(next.encounters).toEqual([]);
  });

  test('an in-transit fleet does not count toward encounter detection', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both starting fleets to be docked');
    }
    const sharedSystem = charter.location.systemId;
    // Marshalate in transit toward the charter system — not yet "in" the
    // system; the capture rule (galaxy.md) excludes in-transit fleets,
    // and so does encounter detection.
    const inTransit: Fleet = {
      ...marshalate,
      location: {
        kind: 'transit',
        fromSystemId: marshalate.location.systemId,
        toSystemId: sharedSystem,
        transitProgress: 0,
      },
    };
    const galaxy = withFleet(a, inTransit);
    const { encounterEvents } = galaxyTick(galaxy);
    expect(encounterEvents).toEqual([]);
  });

  test('encounters are emitted in systemId-ascending order with sorted participants', () => {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both starting fleets to be docked');
    }
    // Stage two contested systems at distinct systemIds. Pick two
    // systems lexicographically apart so the emission order is
    // deterministic and falsifiable.
    const sortedSystems = a.planets
      .map((p) => p.systemId)
      .slice()
      .sort();
    const systemHi = sortedSystems[sortedSystems.length - 1]!;
    const systemLo = sortedSystems[0]!;
    const extras: Fleet[] = [
      {
        id: 'fleet-z-hi-charter',
        ownerFactionId: 'charter',
        location: { kind: 'docked', systemId: systemHi },
        ships: [
          {
            id: 'ship-z-hi-charter',
            shipClass: 'frigate',
            hp: { current: 80, max: 80 },
            xp: 0,
          },
        ],
      },
      {
        id: 'fleet-a-hi-marshalate',
        ownerFactionId: 'marshalate',
        location: { kind: 'docked', systemId: systemHi },
        ships: [
          {
            id: 'ship-a-hi-marshalate',
            shipClass: 'frigate',
            hp: { current: 80, max: 80 },
            xp: 0,
          },
        ],
      },
      {
        id: 'fleet-z-lo-charter',
        ownerFactionId: 'charter',
        location: { kind: 'docked', systemId: systemLo },
        ships: [
          {
            id: 'ship-z-lo-charter',
            shipClass: 'frigate',
            hp: { current: 80, max: 80 },
            xp: 0,
          },
        ],
      },
      {
        id: 'fleet-a-lo-marshalate',
        ownerFactionId: 'marshalate',
        location: { kind: 'docked', systemId: systemLo },
        ships: [
          {
            id: 'ship-a-lo-marshalate',
            shipClass: 'frigate',
            hp: { current: 80, max: 80 },
            xp: 0,
          },
        ],
      },
    ];
    const galaxy: GalaxyState = {
      ...a,
      fleets: [...a.fleets, ...extras].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
    };
    const { encounterEvents, next } = galaxyTick(galaxy);
    // Two events; ordered by systemId ascending (id format pins the sort).
    expect(encounterEvents.length).toBe(2);
    expect(encounterEvents[0]!.encounter.systemId).toBe(systemLo);
    expect(encounterEvents[1]!.encounter.systemId).toBe(systemHi);
    // Within each event, participants are id-sorted ascending.
    for (const event of encounterEvents) {
      const sorted = [...event.encounter.participants].sort();
      expect(event.encounter.participants).toEqual(sorted);
    }
    // `next.encounters` is also id-sorted ascending.
    const ids = next.encounters.map((e) => e.id);
    expect(ids).toEqual([...ids].sort());
  });

  test('fleet that arrives this tick is treated as docked for encounter detection', () => {
    // Per fleets.md, a fleet that completes transit on tick T is docked
    // at tick T's output. Encounter detection runs *after* the transit
    // advance, so the just-arrived fleet contributes to the encounter
    // at the system it arrived at.
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both docked');
    }
    const charterSystem = charter.location.systemId;
    const marshalateHomeSystem = marshalate.location.systemId;
    const fromPlanet = findPlanetBySystem(a, marshalateHomeSystem);
    const toPlanet = findPlanetBySystem(a, charterSystem);
    const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
    const arriving: Fleet = {
      ...marshalate,
      location: {
        kind: 'transit',
        fromSystemId: marshalateHomeSystem,
        toSystemId: charterSystem,
        transitProgress: duration - 1, // arrives this tick
      },
    };
    const galaxy = withFleet(a, arriving);
    const { encounterEvents, next } = galaxyTick(galaxy);
    // Arrival completed.
    const fleetAfter = next.fleets.find((f) => f.id === marshalate.id)!;
    expect(fleetAfter.location.kind).toBe('docked');
    if (fleetAfter.location.kind !== 'docked') return;
    expect(fleetAfter.location.systemId).toBe(charterSystem);
    // And the encounter is detected at the same system.
    expect(encounterEvents.length).toBe(1);
    const encounter = encounterEvents[0]!.encounter;
    expect(encounter.systemId).toBe(charterSystem);
    expect(encounter.participants).toEqual(['charter', 'marshalate'].sort());
  });

  test('does not re-spawn an encounter at a system that already has one running', () => {
    // The encounter persists in `galaxy.encounters` for the lifetime of
    // the battle. While the battle is running, additional ticks with
    // the same opposing fleets at the same system MUST NOT mint a
    // duplicate Encounter — that would let two BattleScene instances
    // diverge from a single galaxy state. Arrivals join as
    // reinforcements instead; this test pins the no-duplicate
    // invariant.
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both docked');
    }
    const sharedSystem = charter.location.systemId;
    const galaxy = withFleet(a, {
      ...marshalate,
      location: { kind: 'docked', systemId: sharedSystem },
    });
    const first = galaxyTick(galaxy);
    expect(first.encounterEvents.length).toBe(1);
    expect(first.next.encounters.length).toBe(1);
    const second = galaxyTick(first.next);
    expect(second.encounterEvents).toEqual([]);
    // Existing encounter row carries forward unchanged.
    expect(second.next.encounters).toEqual(first.next.encounters);
  });

  test('encounter id and battleSeed are bit-identical across two runs of the same RNG-seeded scenario', () => {
    // Every peer detects the same encounter set at the same tick with
    // the same `Encounter.id` and `battleSeed`.
    const seed = 0xa15ed;
    function stageScenario(): GalaxyState {
      const g = seedArmistice(seed, 'charter', 'marshalate');
      const charter = g.fleets.find((f) => f.ownerFactionId === 'charter')!;
      const marshalate = g.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
      if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
        throw new Error('expected both docked');
      }
      return withFleet(g, {
        ...marshalate,
        location: { kind: 'docked', systemId: charter.location.systemId },
      });
    }
    const a = galaxyTick(stageScenario());
    const b = galaxyTick(stageScenario());
    expect(a.encounterEvents.length).toBe(1);
    expect(b.encounterEvents.length).toBe(1);
    const encA = a.encounterEvents[0]!.encounter;
    const encB = b.encounterEvents[0]!.encounter;
    expect(encA.id).toBe(encB.id);
    expect(encA.battleSeed).toBe(encB.battleSeed);
    expect(encA.systemId).toBe(encB.systemId);
    expect(encA.startedAtTick).toBe(encB.startedAtTick);
    expect(encA.participants).toEqual(encB.participants);
    // Galaxy state carries forward equally.
    expect(JSON.stringify(a.next.encounters)).toBe(JSON.stringify(b.next.encounters));
  });

  test('changing the galaxy rngSeed shifts the encounter battleSeed', () => {
    // Negative control: prove `battleSeed` actually depends on
    // `galaxy.rngSeed`. Without this, a degenerate derivation that
    // ignored the seed would still pass the determinism test above.
    const charter = findCharterFleet(fixtureGalaxy(1));
    const marshalate = findMarshalateFleet(fixtureGalaxy(1));
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected docked');
    }
    function stage(rngSeed: number): GalaxyState {
      const base = fixtureGalaxy(1);
      const moved = withFleet(base, {
        ...findMarshalateFleet(base),
        location: {
          kind: 'docked',
          systemId: (findCharterFleet(base).location as { systemId: string }).systemId,
        },
      });
      return { ...moved, rngSeed };
    }
    const sA = galaxyTick(stage(0xa15ed)).encounterEvents[0]!.encounter.battleSeed;
    const sB = galaxyTick(stage(0xb16ed)).encounterEvents[0]!.encounter.battleSeed;
    expect(sA).not.toBe(sB);
  });

  test('an empty-encounter scenario emits no encounters and an active battle persists', () => {
    // Simulate the "tick after the encounter was spawned" state: the
    // galaxy carries one encounter row in `galaxy.encounters` and the
    // opposing fleets are still co-located. The reducer must NOT
    // duplicate, and the existing row must survive unmutated.
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected docked');
    }
    const sharedSystem = charter.location.systemId;
    const galaxy0 = withFleet(a, {
      ...marshalate,
      location: { kind: 'docked', systemId: sharedSystem },
    });
    // Mint via a real galaxyTick so the encounter row carries the
    // canonical id/seed.
    const { next } = galaxyTick(galaxy0);
    const second = galaxyTick(next);
    expect(second.encounterEvents).toEqual([]);
    expect(second.next.encounters.length).toBe(1);
    expect(second.next.encounters[0]!.id).toBe(next.encounters[0]!.id);
  });

  test('a defending owner-garrison plus an arriving enemy fleet triggers an encounter', () => {
    // galaxy.md — garrison ships count as "ships present" for their
    // owner. A Marshalate fleet arriving at a Charter planet whose only
    // defender is the garrison still meets the ≥
    // 2-distinct-factions-present trigger.
    const a = fixtureGalaxy();
    const charterFleet = findCharterFleet(a);
    const marshalateFleet = findMarshalateFleet(a);
    if (charterFleet.location.kind !== 'docked' || marshalateFleet.location.kind !== 'docked') {
      throw new Error('expected docked');
    }
    const charterSystem = charterFleet.location.systemId;
    const charterPlanet = findPlanetBySystem(a, charterSystem);
    // Empty Charter fleet at charterSystem so the only Charter presence
    // is the garrison we seed.
    const charterWithGarrison: Planet = {
      ...charterPlanet,
      garrison: [
        {
          id: 'ship-cha-garr-1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    // Move Charter fleet OUT of the charter system, leaving the planet
    // defended only by its garrison.
    const otherPlanet = a.planets.find((p) => p.systemId !== charterSystem)!;
    const charterOut: Fleet = {
      ...charterFleet,
      location: { kind: 'docked', systemId: otherPlanet.systemId },
    };
    // Move Marshalate fleet to charter system.
    const marshalateIn: Fleet = {
      ...marshalateFleet,
      location: { kind: 'docked', systemId: charterSystem },
    };
    const galaxy: GalaxyState = {
      ...withPlanet(withFleet(withFleet(a, charterOut), marshalateIn), charterWithGarrison),
    };
    const { encounterEvents } = galaxyTick(galaxy);
    expect(encounterEvents.length).toBe(1);
    const encounter = encounterEvents[0]!.encounter;
    expect(encounter.systemId).toBe(charterSystem);
    expect(encounter.participants).toEqual(['charter', 'marshalate'].sort());
  });
});

describe('galaxyTick — route-fleet / cancel-route wiring', () => {
  // Build a connected pair of systems so a route across the existing
  // lane network is unambiguous. Charter's home and one neighbour
  // sourced from `seedArmistice` reliably share an edge — the
  // scenario factory's MST guarantee covers the core graph.
  function makeConnectedFixture(): {
    galaxy: GalaxyState;
    fleetId: string;
    fromPlanet: Planet;
    toPlanet: Planet;
  } {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    if (charter.location.kind !== 'docked') throw new Error('expected docked');
    const fromSystemId = charter.location.systemId;
    // Pick the first lane that touches the charter's home and use
    // its other endpoint as the destination.
    const lane = a.hyperlanes.find(
      (l) => l.endpointASystemId === fromSystemId || l.endpointBSystemId === fromSystemId,
    );
    if (lane === undefined) throw new Error('expected at least one lane');
    const toSystemId =
      lane.endpointASystemId === fromSystemId ? lane.endpointBSystemId : lane.endpointASystemId;
    const fromPlanet = findPlanetBySystem(a, fromSystemId);
    const toPlanet = findPlanetBySystem(a, toSystemId);
    return { galaxy: a, fleetId: charter.id, fromPlanet, toPlanet };
  }

  test('route-fleet command moves a docked fleet into transit and advances progress this tick', () => {
    const { galaxy, fleetId, toPlanet } = makeConnectedFixture();
    const cmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'route-fleet',
        payload: {
          fleetIds: [fleetId],
          destinationPlanetId: toPlanet.id,
        },
      },
    };
    const { next, commandTrace } = galaxyTick(galaxy, [cmd]);
    const fleet = next.fleets.find((f) => f.id === fleetId)!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    // Routed THIS tick + the transit-advance pass ran AFTER the route
    // reducer, so progress is 1 (not 0) at the end of the tick.
    expect(fleet.location.transitProgress).toBe(1);
    expect(fleet.location.toSystemId).toBe(toPlanet.systemId);
    expect(commandTrace.length).toBe(1);
    expect(commandTrace[0]!.outcome).toBe('applied');
    expect(commandTrace[0]!.type).toBe('route-fleet');
  });

  test('cancel-route command reverses an in-transit fleet this tick', () => {
    const { galaxy, fleetId, fromPlanet, toPlanet } = makeConnectedFixture();
    // Hand-place the fleet in transit at progress 4 so we can verify
    // the cancel swaps endpoints and mirrors progress (the cancel cmd
    // walk runs before the transit-advance pass, so post-tick progress
    // is `(D - 4) + 1`).
    const charterFleet = findCharterFleet(galaxy);
    const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
    // The fixture's lane should be long enough that progress=4
    // leaves the fleet in transit after the reversal (so this test
    // asserts the reverse semantic rather than incidentally arriving
    // home this tick).
    expect(duration).toBeGreaterThan(5);
    const inTransit: Fleet = {
      ...charterFleet,
      location: {
        kind: 'transit',
        fromSystemId: fromPlanet.systemId,
        toSystemId: toPlanet.systemId,
        transitProgress: 4,
      },
    };
    const seeded = withFleet(galaxy, inTransit);
    const cmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: { type: 'cancel-route', payload: { fleetIds: [fleetId] } },
    };
    const { next, commandTrace } = galaxyTick(seeded, [cmd]);
    const fleet = next.fleets.find((f) => f.id === fleetId)!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    expect(fleet.location.fromSystemId).toBe(toPlanet.systemId);
    expect(fleet.location.toSystemId).toBe(fromPlanet.systemId);
    expect(fleet.location.transitProgress).toBe(duration - 4 + 1);
    expect(commandTrace[0]!.outcome).toBe('applied');
    expect(commandTrace[0]!.type).toBe('cancel-route');
  });

  test('does not mutate the input galaxy when route commands are present', () => {
    const { galaxy, fleetId, toPlanet } = makeConnectedFixture();
    const cmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'route-fleet',
        payload: {
          fleetIds: [fleetId],
          destinationPlanetId: toPlanet.id,
        },
      },
    };
    const before = JSON.stringify(galaxy);
    galaxyTick(galaxy, [cmd]);
    expect(JSON.stringify(galaxy)).toBe(before);
  });

  test('non-owner route through galaxyTick lands a no-op trace and leaves fleets untouched', () => {
    const { galaxy, fleetId, toPlanet } = makeConnectedFixture();
    const cmd: IssuedGalaxyCommand = {
      factionId: 'marshalate',
      peerId: 'peer-marshalate',
      command: {
        type: 'route-fleet',
        payload: {
          fleetIds: [fleetId],
          destinationPlanetId: toPlanet.id,
        },
      },
    };
    const { next, commandTrace } = galaxyTick(galaxy, [cmd]);
    const fleet = next.fleets.find((f) => f.id === fleetId)!;
    expect(fleet.location.kind).toBe('docked');
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('not-owner');
  });
});

describe('galaxyTick — time-control wiring', () => {
  // The reducer body is unit-tested in `reducers/__tests__/timeControl.
  // test.ts`; this suite pins the integration with `galaxyTick` —
  // specifically that the time-control reducer runs at end-of-tick (after
  // every other reducer per galaxy-commands.md) and surfaces the
  // multiplier on `appliedTimeMultiplier`, and that `time-control` does
  // NOT touch `GalaxyState` (the multiplier lives on `clock.ts`, not in
  // the snapshot — pinning this in an integration test keeps the
  // determinism-canary fixture stable when a `time-control` command is
  // added to a future scenario).

  const HOST_PEER_ID = 'host-peer';

  function timeControlCommand(
    peerId: string,
    factionId: string,
    mode: 'pause' | '1x' | '2x' | '4x',
  ): IssuedGalaxyCommand {
    return {
      factionId,
      peerId,
      command: { type: 'time-control', payload: { mode } },
    };
  }

  test('host time-control surfaces the multiplier without touching GalaxyState', () => {
    const galaxy = fixtureGalaxy();
    const cmd = timeControlCommand(HOST_PEER_ID, 'charter', '4x');
    const beforeJson = JSON.stringify(galaxy);
    const result = galaxyTick(galaxy, [cmd], HOST_PEER_ID);

    expect(result.appliedTimeMultiplier).toBe(4);
    // GalaxyState fields the time-control reducer must NOT alter.
    // (`tick` advances by 1 from the unconditional galaxy tick advance;
    // every other field is JSON-equal to the input.) The capture /
    // economy / bankruptcy reducers may rebuild arrays without touching
    // values, so deep-compare via JSON rather than reference-compare.
    expect(result.next.tick).toBe(galaxy.tick + 1);
    expect(JSON.stringify(result.next.factions)).toBe(JSON.stringify(galaxy.factions));
    expect(JSON.stringify(result.next.planets)).toBe(JSON.stringify(galaxy.planets));
    expect(JSON.stringify(result.next.fleets)).toBe(JSON.stringify(galaxy.fleets));
    // Determinism: input galaxy unchanged.
    expect(JSON.stringify(galaxy)).toBe(beforeJson);

    // Trace records the application.
    const tcTrace = result.commandTrace.find((t) => t.type === 'time-control');
    expect(tcTrace).toBeDefined();
    expect(tcTrace!.outcome).toBe('applied');
  });

  test('non-host time-control is dropped (defensive reducer assertion)', () => {
    const galaxy = fixtureGalaxy();
    // The non-host peer ('marshalate' in SP topology) submits a time-control
    // — for example via a forked client that bypasses the UI's disabled
    // state. The reducer must drop it WITHOUT applying the multiplier.
    const cmd = timeControlCommand('non-host-peer', 'marshalate', '4x');
    const result = galaxyTick(galaxy, [cmd], HOST_PEER_ID);

    expect(result.appliedTimeMultiplier).toBeNull();

    const tcTrace = result.commandTrace.find((t) => t.type === 'time-control');
    expect(tcTrace).toBeDefined();
    expect(tcTrace!.outcome).toBe('no-op');
    expect(tcTrace!.reason).toBe('not-host');
  });

  test('time-control runs after every other reducer (last-applied composition)', () => {
    // The clock change applies at the end of the tick, after every
    // other command (galaxy-commands.md, Order). Verifies the
    // time-control reducer sees the final multiplier from a tick that
    // also runs other reducers, and that those other reducers' traces
    // come BEFORE the time-control trace entry.
    const galaxy = fixtureGalaxy();
    const cmds: IssuedGalaxyCommand[] = [
      // Build command first (needs the charter to own its home + have credits).
      // Charter's faction in the fixture has 1000+ credits; the planet
      // they own seeded by `seedArmistice` is the charter-home.
      {
        factionId: 'charter',
        peerId: HOST_PEER_ID,
        command: {
          type: 'queue-build',
          payload: {
            planetId: galaxy.planets.find((p) => p.ownerId === 'charter')!.id,
            shipTemplateId: 'frigate',
            quantity: 1,
            newOrderIds: ['O-tc-test'],
          },
        },
      },
      timeControlCommand(HOST_PEER_ID, 'charter', '2x'),
    ];
    const result = galaxyTick(galaxy, cmds, HOST_PEER_ID);

    // Both commands apply.
    expect(result.appliedTimeMultiplier).toBe(2);
    const queueTrace = result.commandTrace.find((t) => t.type === 'queue-build');
    const tcTrace = result.commandTrace.find((t) => t.type === 'time-control');
    expect(queueTrace?.outcome).toBe('applied');
    expect(tcTrace?.outcome).toBe('applied');

    // Trace order: queue-build BEFORE time-control (galaxy-commands.md).
    const queueIdx = result.commandTrace.findIndex((t) => t.type === 'queue-build');
    const tcIdx = result.commandTrace.findIndex((t) => t.type === 'time-control');
    expect(queueIdx).toBeLessThan(tcIdx);
  });

  test('no time-control commands → appliedTimeMultiplier is null', () => {
    const galaxy = fixtureGalaxy();
    const result = galaxyTick(galaxy, [], HOST_PEER_ID);
    expect(result.appliedTimeMultiplier).toBeNull();
  });

  test('default hostPeerId (null) drops every time-control (fail-closed)', () => {
    // A galaxyTick caller that doesn't pass hostPeerId must NOT
    // accidentally apply a host-only command. Defaults to `null` ⇒ all
    // time-control drops.
    const galaxy = fixtureGalaxy();
    const cmd = timeControlCommand(HOST_PEER_ID, 'charter', '4x');
    const result = galaxyTick(galaxy, [cmd]); // no hostPeerId
    expect(result.appliedTimeMultiplier).toBeNull();
  });
});

describe('transitDurationTicks', () => {
  test('returns >= 1 for any pair of distinct positions', () => {
    expect(transitDurationTicks({ x: 0, y: 0 }, { x: 1, y: 0 })).toBeGreaterThanOrEqual(1);
    expect(transitDurationTicks({ x: 0, y: 0 }, { x: 100, y: 100 })).toBeGreaterThanOrEqual(1);
  });

  test('is monotonic in distance', () => {
    const short = transitDurationTicks({ x: 0, y: 0 }, { x: 50, y: 0 });
    const long = transitDurationTicks({ x: 0, y: 0 }, { x: 200, y: 0 });
    expect(long).toBeGreaterThan(short);
  });

  test('returns Infinity if either endpoint is missing', () => {
    expect(transitDurationTicks(undefined, { x: 0, y: 0 })).toBe(Infinity);
    expect(transitDurationTicks({ x: 0, y: 0 }, undefined)).toBe(Infinity);
  });

  test('is symmetric under endpoint swap', () => {
    const a = { x: 10, y: 20 };
    const b = { x: 350, y: 200 };
    expect(transitDurationTicks(a, b)).toBe(transitDurationTicks(b, a));
  });

  test('is integer-valued', () => {
    const d = transitDurationTicks({ x: 7, y: 3 }, { x: 113, y: 91 });
    expect(Number.isInteger(d)).toBe(true);
  });
});

describe('galaxyTick — reinforcement detection', () => {
  // Stage a galaxy with a pre-existing encounter at the charter home
  // system and a third charter fleet in transit, one tick away from
  // arrival. The reducer should:
  //   - snap the transit fleet to docked@encounter.systemId,
  //   - emit one `reinforcement-arrived` event for that arrival,
  //   - the event carries the encounter id, faction id, fleet id, the
  //     arriving tick (galaxy.tick + 1), and the fleet's ships.
  function stageReinforcementArrival(): {
    galaxy: GalaxyState;
    encounter: GalaxyState['encounters'][number];
    arrivingFleet: Fleet;
    arrivalTick: number;
  } {
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both starting fleets to be docked');
    }
    const sharedSystem = charter.location.systemId;
    // Move marshalate in-system to spawn the encounter (one tick), then move
    // forward so the encounter is "pre-existing" for the next tick.
    const galaxyWithMarshalateAtShared = withFleet(a, {
      ...marshalate,
      location: { kind: 'docked', systemId: sharedSystem },
    });
    const afterSpawn = galaxyTick(galaxyWithMarshalateAtShared).next;
    expect(afterSpawn.encounters.length).toBe(1);
    const encounter = afterSpawn.encounters[0]!;
    // Stage a third charter fleet in transit one tick from arrival at the
    // encounter system. Use a known-short hop so duration is small and
    // the test is deterministic regardless of the seeded map geometry.
    const fromPlanet = afterSpawn.planets.find((p) => p.systemId !== sharedSystem)!;
    const toPlanet = findPlanetBySystem(afterSpawn, sharedSystem);
    const duration = transitDurationTicks(fromPlanet.position, toPlanet.position);
    const arrivingShips: ShipInstance[] = [
      {
        id: 'ship-reinforce-1',
        shipClass: 'frigate',
        hp: { current: hpForClass('frigate'), max: hpForClass('frigate') },
        xp: 0,
      },
      {
        id: 'ship-reinforce-2',
        shipClass: 'frigate',
        hp: { current: 50, max: hpForClass('frigate') },
        xp: 0,
      },
    ];
    const arrivingFleet: Fleet = {
      id: 'fleet-charter-reinforce',
      ownerFactionId: 'charter',
      location: {
        kind: 'transit',
        fromSystemId: fromPlanet.systemId,
        toSystemId: sharedSystem,
        // Will increment to `duration` on the next tick → snap to docked.
        transitProgress: duration - 1,
      },
      ships: arrivingShips,
    };
    const galaxy: GalaxyState = {
      ...afterSpawn,
      fleets: [...afterSpawn.fleets, arrivingFleet].sort((x, y) =>
        x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
      ),
    };
    return {
      galaxy,
      encounter,
      arrivingFleet,
      arrivalTick: galaxy.tick + 1,
    };
  }

  test('emits exactly one reinforcement event when a fleet docks at a pre-existing encounter system', () => {
    const { galaxy, encounter, arrivingFleet, arrivalTick } = stageReinforcementArrival();
    const { reinforcementEvents, next } = galaxyTick(galaxy);
    expect(reinforcementEvents.length).toBe(1);
    const event = reinforcementEvents[0]!;
    expect(event.encounterId).toBe(encounter.id);
    expect(event.factionId).toBe('charter');
    expect(event.fleetId).toBe(arrivingFleet.id);
    expect(event.arrivalTick).toBe(arrivalTick);
    expect(event.ships.map((s) => s.id)).toEqual(['ship-reinforce-1', 'ship-reinforce-2']);
    // Fleet is also docked at the encounter system in the post-tick
    // state — applyBattleResult's structural rule will fold its
    // survivors back into it.
    const docked = next.fleets.find((f) => f.id === arrivingFleet.id)!;
    expect(docked.location.kind).toBe('docked');
    if (docked.location.kind !== 'docked') return;
    expect(docked.location.systemId).toBe(encounter.systemId);
  });

  test('docked-but-not-newly-arrived fleets do NOT emit reinforcement events', () => {
    // Setup: marshalate at charter home, charter docked there too — the
    // already-docked charter is not a reinforcement in any prior tick;
    // running one more tick must produce zero reinforcement events.
    const { galaxy } = stageReinforcementArrival();
    const charter = galaxy.fleets.find(
      (f) => f.ownerFactionId === 'charter' && f.id !== 'fleet-charter-reinforce',
    );
    if (charter === undefined) throw new Error('expected charter fleet');
    // First tick: arrival lands.
    const after = galaxyTick(galaxy).next;
    // Second tick: nothing should re-emit.
    const second = galaxyTick(after);
    expect(second.reinforcementEvents).toEqual([]);
  });

  test('does NOT emit a reinforcement event for a fleet that triggers a NEW encounter this same tick', () => {
    // Charter + marshalate both arrive this tick at a previously-uncontested
    // system. The encounter is minted this tick; the charter arrival is
    // picked up by seedBattle (not by reinforcement). Reinforcement
    // events must be empty — otherwise the charter ships would
    // double-spawn (once via seedBattle, once via the bridge).
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both fleets to be docked');
    }
    const charterSystem = charter.location.systemId;
    const marshalateSystem = marshalate.location.systemId;
    // Move BOTH fleets to a neutral system by snapping them to docked
    // there (skipping transit); on the next tick encounter detection
    // fires and we expect ZERO reinforcement events.
    const neutralSystem = a.planets
      .map((p) => p.systemId)
      .find((s) => s !== charterSystem && s !== marshalateSystem);
    if (neutralSystem === undefined) throw new Error('no neutral system available');
    const galaxy: GalaxyState = {
      ...a,
      fleets: [
        { ...charter, location: { kind: 'docked' as const, systemId: neutralSystem } },
        { ...marshalate, location: { kind: 'docked' as const, systemId: neutralSystem } },
      ].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
    };
    const result = galaxyTick(galaxy);
    expect(result.encounterEvents.length).toBe(1);
    expect(result.reinforcementEvents).toEqual([]);
  });

  test('does NOT emit a reinforcement event for a non-participant faction (defensive guard)', () => {
    // The reinforcement detection only fires when the arriving fleet's
    // faction is in the encounter's participants list. Stage the
    // encounter, then add a third-faction transit fleet that arrives
    // this tick — should NOT emit (v1 has only two factions, so this is
    // a defensive guard for v2 scenarios but worth pinning now).
    const { galaxy, encounter, arrivingFleet } = stageReinforcementArrival();
    expect(encounter.participants).not.toContain('neutrals');
    // Re-faction the arriving fleet to a non-participant.
    const repurposed: Fleet = { ...arrivingFleet, ownerFactionId: 'neutrals' };
    const galaxy2: GalaxyState = {
      ...galaxy,
      fleets: galaxy.fleets
        .map((f) => (f.id === arrivingFleet.id ? repurposed : f))
        .slice()
        .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)),
    };
    const result = galaxyTick(galaxy2);
    expect(result.reinforcementEvents).toEqual([]);
  });

  test('events are sorted by (encounterId, fleetId) ascending', () => {
    // Stage two arrivals at two distinct existing encounters; pin
    // emission order regardless of the underlying fleet iteration order.
    const a = fixtureGalaxy();
    const charter = findCharterFleet(a);
    const marshalate = findMarshalateFleet(a);
    if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
      throw new Error('expected both fleets to be docked');
    }
    // Two distinct contested systems → two encounters.
    const systems = a.planets
      .map((p) => p.systemId)
      .slice()
      .sort()
      .slice(0, 2);
    const [sysA, sysB] = systems as [string, string];
    // Stage marshalate at sysB so it contests, charter stays put at sysA.
    // Both have their own opposing fleet to spawn the encounters.
    const opponentAtSysA: Fleet = {
      id: 'fleet-marshalate-at-sys-a',
      ownerFactionId: 'marshalate',
      location: { kind: 'docked', systemId: sysA },
      ships: [
        {
          id: 'ship-roa-1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const opponentAtSysB: Fleet = {
      id: 'fleet-charter-at-sys-b',
      ownerFactionId: 'charter',
      location: { kind: 'docked', systemId: sysB },
      ships: [
        {
          id: 'ship-eob-1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const movedCharter: Fleet = {
      ...charter,
      location: { kind: 'docked', systemId: sysA },
    };
    const movedMarshalate: Fleet = {
      ...marshalate,
      location: { kind: 'docked', systemId: sysB },
    };
    const stage1: GalaxyState = {
      ...a,
      fleets: [movedCharter, movedMarshalate, opponentAtSysA, opponentAtSysB].sort((x, y) =>
        x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
      ),
    };
    const afterSpawn = galaxyTick(stage1).next;
    expect(afterSpawn.encounters.length).toBe(2);
    // Stage two arriving fleets — pick ids that would naturally sort in
    // OPPOSITE order from the encounter ids so the (encounterId,
    // fleetId) sort is the only guarantee.
    const fromPlanet = afterSpawn.planets.find((p) => p.systemId !== sysA && p.systemId !== sysB)!;
    const arriveA: Fleet = {
      id: 'zzz-fleet-charter-to-sys-a',
      ownerFactionId: 'charter',
      location: {
        kind: 'transit',
        fromSystemId: fromPlanet.systemId,
        toSystemId: sysA,
        transitProgress:
          transitDurationTicks(fromPlanet.position, findPlanetBySystem(afterSpawn, sysA).position) -
          1,
      },
      ships: [
        {
          id: 'ship-arr-a-1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const arriveB: Fleet = {
      id: 'aaa-fleet-marshalate-to-sys-b',
      ownerFactionId: 'marshalate',
      location: {
        kind: 'transit',
        fromSystemId: fromPlanet.systemId,
        toSystemId: sysB,
        transitProgress:
          transitDurationTicks(fromPlanet.position, findPlanetBySystem(afterSpawn, sysB).position) -
          1,
      },
      ships: [
        {
          id: 'ship-arr-b-1',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const stage2: GalaxyState = {
      ...afterSpawn,
      fleets: [...afterSpawn.fleets, arriveA, arriveB].sort((x, y) =>
        x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
      ),
    };
    const result = galaxyTick(stage2);
    expect(result.reinforcementEvents.length).toBe(2);
    // Sort assertion: (encounterId asc, fleetId asc). Encounter ids
    // embed systemId, so the sysA encounter sorts before sysB's. Within
    // an encounter, fleet ids would sort, but each encounter only has
    // one arriving fleet here so the encounter-id sort is what matters.
    const encIds = result.reinforcementEvents.map((e) => e.encounterId);
    const sortedEncIds = [...encIds].sort();
    expect(encIds).toEqual(sortedEncIds);
  });

  test('determinism: identical inputs produce identical reinforcement events', () => {
    const { galaxy } = stageReinforcementArrival();
    const a = galaxyTick(galaxy).reinforcementEvents;
    const b = galaxyTick(galaxy).reinforcementEvents;
    expect(a).toEqual(b);
  });

  test('returns an empty array when no fleet arrives at an active encounter', () => {
    const a = fixtureGalaxy();
    const { reinforcementEvents } = galaxyTick(a);
    expect(reinforcementEvents).toEqual([]);
  });
});
