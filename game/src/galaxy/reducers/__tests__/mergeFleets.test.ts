// @vitest-environment node
//
// `merge-fleets` reducer coverage. Each rule from docs/fleets.md has
// its own test below:
//   - successful merge collapses the listed fleets into the survivor
//     (`min(fleetIds)`), inheriting its location and owner, with the
//     union of every input fleet's ships in id-sorted order.
//   - mid-transit merge no-ops.
//   - cross-system merge no-ops.
//   - cross-faction merge no-ops (`not-owner` against the issuer; the
//     reducer doesn't reach the same-owner uniformity branch in v1's
//     authority model since the issuer-owns check fires first).
//   - fewer than 2 distinct ids no-ops with `invalid-payload`.
//   - unknown fleet id no-ops with `fleet-not-found`.
//
// Cross-type / cross-tick race coverage (route + merge, etc.) lives in
// `galaxy/__tests__/reducerOrder.test.ts`; this file pins the
// per-command sub-reducer in isolation.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyMergeFleetsCommands } from '../mergeFleets';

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

function mergeCommand(factionId: string, fleetIds: readonly FleetId[]): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'merge-fleets',
      payload: { fleetIds },
    },
  };
}

describe('merge-fleets — successful merge', () => {
  test('two fleets at same system → survivor keeps min id; absorbs all ships', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-1', 'ship-2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-3']),
    ];
    const cmd = mergeCommand('charter', ['fleet-A', 'fleet-B']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);

    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'merge-fleets', outcome: 'applied' },
    ]);
    expect(result.fleets).toHaveLength(1);
    const survivor = result.fleets[0]!;
    expect(survivor.id).toBe('fleet-A');
    expect(survivor.ownerFactionId).toBe('charter');
    expect(survivor.location).toEqual({ kind: 'docked', systemId: 'system-1' });
    expect(survivor.ships.map((s) => s.id)).toEqual(['ship-1', 'ship-2', 'ship-3']);
  });

  test('survivor is min(id) regardless of payload order', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-Z', 'charter', 'system-1', ['ship-z']),
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-a']),
      dockedFleet('fleet-M', 'charter', 'system-1', ['ship-m']),
    ];
    // Submit in jumbled order.
    const cmd = mergeCommand('charter', ['fleet-M', 'fleet-Z', 'fleet-A']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);

    expect(result.fleets).toHaveLength(1);
    expect(result.fleets[0]!.id).toBe('fleet-A');
    expect(result.fleets[0]!.ships.map((s) => s.id)).toEqual(['ship-a', 'ship-m', 'ship-z']);
  });

  test('three-way merge: survivor absorbs every fleet; others removed', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
      dockedFleet('fleet-C', 'charter', 'system-1', ['s3']),
      // Unrelated fleet at a different system — must not be touched.
      dockedFleet('fleet-D', 'charter', 'system-2', ['s4']),
    ];
    const cmd = mergeCommand('charter', ['fleet-A', 'fleet-B', 'fleet-C']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);

    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-A', 'fleet-D']);
    const survivor = result.fleets.find((f) => f.id === 'fleet-A')!;
    expect(survivor.ships.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
  });

  test('returned fleets array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-2', 'charter', 'system-1', ['s2']),
      dockedFleet('fleet-3', 'charter', 'system-1', ['s3']),
      dockedFleet('fleet-1', 'charter', 'system-2', ['s1']),
    ];
    // Merge fleet-2 + fleet-3; fleet-1 untouched (different system).
    const cmd = mergeCommand('charter', ['fleet-2', 'fleet-3']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-1', 'fleet-2']);
  });

  test('union ships are id-sorted ascending regardless of input fleet order', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['ship-c', 'ship-a']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['ship-d', 'ship-b']),
    ];
    const cmd = mergeCommand('charter', ['fleet-B', 'fleet-A']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.fleets[0]!.ships.map((s) => s.id)).toEqual([
      'ship-a',
      'ship-b',
      'ship-c',
      'ship-d',
    ]);
  });
});

describe('merge-fleets — validation', () => {
  test('mid-transit merge silently no-ops with reason "fleet-not-docked"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      transitFleet('fleet-B', 'charter', 'system-1', 'system-2', ['s2']),
    ];
    const cmd = mergeCommand('charter', ['fleet-A', 'fleet-B']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-docked');
    expect(result.fleets).toBe(fleets);
  });

  test('cross-system merge silently no-ops with reason "fleets-not-co-located"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-2', ['s2']),
    ];
    const cmd = mergeCommand('charter', ['fleet-A', 'fleet-B']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleets-not-co-located');
    expect(result.fleets).toBe(fleets);
  });

  test('cross-faction merge silently no-ops with reason "not-owner"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'marshalate', 'system-1', ['s2']),
    ];
    // Charter issues the merge — marshalate fleet trips the issuer-owns check.
    const cmd = mergeCommand('charter', ['fleet-A', 'fleet-B']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });

  test('fewer than 2 distinct ids → no-op with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2'])];
    const tooShort = mergeCommand('charter', ['fleet-A']);
    expect(applyMergeFleetsCommands(fleets, [tooShort]).trace[0]!.reason).toBe('invalid-payload');
    // Duplicate-only payload collapses to the same outcome.
    const dupOnly = mergeCommand('charter', ['fleet-A', 'fleet-A']);
    expect(applyMergeFleetsCommands(fleets, [dupOnly]).trace[0]!.reason).toBe('invalid-payload');
    // Empty payload also.
    const empty = mergeCommand('charter', []);
    expect(applyMergeFleetsCommands(fleets, [empty]).trace[0]!.reason).toBe('invalid-payload');
  });

  test('unknown fleet id → no-op with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const cmd = mergeCommand('charter', ['fleet-A', 'ghost']);
    const result = applyMergeFleetsCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
    expect(result.fleets).toBe(fleets);
  });
});

describe('applyMergeFleetsCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyMergeFleetsCommands(fleets, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
    ];
    const before = JSON.stringify(fleets);
    applyMergeFleetsCommands(fleets, [mergeCommand('charter', ['fleet-A', 'fleet-B'])]);
    expect(JSON.stringify(fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const cmds = [mergeCommand('charter', ['fleet-A', 'fleet-B'])];
    const r1 = applyMergeFleetsCommands(fleets, cmds);
    const r2 = applyMergeFleetsCommands(fleets, cmds);
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });

  test('non-merge commands are skipped (single-walk dispatch friendly)', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const otherCmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'deploy-garrison',
        payload: { planetId: 'p1', newFleetId: 'fleet-deploy' },
      },
    };
    const result = applyMergeFleetsCommands(fleets, [otherCmd]);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });
});
