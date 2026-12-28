// @vitest-environment node
//
// `cancel-route` reverse-direction integration test (covers
// docs/galaxy-commands.md post-revision behaviour through the full
// `galaxyTick` pipeline).
//
// The fleet is dispatched A→B over a lane whose per-route
// duration is exactly 10 ticks. After 3 forward ticks of progress, a
// `cancel-route` command is issued; the fleet must reverse onto the
// same arc, retrace it at the same speed, and dock at A exactly 3
// return ticks later — so 6 ticks total from dispatch. Intermediate
// positions on the return must mirror outbound positions tick-for-
// tick (modulo the one-tick "rewind" caused by the cancel command
// walk running before the transit-advance pass).

import { describe, expect, test } from 'vitest';

import type {
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipInstance,
} from '@core/types';

import type { IssuedGalaxyCommand } from '../commands';
import { galaxyTick, transitDurationTicks } from '../tick';

// Two planet positions with a non-degenerate transit duration `D`
// (computed via `transitDurationTicks`). The scenario exercises the
// cancel-then-retrace invariant for any D > 2: outbound 3 ticks +
// cancel + (D-2) advance ticks → docked at A.
const PLANET_A_POS = { x: 0, y: 0 };
const PLANET_B_POS = { x: 31, y: 0 };

function faction(id: FactionId): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, systemId: string, position: Planet['position']): Planet {
  return {
    id,
    systemId,
    ownerId: null,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position,
  };
}

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function transitFleet(
  id: string,
  ownerFactionId: FactionId,
  fromSystemId: string,
  toSystemId: string,
  transitProgress: number,
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'transit', fromSystemId, toSystemId, transitProgress },
    ships: [ship(`${id}-s0`)],
  };
}

