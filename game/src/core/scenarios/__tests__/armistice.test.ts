// Coverage for the v1 armistice scenario factory: the starting map
// (docs/galaxy.md, The map data), `startingCredits` (docs/economy.md),
// fleets and ship classes (docs/fleets.md) and the factory contract
// (docs/lobby.md, From the result to a game).

import { describe, expect, test } from 'vitest';

import { startingCredits } from '../../balance';
import { seedArmistice } from '../armistice';
import { GALAXY_MAP, ROUTES } from '@content/map';
import { SIDES } from '@content/text/sides';

describe('seedArmistice — factory contract', () => {
  test('era + tick + rngSeed are stamped per the lobby spec', () => {
    const state = seedArmistice(1234, 'charter', 'marshalate');
    expect(state.era).toBe('armistice');
    expect(state.tick).toBe(0);
    expect(state.rngSeed).toBe(1234);
    expect(state.victoryRule).toBe('eliminate');
    expect(state.encounters).toEqual([]);
  });

  test('produces exactly two factions with starting credits and solvent state', () => {
    const state = seedArmistice(1, 'charter', 'marshalate');
    expect(state.factions).toHaveLength(2);
    const ids = state.factions.map((f) => f.id).sort();
    expect(ids).toEqual(['charter', 'marshalate']);
    for (const f of state.factions) {
      expect(f.credits).toBe(startingCredits);
      expect(f.bankruptcy).toEqual({ status: 'solvent', counter: 0 });
    }
    const charter = state.factions.find((f) => f.id === 'charter')!;
    const marshalate = state.factions.find((f) => f.id === 'marshalate')!;
    expect(charter.name).toBe(SIDES.charter.name);
    expect(marshalate.name).toBe(SIDES.marshalate.name);
  });

  test('ownership: each faction opens on 2 systems, rest neutral (2 / 2 / 36)', () => {
    const state = seedArmistice(7, 'charter', 'marshalate');
    expect(state.planets).toHaveLength(GALAXY_MAP.length);
    expect(state.planets).toHaveLength(40);
    const counts = { charter: 0, marshalate: 0, unowned: 0 };
    for (const p of state.planets) {
      if (p.ownerId === 'charter') counts.charter++;
      else if (p.ownerId === 'marshalate') counts.marshalate++;
      else counts.unowned++;
    }
    expect(counts).toEqual({ charter: 2, marshalate: 2, unowned: 36 });
  });

  test('planets carry the numbers of the authored map', () => {
    const state = seedArmistice(7, 'charter', 'marshalate');
    const bySystem = new Map(state.planets.map((p) => [p.systemId, p]));
    for (const { systemId, income, defenseRating, modifiers, position } of GALAXY_MAP) {
      const planet = bySystem.get(systemId)!;
      expect(planet).toMatchObject({ income, defenseRating, position });
      expect(planet.modifiers).toEqual(modifiers);
    }
    // Every seeded planet has a positive integer income (no undefined gaps).
    for (const p of state.planets) {
      expect(Number.isInteger(p.income)).toBe(true);
      expect(p.income!).toBeGreaterThan(0);
    }
  });

  test('each faction’s two starting systems are adjacent (linked by a lane)', () => {
    const state = seedArmistice(7, 'charter', 'marshalate');

    // Adjacency from canonical lanes (by systemId).
    const adj = new Map<string, Set<string>>();
    for (const p of state.planets) adj.set(p.systemId, new Set());
    for (const lane of state.hyperlanes) {
      adj.get(lane.endpointASystemId)!.add(lane.endpointBSystemId);
      adj.get(lane.endpointBSystemId)!.add(lane.endpointASystemId);
    }

    for (const factionId of ['charter', 'marshalate'] as const) {
      const owned = state.planets.filter((p) => p.ownerId === factionId);
      expect(owned).toHaveLength(2);
      const [a, b] = owned;
      // The two owned systems must be directly linked so the faction can move
      // between them down a single lane from turn one.
      expect(adj.get(a!.systemId)!.has(b!.systemId)).toBe(true);
    }
  });

  test('every planet has a 2D position, a name, and a unique system id', () => {
    const state = seedArmistice(11, 'charter', 'marshalate');
    const seenSystems = new Set<string>();
    for (const p of state.planets) {
      expect(typeof p.position.x).toBe('number');
      expect(typeof p.position.y).toBe('number');
      expect(Number.isFinite(p.position.x)).toBe(true);
      expect(Number.isFinite(p.position.y)).toBe(true);
      expect(typeof p.name).toBe('string');
      expect(p.name!.length).toBeGreaterThan(0);
      expect(seenSystems.has(p.systemId)).toBe(false);
      seenSystems.add(p.systemId);
    }
    expect(seenSystems.size).toBe(GALAXY_MAP.length);
  });

  test('planet names match the authored galaxy map', () => {
    const state = seedArmistice(3, 'charter', 'marshalate');
    const nameBySystem = new Map(state.planets.map((p) => [p.systemId, p.name]));
    for (const entry of GALAXY_MAP) {
      expect(nameBySystem.get(entry.systemId)).toBe(entry.name);
    }
  });

  test('the fixed lanes are there for every seed', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { hyperlanes } = seedArmistice(seed, 'charter', 'marshalate');
      const lanes = new Set(
        hyperlanes.map((lane) => `${lane.endpointASystemId} ${lane.endpointBSystemId}`),
      );
      for (const route of ROUTES) expect(lanes).toContain([...route].sort().join(' '));
    }
  });

  test('lane network: each planet has 2-4 neighbors and graph is connected', () => {
    const state = seedArmistice(42, 'charter', 'marshalate');

    // Adjacency from canonical lanes.
    const adj = new Map<string, Set<string>>();
    for (const p of state.planets) adj.set(p.systemId, new Set());
    for (const lane of state.hyperlanes) {
      adj.get(lane.endpointASystemId)!.add(lane.endpointBSystemId);
      adj.get(lane.endpointBSystemId)!.add(lane.endpointASystemId);
    }

    for (const sys of adj.keys()) {
      const degree = adj.get(sys)!.size;
      expect(degree).toBeGreaterThanOrEqual(2);
      expect(degree).toBeLessThanOrEqual(4);
    }

    // Connectivity via BFS from the first system.
    const start = state.planets[0]!.systemId;
    const seen = new Set<string>([start]);
    const queue: string[] = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of adj.get(cur)!) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect(seen.size).toBe(state.planets.length);
  });

  test('initial fleets: one per faction at home with 2 frigates + 1 cruiser', () => {
    const state = seedArmistice(99, 'charter', 'marshalate');
    expect(state.fleets).toHaveLength(2);
    const byOwner = new Map(state.fleets.map((f) => [f.ownerFactionId, f]));
    for (const factionId of ['charter', 'marshalate'] as const) {
      const fleet = byOwner.get(factionId)!;
      expect(fleet.location.kind).toBe('docked');
      const counts = { frigate: 0, cruiser: 0, destroyer: 0 };
      for (const ship of fleet.ships) counts[ship.shipClass]++;
      expect(counts).toEqual({ frigate: 2, cruiser: 1, destroyer: 0 });
      // ShipInstance.id stable + scoped to faction so split / merge / battle
      // round-trip can match by id (fleets.md).
      const ids = fleet.ships.map((s) => s.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) {
        expect(id.startsWith(`ship-${factionId}-`)).toBe(true);
      }
    }
  });

  test('home fleets dock at the authored home systems for each faction', () => {
    const state = seedArmistice(123, 'charter', 'marshalate');
    const charterFleet = state.fleets.find((f) => f.ownerFactionId === 'charter')!;
    const marshalateFleet = state.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
    if (charterFleet.location.kind !== 'docked' || marshalateFleet.location.kind !== 'docked') {
      throw new Error('home fleets must be docked');
    }
    const charterHome = state.planets.find(
      (p) => p.systemId === (charterFleet.location as { systemId: string }).systemId,
    )!;
    const marshalateHome = state.planets.find(
      (p) => p.systemId === (marshalateFleet.location as { systemId: string }).systemId,
    )!;
    expect(charterHome.ownerId).toBe('charter');
    expect(marshalateHome.ownerId).toBe('marshalate');
    // Home systems are the ones flagged in the authored map.
    const charterHomeEntry = GALAXY_MAP.find((s) => s.home === 'charter')!;
    const marshalateHomeEntry = GALAXY_MAP.find((s) => s.home === 'marshalate')!;
    expect(charterHome.systemId).toBe(charterHomeEntry.systemId);
    expect(marshalateHome.systemId).toBe(marshalateHomeEntry.systemId);
  });

  test('determinism: same seed → bit-identical GalaxyState', () => {
    const a = seedArmistice(2026, 'charter', 'marshalate');
    const b = seedArmistice(2026, 'charter', 'marshalate');
    expect(a).toEqual(b);
  });

  test('authored map (positions / names / ownership) is seed-independent', () => {
    // The galaxy is now hand-authored, not procedurally laid out: positions,
    // names, and ownership are identical for every seed. Only the two
    // long-range lanes are seeded, so the map itself is stable.
    const a = seedArmistice(1, 'charter', 'marshalate');
    const b = seedArmistice(2, 'charter', 'marshalate');
    const fingerprint = (s: typeof a) =>
      s.planets
        .map((p) => `${p.systemId}:${p.name}:${String(p.ownerId)}:${p.position.x},${p.position.y}`)
        .join('|');
    expect(fingerprint(a)).toBe(fingerprint(b));
  });

  test('output collections are id-sorted ascending (determinism contract)', () => {
    const state = seedArmistice(5, 'charter', 'marshalate');
    const ids = (xs: readonly { readonly id: string }[]) => xs.map((x) => x.id);
    const sorted = (xs: readonly string[]) => [...xs].sort();
    expect(ids(state.planets)).toEqual(sorted(ids(state.planets)));
    expect(ids(state.fleets)).toEqual(sorted(ids(state.fleets)));
    expect(ids(state.factions)).toEqual(sorted(ids(state.factions)));
    expect(ids(state.hyperlanes)).toEqual(sorted(ids(state.hyperlanes)));
  });

  test('lanes have canonical (a < b) endpoints and unique ids', () => {
    const state = seedArmistice(13, 'charter', 'marshalate');
    const seen = new Set<string>();
    for (const lane of state.hyperlanes) {
      expect(lane.endpointASystemId < lane.endpointBSystemId).toBe(true);
      expect(seen.has(lane.id)).toBe(false);
      seen.add(lane.id);
    }
  });

  test('rejects unknown faction ids and self-pairs', () => {
    expect(() => seedArmistice(0, 'charter', 'charter')).toThrow();
    expect(() => seedArmistice(0, 'charter', 'nobody' as unknown as 'marshalate')).toThrow();
  });

  test('host/guest argument order does not change the seeded galaxy', () => {
    // The factory uses ids to look up faction names + home assignment; it
    // does not differentiate host vs guest in the seeded state. Calling
    // with the args swapped must produce the same GalaxyState — host/guest
    // is a peer-binding concern (lobby.md), not a state-shape one.
    const a = seedArmistice(77, 'charter', 'marshalate');
    const b = seedArmistice(77, 'marshalate', 'charter');
    expect(a).toEqual(b);
  });

  test('is pure — does not mutate any inputs (no inputs to mutate, but state safely re-callable)', () => {
    // Multiple calls in the same process produce independent states; the
    // refactored buildHyperlanes uses a local baseline (no module-level
    // mutable state). This is the regression test for the early-impl bug
    // where a `let _longRangeBaselineEdgeCount` lived at module scope.
    const a = seedArmistice(404, 'charter', 'marshalate');
    const b = seedArmistice(404, 'charter', 'marshalate');
    const c = seedArmistice(404, 'charter', 'marshalate');
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });
});
