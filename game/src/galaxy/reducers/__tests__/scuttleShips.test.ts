// @vitest-environment node
//
// `scuttle-ships` reducer coverage.
//   - successful partial scuttle removes named ships, source keeps the
//     remainder (preserving id-sorted order).
//   - scuttling every ship empties the source → fleet is removed
//     (fleets.md empty-fleet invariant).
//   - mid-transit scuttle is allowed in v1 (mirror of scuttle-fleet).
//   - unknown fleet id no-ops with `'fleet-not-found'`.
//   - non-owner no-ops with `'not-owner'` (fleet untouched).
//   - empty / duplicate shipIds no-op with `'invalid-payload'`.
//   - shipIds names a ship not in source → `'ship-not-in-fleet'`;
//     partial removal must NOT happen.
//   - purity / determinism: empty list returns by reference, no input
//     mutation, same input → same output.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyScuttleShipsCommands } from '../scuttleShips';

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function dockedFleet(
  id: FleetId,
  ownerFactionId: string,
  systemId: string,
  shipIds: readonly string[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: shipIds.map(ship),
  };
}

function transitFleet(
  id: FleetId,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  shipIds: readonly string[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: 5,
    },
    ships: shipIds.map(ship),
  };
}

function scuttleShipsCmd(
  factionId: string,
  fleetId: FleetId,
  shipIds: readonly string[],
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: { type: 'scuttle-ships', payload: { fleetId, shipIds } },
  };
}

describe('scuttle-ships — successful scuttle', () => {
  test('removes named ships; source keeps remainder in id-sorted order', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2', 's3']),
    ];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-A', ['s2']),
    ]);
    expect(result.trace[0]).toEqual({
      factionId: 'charter',
      type: 'scuttle-ships',
      outcome: 'applied',
    });
    const source = result.fleets.find((f) => f.id === 'fleet-A')!;
    expect(source.ships.map((s) => s.id)).toEqual(['s1', 's3']);
  });

  test('scuttling every ship removes the fleet (empty-fleet invariant)', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-A', ['s1', 's2']),
    ]);
    expect(result.trace[0]!.outcome).toBe('applied');
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-B']);
  });

  test('mid-transit ships can be scuttled (no docked restriction in v1)', () => {
    const fleets: readonly Fleet[] = [
      transitFleet('fleet-A', 'charter', 'system-1', 'system-2', ['s1', 's2']),
    ];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-A', ['s1']),
    ]);
    expect(result.trace[0]!.outcome).toBe('applied');
    const source = result.fleets.find((f) => f.id === 'fleet-A')!;
    expect(source.ships.map((s) => s.id)).toEqual(['s2']);
    // Location preserved.
    expect(source.location.kind).toBe('transit');
  });

  test('returned fleets array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-2', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-1', 'charter', 'system-1', ['s3']),
    ];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-2', ['s1']),
    ]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-1', 'fleet-2']);
  });
});

describe('scuttle-ships — validation', () => {
  test('unknown fleet id silently no-ops with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleShipsCommands(fleets, [scuttleShipsCmd('charter', 'ghost', ['s1'])]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
    expect(result.fleets).toBe(fleets);
  });

  test('non-owner issuer silently no-ops with reason "not-owner"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('marshalate', 'fleet-A', ['s1']),
    ]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });

  test('empty shipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleShipsCommands(fleets, [scuttleShipsCmd('charter', 'fleet-A', [])]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
    expect(result.fleets).toBe(fleets);
  });

  test('duplicate shipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2'])];
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-A', ['s1', 's1']),
    ]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
    expect(result.fleets).toBe(fleets);
  });

  test('shipIds names a ship not in source → "ship-not-in-fleet"; source untouched', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2'])];
    // s1 is real; ghost is not. Partial removal of s1 must NOT happen.
    const result = applyScuttleShipsCommands(fleets, [
      scuttleShipsCmd('charter', 'fleet-A', ['s1', 'ghost']),
    ]);
    expect(result.trace[0]!.reason).toBe('ship-not-in-fleet');
    expect(result.fleets).toBe(fleets);
  });
});

describe('applyScuttleShipsCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleShipsCommands(fleets, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2'])];
    const before = JSON.stringify(fleets);
    applyScuttleShipsCommands(fleets, [scuttleShipsCmd('charter', 'fleet-A', ['s1'])]);
    expect(JSON.stringify(fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2'])];
    const cmds = [scuttleShipsCmd('charter', 'fleet-A', ['s1'])];
    const r1 = applyScuttleShipsCommands(fleets, cmds);
    const r2 = applyScuttleShipsCommands(fleets, cmds);
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });

  test('non-scuttle commands are skipped (single-walk dispatch friendly)', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const otherCmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'deploy-garrison',
        payload: { planetId: 'p1', newFleetId: 'fleet-deploy' },
      },
    };
    const result = applyScuttleShipsCommands(fleets, [otherCmd]);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });
});