function makeGalaxy(fleet: Fleet): GalaxyState {
  const factions = [faction('charter'), faction('marshalate')].sort(compareById);
  const planets = [
    planet('planet-A', 'system-A', PLANET_A_POS),
    planet('planet-B', 'system-B', PLANET_B_POS),
  ].sort(compareById);
  const hyperlanes: Hyperlane[] = [
    {
      id: 'lane-A-B',
      endpointASystemId: 'system-A',
      endpointBSystemId: 'system-B',
    },
  ];
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions,
    planets,
    fleets: [fleet],
    hyperlanes,
    encounters: [],
    techState: Object.fromEntries(factions.map((f) => [f.id, {}])),
    victoryRule: 'eliminate',
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

// Interpolated XY position the renderer would draw for an in-transit
// fleet — pure function of the fleet's transit location and the
// per-route duration, matching `galaxy/scene.ts` interpolation.
function interpolatedPosition(fleet: Fleet, galaxy: GalaxyState): { x: number; y: number } {
  const loc = fleet.location;
  if (loc.kind === 'docked') {
    const sys = galaxy.planets.find((p) => p.systemId === loc.systemId)!;
    return { x: sys.position.x, y: sys.position.y };
  }
  const from = galaxy.planets.find((p) => p.systemId === loc.fromSystemId)!.position;
  const to = galaxy.planets.find((p) => p.systemId === loc.toSystemId)!.position;
  const D = transitDurationTicks(from, to);
  const t = Math.min(1, loc.transitProgress / D);
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
}

function expectClose(p: { x: number; y: number }, q: { x: number; y: number }): void {
  expect(p.x).toBeCloseTo(q.x, 10);
  expect(p.y).toBeCloseTo(q.y, 10);
}

const FLEET_ID = 'fleet-1';
const CANCEL_CMD: IssuedGalaxyCommand = {
  factionId: 'charter',
  peerId: 'peer-charter',
  command: { type: 'cancel-route', payload: { fleetIds: [FLEET_ID] } },
};

describe('cancel-route — fleet reverses and retraces arc back to source', () => {
  test('A→B over D ticks, cancel after 3 forward ticks, docked at A on tick 6', () => {
    // Compute D dynamically — the invariant under test (2 ticks after
    // cancel always returns to A) holds for any D > 2.
    const D = transitDurationTicks(PLANET_A_POS, PLANET_B_POS);
    expect(D).toBeGreaterThan(2);

    // Start the fleet just-dispatched (transit progress 0). The
    // outbound advance runs at the end of each `galaxyTick`, so end-of-
    // tick-N progress = N (until arrival).
    const initial = transitFleet(FLEET_ID, 'charter', 'system-A', 'system-B', 0);
    let g = makeGalaxy(initial);

    // Record the interpolated position at the end of every tick so we
    // can compare outbound and return arcs.
    const positions: { x: number; y: number }[] = [];
    function recordPosition() {
      const f = g.fleets.find((x) => x.id === FLEET_ID)!;
      positions.push(interpolatedPosition(f, g));
    }

    // Outbound ticks 1, 2, 3.
    for (let i = 0; i < 3; i++) {
      g = galaxyTick(g).next;
      recordPosition();
    }

    // After 3 forward ticks, progress must be 3 (one increment per tick
    // since the start state was progress=0 in transit).
    const afterOutbound = g.fleets.find((x) => x.id === FLEET_ID)!;
    expect(afterOutbound.location.kind).toBe('transit');
    if (afterOutbound.location.kind !== 'transit') return;
    expect(afterOutbound.location.transitProgress).toBe(3);

    // Tick 4: issue cancel. The cancel reducer runs in the command walk
    // BEFORE the transit-advance pass, so the swap lands first
    // (progress D-3=7, direction B→A) and then advance bumps it to 8.
    const tickResult = galaxyTick(g, [CANCEL_CMD]);
    g = tickResult.next;
    recordPosition();
    const reverseTrace = tickResult.commandTrace.find((t) => t.type === 'cancel-route');
    expect(reverseTrace?.outcome).toBe('applied');
    const afterCancel = g.fleets.find((x) => x.id === FLEET_ID)!;
    expect(afterCancel.location.kind).toBe('transit');
    if (afterCancel.location.kind !== 'transit') return;
    expect(afterCancel.location.fromSystemId).toBe('system-B');
    expect(afterCancel.location.toSystemId).toBe('system-A');
    expect(afterCancel.location.transitProgress).toBe(D - 3 + 1);

    // Ticks 5, 6: continue advancing. On tick 6 the mirrored progress
    // reaches duration and the fleet docks at the original source.
    for (let i = 0; i < 2; i++) {
      g = galaxyTick(g).next;
      recordPosition();
    }
    const finalFleet = g.fleets.find((x) => x.id === FLEET_ID)!;
    expect(finalFleet.location.kind).toBe('docked');
    if (finalFleet.location.kind !== 'docked') return;
    expect(finalFleet.location.systemId).toBe('system-A');
    expect(g.tick).toBe(6);

    // Position mirror invariants. With outbound progress 1, 2, 3 and
    // reverse progress 8, 9 (= D - 2, D - 1) before docking at A:
    //   end-of-tick 2 outbound ≡ end-of-tick 4 return (both at the
    //                            arc point for outbound progress 2)
    //   end-of-tick 1 outbound ≡ end-of-tick 5 return (outbound prog 1)
    //   end-of-tick 6 return   = docked at A (outbound progress 0)
    // Use `toBeCloseTo` because the two interpolation paths reach the
    // same arc point through different float ops; bit-level equality
    // is not guaranteed for non-exactly-representable coords.
    expectClose(positions[3]!, positions[1]!);
    expectClose(positions[4]!, positions[0]!);
    expect(positions[5]).toEqual({ x: PLANET_A_POS.x, y: PLANET_A_POS.y });

    // Sanity: the apex (end of tick 3, last outbound) is the furthest
    // point along the arc — strictly further from A than every post-
    // cancel return-trip position.
    const distFromA = (p: { x: number; y: number }) => {
      const dx = p.x - PLANET_A_POS.x;
      const dy = p.y - PLANET_A_POS.y;
      return Math.sqrt(dx * dx + dy * dy);
    };
    expect(distFromA(positions[2]!)).toBeGreaterThan(distFromA(positions[3]!));
    expect(distFromA(positions[3]!)).toBeGreaterThan(distFromA(positions[4]!));
    expect(distFromA(positions[4]!)).toBeGreaterThan(distFromA(positions[5]!));
  });

  test('cancel does not mutate the input galaxy snapshot', () => {
    const initial = transitFleet(FLEET_ID, 'charter', 'system-A', 'system-B', 4);
    const g = makeGalaxy(initial);
    const beforeJson = JSON.stringify(g);
    galaxyTick(g, [CANCEL_CMD]);
    expect(JSON.stringify(g)).toBe(beforeJson);
  });

  test('same input produces bit-identical output (determinism canary)', () => {
    const a = makeGalaxy(transitFleet(FLEET_ID, 'charter', 'system-A', 'system-B', 4));
    const b = makeGalaxy(transitFleet(FLEET_ID, 'charter', 'system-A', 'system-B', 4));
    const aTicked = galaxyTick(a, [CANCEL_CMD]).next;
    const bTicked = galaxyTick(b, [CANCEL_CMD]).next;
    expect(JSON.stringify(aTicked)).toBe(JSON.stringify(bTicked));
  });
});
