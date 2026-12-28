// @vitest-environment node
//
// `cancel-route` reducer coverage. Per docs/galaxy-commands.md:
//   - Cancel reverses the route in place: swaps `fromSystemId` ↔
//     `toSystemId` and mirrors `transitProgress` (`progress' = D - P`,
//     where D = `transitDurationTicks(from, to)`). The fleet stays in
//     `transit` and retraces its arc back to the original source at
//     the same speed; arrival fires through the normal advance path.
//   - Cancelling a docked fleet silently no-ops with reason
//     'fleet-not-in-transit'.
//   - Non-owner cancel silently no-ops with reason 'not-owner'.
//   - Multi-fleet fan-out: each fleet validates independently.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, Planet, ShipInstance, Vec2 } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { transitDurationTicks } from '../../tick';
import { applyCancelRouteCommands } from '../cancelRoute';

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function dockedFleet(id: FleetId, ownerFactionId: string, systemId: string): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: [ship(`${id}-s0`)],
  };
}

function transitFleet(
  id: FleetId,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  progress: number,
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: progress,
    },
    ships: [ship(`${id}-s0`)],
  };
}

function planet(id: string, systemId: string, position: Vec2): Planet {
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

// Two planets, positions chosen to give a non-degenerate transit
// duration `D` (computed via `transitDurationTicks` in each test below)
// so the cancel-route reverse-math is exercised at a P ∈ (0, D) point.
const PLANETS_D10: readonly Planet[] = [
  planet('planet-A', 'system-A', { x: 0, y: 0 }),
  planet('planet-B', 'system-B', { x: 31, y: 0 }),
];

function cancelCommand(factionId: string, fleetIds: readonly FleetId[]): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'cancel-route',
      payload: {
        fleetIds: [...fleetIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      },
    },
  };
}

// -----------------------------------------------------------------------------
// cancel-route — reverse-direction semantics
// -----------------------------------------------------------------------------

describe('cancel-route — reverses the route in place', () => {
  test('swaps endpoints and mirrors transitProgress (D - P)', () => {
    const D = transitDurationTicks(PLANETS_D10[0]!.position, PLANETS_D10[1]!.position);
    expect(D).toBeGreaterThan(5); // sanity: non-degenerate duration
    const P = 3;
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', P);
    const cmd = cancelCommand('charter', ['fleet-1']);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    const after = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(after.location.kind).toBe('transit');
    if (after.location.kind !== 'transit') return;
    expect(after.location.fromSystemId).toBe('system-B');
    expect(after.location.toSystemId).toBe('system-A');
    expect(after.location.transitProgress).toBe(D - P);
    expect(result.trace[0]!.outcome).toBe('applied');
  });

  test('clears any pending multi-hop route when reversing (abandons the journey)', () => {
    // A fleet mid-leg with further waypoints queued. Cancelling reverses the
    // current leg AND drops the remaining route — the fleet heads back to the
    // leg origin and stops, rather than resuming the abandoned journey.
    const fleet: Fleet = {
      ...transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 3),
      route: ['system-C', 'system-D'],
    };
    const cmd = cancelCommand('charter', ['fleet-1']);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    const after = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(after.location.kind).toBe('transit');
    if (after.location.kind !== 'transit') return;
    // Leg reversed (B→A) as usual.
    expect(after.location.fromSystemId).toBe('system-B');
    expect(after.location.toSystemId).toBe('system-A');
    // Pending route dropped.
    expect(after.route).toBeUndefined();
  });

  test('cancel of a docked fleet silently no-ops with reason "fleet-not-in-transit"', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A');
    const cmd = cancelCommand('charter', ['fleet-1']);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('fleet-not-in-transit');
    // No mutation: input array passes through.
    const after = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(after).toBe(fleet);
  });

  test('non-owner cancel silently no-ops with reason "not-owner"', () => {
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 5);
    const cmd = cancelCommand('marshalate', ['fleet-1']);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('not-owner');
    // Fleet unchanged: still heading A → B with original progress.
    const after = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(after.location.kind).toBe('transit');
    if (after.location.kind === 'transit') {
      expect(after.location.fromSystemId).toBe('system-A');
      expect(after.location.toSystemId).toBe('system-B');
      expect(after.location.transitProgress).toBe(5);
    }
  });

  test('cancel of an unknown fleet silently no-ops with reason "fleet-not-found"', () => {
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 5);
    const cmd = cancelCommand('charter', ['ghost']);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
  });

  test('empty fleetIds payload silently no-ops once with reason "invalid-payload"', () => {
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 5);
    const cmd = cancelCommand('charter', []);
    const result = applyCancelRouteCommands([fleet], PLANETS_D10, [cmd]);

    expect(result.trace.length).toBe(1);
    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('invalid-payload');
  });
});

