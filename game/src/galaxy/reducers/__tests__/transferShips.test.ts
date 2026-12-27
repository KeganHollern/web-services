// @vitest-environment node
//
// `transfer-ships` reducer coverage. Each rule from docs/fleets.md has
// its own test below:
//   - successful transfer moves shipIds from source to destination,
//     both fleets keep their ids and locations, only ship membership
//     shifts.
//   - emptied source fleet is removed (fleets.md empty-fleet
//     invariant).
//   - same-fleet transfer (`fromFleetId === toFleetId`) no-ops with
//     the `'transfer-same-fleet'` reason.
//   - mid-transit transfer (either side in transit) no-ops with
//     `'fleet-not-docked'`.
//   - cross-system transfer no-ops with `'fleets-not-co-located'`.
//   - cross-faction transfer (either fleet not owned by issuer)
//     no-ops with `'not-owner'`.
//   - empty / duplicate / missing-from-source ship ids no-op with the
//     right reason; partial removal must NOT happen on a malformed
//     payload.
//   - unknown fleet id (either side) no-ops with `'fleet-not-found'`.
//
// Cross-type / cross-tick race coverage (route + transfer, etc.)
// belongs in `galaxy/__tests__/reducerOrder.test.ts` if a documented
// race surfaces; this file pins the per-command sub-reducer in
// isolation, in the same shape as splitFleet.test.ts /
// mergeFleets.test.ts.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyTransferShipsCommands } from '../transferShips';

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

function transferCommand(
  factionId: string,
  fromFleetId: FleetId,
  toFleetId: FleetId,
  shipIds: readonly string[],
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'transfer-ships',
      payload: { fromFleetId, toFleetId, shipIds },
    },
  };
}

describe('transfer-ships — successful transfer', () => {
  test('moves shipIds from source to destination; both fleets keep ids/locations', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-1', 'ship-2', 'ship-3']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-4']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['ship-2']);
    const result = applyTransferShipsCommands(fleets, [cmd]);

    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'transfer-ships', outcome: 'applied' },
    ]);
    const source = result.fleets.find((f) => f.id === 'fleet-A')!;
    const dest = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(source.ships.map((s) => s.id)).toEqual(['ship-1', 'ship-3']);
    expect(dest.ships.map((s) => s.id)).toEqual(['ship-2', 'ship-4']);
    // Locations preserved; only membership shifts.
    expect(source.location).toEqual({ kind: 'docked', systemId: 'system-1' });
    expect(dest.location).toEqual({ kind: 'docked', systemId: 'system-1' });
    expect(source.ownerFactionId).toBe('charter');
    expect(dest.ownerFactionId).toBe('charter');
  });

  test('destination ships are id-sorted ascending after the merge', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-c', 'ship-a']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-d', 'ship-b']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['ship-c', 'ship-a']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    const dest = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(dest.ships.map((s) => s.id)).toEqual(['ship-a', 'ship-b', 'ship-c', 'ship-d']);
  });

  test('returned fleets array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-2', 'charter', 'system-1', ['s2', 's3']),
      dockedFleet('fleet-1', 'charter', 'system-1', ['s1']),
    ];
    const cmd = transferCommand('charter', 'fleet-2', 'fleet-1', ['s2']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-1', 'fleet-2']);
  });
});

describe('transfer-ships — empty-source removal (fleets.md)', () => {
  test('transferring every ship out removes the source fleet', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-1', 'ship-2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['ship-1', 'ship-2']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-B']);
    const dest = result.fleets[0]!;
    expect(dest.ships.map((s) => s.id)).toEqual(['ship-1', 'ship-2', 'ship-3']);
  });

  test('emptied-source removal does not touch unrelated fleets', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-2']),
      dockedFleet('fleet-C', 'charter', 'system-2', ['ship-3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['ship-1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-B', 'fleet-C']);
  });
});

describe('transfer-ships — validation', () => {
  test('same-fleet transfer silently no-ops with reason "transfer-same-fleet"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-1', 'ship-2']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-A', ['ship-1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('transfer-same-fleet');
    expect(result.fleets).toBe(fleets);
  });

  test('mid-transit source silently no-ops with reason "fleet-not-docked"', () => {
    const fleets: readonly Fleet[] = [
      transitFleet('fleet-A', 'charter', 'system-1', 'system-2', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-2', ['s3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-docked');
    expect(result.fleets).toBe(fleets);
  });

  test('mid-transit destination silently no-ops with reason "fleet-not-docked"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      transitFleet('fleet-B', 'charter', 'system-1', 'system-2', ['s3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-docked');
    expect(result.fleets).toBe(fleets);
  });

  test('cross-system transfer silently no-ops with reason "fleets-not-co-located"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-2', ['s3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleets-not-co-located');
    expect(result.fleets).toBe(fleets);
  });

  test('non-owner transfer silently no-ops with reason "not-owner"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
    ];
    // Marshalate issue against charter fleets.
    const cmd = transferCommand('marshalate', 'fleet-A', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });

  test('cross-faction transfer (destination owned by other faction) no-ops "not-owner"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'marshalate', 'system-1', ['s2']),
    ];
    // Charter issues; marshalate destination trips the issuer-owns check.
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });

  test('empty shipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', []);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
    expect(result.fleets).toBe(fleets);
  });

  test('duplicate shipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1', 's1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
    expect(result.fleets).toBe(fleets);
  });

  test('shipIds names a ship not in source → no-op "ship-not-in-fleet"; source untouched', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    // s1 is real; ghost is not. Partial removal of s1 must NOT happen.
    const cmd = transferCommand('charter', 'fleet-A', 'fleet-B', ['s1', 'ghost']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('ship-not-in-fleet');
    expect(result.fleets).toBe(fleets);
  });

  test('unknown source fleet → no-op with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-B', 'charter', 'system-1', ['s1'])];
    const cmd = transferCommand('charter', 'ghost', 'fleet-B', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
    expect(result.fleets).toBe(fleets);
  });

  test('unknown destination fleet → no-op with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const cmd = transferCommand('charter', 'fleet-A', 'ghost', ['s1']);
    const result = applyTransferShipsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
    expect(result.fleets).toBe(fleets);
  });
});

describe('applyTransferShipsCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyTransferShipsCommands(fleets, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const before = JSON.stringify(fleets);
    applyTransferShipsCommands(fleets, [transferCommand('charter', 'fleet-A', 'fleet-B', ['s1'])]);
    expect(JSON.stringify(fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const cmds = [transferCommand('charter', 'fleet-A', 'fleet-B', ['s2'])];
    const r1 = applyTransferShipsCommands(fleets, cmds);
    const r2 = applyTransferShipsCommands(fleets, cmds);
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });

  test('non-transfer commands are skipped (single-walk dispatch friendly)', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const otherCmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'deploy-garrison',
        payload: { planetId: 'p1', newFleetId: 'fleet-deploy' },
      },
    };
    const result = applyTransferShipsCommands(fleets, [otherCmd]);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });
});
