// @vitest-environment node
//
// Fog-of-war visibility derivation (`galaxy/visibility.ts`). Pure,
// presentation-only logic: given a `GalaxyState` and the viewing faction,
// which systems are within one-lane sensor range and which enemy fleets
// are therefore visible. Fixtures are hand-built minimal galaxies (a short
// chain of systems) so each rule is isolated from the seed factory's invariants.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, GalaxyState, Hyperlane, Planet, PlanetId } from '@core/types';

import { buildSystemAdjacency } from '../adjacency';
import { computeVisibleSystems, isFleetVisible } from '../visibility';

// -----------------------------------------------------------------------------
// Builders — a linear chain s0 — s1 — s2 — s3 (one lane between neighbours).
// -----------------------------------------------------------------------------

function ship(id: string): Fleet['ships'][number] {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function planet(systemId: string, ownerId: string | null): Planet {
  return {
    id: `planet-${systemId}` as PlanetId,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function docked(id: string, ownerFactionId: string, systemId: string): Fleet {
  return {
    id: id as FleetId,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: [ship(`${id}-s0`)],
  };
}

function transit(
  id: string,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
): Fleet {
  return {
    id: id as FleetId,
    ownerFactionId,
    location: { kind: 'transit', fromSystemId, toSystemId, transitProgress: 1 },
    ships: [ship(`${id}-s0`)],
  };
}

function chainLanes(systemIds: readonly string[]): Hyperlane[] {
  const lanes: Hyperlane[] = [];
  for (let i = 0; i < systemIds.length - 1; i++) {
    const a = systemIds[i]!;
    const b = systemIds[i + 1]!;
    const [lo, hi] = a < b ? [a, b] : [b, a];
    lanes.push({ id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi });
  }
  return lanes;
}

function galaxyOf(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
  lanes: readonly Hyperlane[],
): GalaxyState {
  return {
    tick: 0,
    factions: [],
    planets,
    fleets,
    hyperlanes: lanes,
    encounters: [],
  } as unknown as GalaxyState;
}

const CHAIN = ['s0', 's1', 's2', 's3'] as const;

// -----------------------------------------------------------------------------
// computeVisibleSystems
// -----------------------------------------------------------------------------

describe('galaxy/visibility — computeVisibleSystems', () => {
  test('an owned planet reveals its system and its 1-lane neighbours', () => {
    // charter owns s1 (neighbours s0, s2); s3 is two hops away → fogged.
    const planets = [
      planet('s0', null),
      planet('s1', 'charter'),
      planet('s2', 'marshalate'),
      planet('s3', 'marshalate'),
    ];
    const galaxy = galaxyOf(planets, [], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.has('s1')).toBe(true); // owned
    expect(visible.has('s0')).toBe(true); // neighbour
    expect(visible.has('s2')).toBe(true); // neighbour
    expect(visible.has('s3')).toBe(false); // two hops → fogged
  });

  test('a sensor-array planet reveals one extra ring (2 lanes)', () => {
    // charter owns s0; normally s0 reveals only s0 + s1. With a sensor-array
    // modifier the reveal extends one extra hop, so s2 becomes visible while
    // s3 (three hops away) stays fogged.
    const planets = [
      { ...planet('s0', 'charter'), modifiers: ['sensor-array'] as const },
      planet('s1', null),
      planet('s2', null),
      planet('s3', null),
    ];
    const galaxy = galaxyOf(planets, [], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.has('s0')).toBe(true); // owned
    expect(visible.has('s1')).toBe(true); // 1 hop
    expect(visible.has('s2')).toBe(true); // 2 hops — revealed by sensor array
    expect(visible.has('s3')).toBe(false); // 3 hops → still fogged
  });

  test('without a sensor array the same owned planet reveals only one hop', () => {
    // Regression guard for the sensor-array test above: baseline reveal is 1 hop.
    const planets = [
      planet('s0', 'charter'),
      planet('s1', null),
      planet('s2', null),
      planet('s3', null),
    ];
    const galaxy = galaxyOf(planets, [], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.has('s1')).toBe(true); // 1 hop
    expect(visible.has('s2')).toBe(false); // 2 hops → fogged without sensor array
  });

  test('a docked fleet reveals its system and neighbours', () => {
    const planets = CHAIN.map((s) => planet(s, null));
    const galaxy = galaxyOf(planets, [docked('f1', 'charter', 's2')], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.has('s2')).toBe(true);
    expect(visible.has('s1')).toBe(true);
    expect(visible.has('s3')).toBe(true);
    expect(visible.has('s0')).toBe(false);
  });

  test('a transit fleet reveals only its origin and origin neighbours, not the destination', () => {
    const planets = CHAIN.map((s) => planet(s, null));
    // charter fleet in transit s0 → s2 reveals s0 and its neighbour s1 only.
    // The destination s2 (and its neighbour s3) stay fogged until the fleet
    // actually docks at s2 — preventing scout-by-cancel exploits.
    const galaxy = galaxyOf(planets, [transit('f1', 'charter', 's0', 's2')], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.has('s0')).toBe(true); // origin
    expect(visible.has('s1')).toBe(true); // origin neighbour
    expect(visible.has('s2')).toBe(false); // destination — fogged until arrival
    expect(visible.has('s3')).toBe(false); // destination neighbour — fogged
  });

  test('enemy assets contribute nothing to the local faction visible set', () => {
    const planets = [
      planet('s0', 'marshalate'),
      planet('s1', 'marshalate'),
      planet('s2', 'marshalate'),
      planet('s3', 'marshalate'),
    ];
    const galaxy = galaxyOf(planets, [docked('r1', 'marshalate', 's0')], chainLanes(CHAIN));
    const visible = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    expect(visible.size).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// isFleetVisible
// -----------------------------------------------------------------------------

describe('galaxy/visibility — isFleetVisible', () => {
  const visible = new Set<string>(['s1', 's2']);

  test('own fleets are always visible, even deep in fog', () => {
    expect(isFleetVisible(docked('f', 'charter', 's3'), 'charter', visible)).toBe(true);
    expect(isFleetVisible(transit('f', 'charter', 's3', 's3'), 'charter', visible)).toBe(true);
  });

  test('a docked enemy fleet is visible iff its system is in range', () => {
    expect(isFleetVisible(docked('e', 'marshalate', 's2'), 'charter', visible)).toBe(true);
    expect(isFleetVisible(docked('e', 'marshalate', 's3'), 'charter', visible)).toBe(false);
  });

  test('a transiting enemy fleet is visible iff either endpoint is in range', () => {
    expect(isFleetVisible(transit('e', 'marshalate', 's0', 's1'), 'charter', visible)).toBe(true); // to-endpoint visible
    expect(isFleetVisible(transit('e', 'marshalate', 's2', 's3'), 'charter', visible)).toBe(true); // from-endpoint visible
    expect(isFleetVisible(transit('e', 'marshalate', 's0', 's3'), 'charter', visible)).toBe(false); // neither
  });
});