// -----------------------------------------------------------------------------
// Multi-fleet fan-out
// -----------------------------------------------------------------------------

describe('cancel-route — multi-fleet fan-out', () => {
  test('processes each fleet independently; mixed states emit one trace entry per fleet', () => {
    const inTransit = transitFleet('fleet-A', 'charter', 'system-A', 'system-B', 4);
    const docked = dockedFleet('fleet-B', 'charter', 'system-A');
    const enemyTransit = transitFleet('fleet-C', 'marshalate', 'system-A', 'system-B', 9);
    const cmd = cancelCommand('charter', ['fleet-A', 'fleet-B', 'fleet-C']);
    const result = applyCancelRouteCommands([inTransit, docked, enemyTransit], PLANETS_D10, [cmd]);

    // Three trace entries, in input order.
    expect(result.trace.length).toBe(3);
    expect(result.trace.map((t) => `${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'applied:',
      'no-op:fleet-not-in-transit',
      'no-op:not-owner',
    ]);

    // fleet-A reversed: now B → A with mirrored progress.
    const D = transitDurationTicks(PLANETS_D10[0]!.position, PLANETS_D10[1]!.position);
    const a = result.fleets.find((f) => f.id === 'fleet-A')!;
    expect(a.location.kind).toBe('transit');
    if (a.location.kind === 'transit') {
      expect(a.location.fromSystemId).toBe('system-B');
      expect(a.location.toSystemId).toBe('system-A');
      expect(a.location.transitProgress).toBe(D - 4);
    }
    // fleet-B unchanged.
    const b = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(b).toBe(docked);
    // fleet-C unchanged.
    const c = result.fleets.find((f) => f.id === 'fleet-C')!;
    expect(c).toBe(enemyTransit);
  });
});

// -----------------------------------------------------------------------------
// Determinism / purity
// -----------------------------------------------------------------------------

describe('applyCancelRouteCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets = [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 1)];
    const result = applyCancelRouteCommands(fleets, PLANETS_D10, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets or planets', () => {
    const fleets = [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 7)];
    const beforeFleets = JSON.stringify(fleets);
    const beforePlanets = JSON.stringify(PLANETS_D10);
    applyCancelRouteCommands(fleets, PLANETS_D10, [cancelCommand('charter', ['fleet-1'])]);
    expect(JSON.stringify(fleets)).toBe(beforeFleets);
    expect(JSON.stringify(PLANETS_D10)).toBe(beforePlanets);
  });

  test('same input produces identical output across runs', () => {
    const fleets = [
      transitFleet('fleet-A', 'charter', 'system-A', 'system-B', 3),
      transitFleet('fleet-B', 'charter', 'system-B', 'system-A', 5),
    ];
    const cmds = [cancelCommand('charter', ['fleet-A', 'fleet-B'])];
    const r1 = applyCancelRouteCommands(fleets, PLANETS_D10, cmds);
    const r2 = applyCancelRouteCommands(fleets, PLANETS_D10, cmds);
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });
});
