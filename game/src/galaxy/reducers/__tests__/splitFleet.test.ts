// @vitest-environment node
//
// `split-fleet` reducer coverage. Each rule from docs/fleets.md has its
// own test below:
//   - successful split moves `takeShipIds` into a new fleet at the
//     same docked system, with the source keeping the remainder.
//   - validates owner: a split issued by a non-owning faction no-ops.
//   - mid-transit splits no-op — this settles a route and a split on
//     the same fleet.
//   - empty / duplicate / unknown ship ids no-op with the right
//     reason; partial removal must NOT happen on a malformed payload.
//   - taking every ship is a rename (forbidden, fleets.md).
//   - newFleetId already in use is dropped (defensive — pre-allocated
//     id collision is a session-layer bug).
//
// Cross-type race coverage (route + split) lives in
// `galaxy/__tests__/reducerOrder.test.ts` — that's where the unified
// walk is the surface under test. This file pins the per-command
// sub-reducer in isolation.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applySplitFleetCommands } from '../splitFleet';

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

function splitCommand(
  factionId: string,
  fleetId: FleetId,
  takeShipIds: readonly string[],
  newFleetId: FleetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'split-fleet',
      payload: { fleetId, takeShipIds, newFleetId },
    },
  };
}

describe('split-fleet — successful split', () => {
  test('moves takeShipIds into the new fleet; source keeps remainder', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A', ['ship-1', 'ship-2', 'ship-3']),
    ];
    const cmd = splitCommand('charter', 'fleet-A', ['ship-2'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);

    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'split-fleet', outcome: 'applied' },
    ]);
    const source = result.fleets.find((f) => f.id === 'fleet-A')!;
    const split = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(source.ships.map((s) => s.id)).toEqual(['ship-1', 'ship-3']);
    expect(split.ships.map((s) => s.id)).toEqual(['ship-2']);
    expect(split.ownerFactionId).toBe('charter');
    expect(split.location).toEqual({ kind: 'docked', systemId: 'system-A' });
  });

  test('source keeps any pending multi-hop route; the split-off fleet inherits none', () => {
    // A docked fleet dwelling at an intermediate waypoint (it carries a
    // `route`) is split. The source remainder keeps the journey (it will
    // auto-advance next tick); the freshly-minted fleet stays put with no
    // route of its own.
    const fleets: readonly Fleet[] = [
      {
        ...dockedFleet('fleet-A', 'charter', 'system-A', ['ship-1', 'ship-2']),
        route: ['system-B', 'system-C'],
      },
    ];
    const cmd = splitCommand('charter', 'fleet-A', ['ship-2'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);

    const source = result.fleets.find((f) => f.id === 'fleet-A')!;
    const split = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(source.route).toEqual(['system-B', 'system-C']);
    expect(split.route).toBeUndefined();
  });

  test('new fleet ships array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A', ['ship-a', 'ship-b', 'ship-c', 'ship-d']),
    ];
    // takeShipIds in non-sorted order — split's output ships must
    // still be id-ascending per fleets.md invariant.
    const cmd = splitCommand('charter', 'fleet-A', ['ship-d', 'ship-b'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    const split = result.fleets.find((f) => f.id === 'fleet-B')!;
    expect(split.ships.map((s) => s.id)).toEqual(['ship-b', 'ship-d']);
  });

  test('returned fleets array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-2', 'charter', 'system-A', ['s1', 's2'])];
    const cmd = splitCommand('charter', 'fleet-2', ['s1'], 'fleet-1');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-1', 'fleet-2']);
  });
});

describe('split-fleet — validation', () => {
  test('non-owner split silently no-ops with reason "not-owner"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    const cmd = splitCommand('marshalate', 'fleet-A', ['s1'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });

  test('mid-transit split silently no-ops with reason "fleet-not-docked"', () => {
    // fleets.md — composition operations are forbidden mid-transit.
    // This also makes the race of a route and a split on the same fleet
    // deterministic: the later split no-ops.
    const fleets: readonly Fleet[] = [
      transitFleet('fleet-A', 'charter', 'system-A', 'system-B', ['s1', 's2']),
    ];
    const cmd = splitCommand('charter', 'fleet-A', ['s1'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-docked');
    expect(result.fleets).toBe(fleets);
  });

  test('unknown source fleet silently no-ops with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [];
    const cmd = splitCommand('charter', 'ghost', ['s1'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
  });

  test('empty takeShipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    const cmd = splitCommand('charter', 'fleet-A', [], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
  });

  test('duplicate takeShipIds silently no-ops with reason "invalid-payload"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    const cmd = splitCommand('charter', 'fleet-A', ['s1', 's1'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('invalid-payload');
  });

  test('takeShipIds names a ship not in source → no-op "ship-not-in-fleet"; source untouched', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    // s1 is real; ghost is not. Partial removal of s1 must NOT happen.
    const cmd = splitCommand('charter', 'fleet-A', ['s1', 'ghost'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('ship-not-in-fleet');
    // No mutation: source still has s1 and s2; no fleet-B created.
    expect(result.fleets).toBe(fleets);
  });

  test('taking every ship silently no-ops with reason "split-takes-all"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    const cmd = splitCommand('charter', 'fleet-A', ['s1', 's2'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('split-takes-all');
  });

  test('newFleetId collides with existing fleet → no-op "fleet-id-collision"', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-A', ['s3']),
    ];
    const cmd = splitCommand('charter', 'fleet-A', ['s1'], 'fleet-B');
    const result = applySplitFleetCommands(fleets, [cmd]);
    expect(result.trace[0]!.reason).toBe('fleet-id-collision');
  });
});

describe('applySplitFleetCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1'])];
    const result = applySplitFleetCommands(fleets, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    const before = JSON.stringify(fleets);
    applySplitFleetCommands(fleets, [splitCommand('charter', 'fleet-A', ['s1'], 'fleet-B')]);
    expect(JSON.stringify(fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2', 's3']),
    ];
    const cmds = [splitCommand('charter', 'fleet-A', ['s2'], 'fleet-B')];
    const r1 = applySplitFleetCommands(fleets, cmds);
    const r2 = applySplitFleetCommands(fleets, cmds);
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });

  test('newFleetId comes from the payload, not from the reducer (every peer agrees)', () => {
    // The issuing peer allocates the new fleet's id and stamps it into the
    // payload, so every peer sees the same id. This test pins that property
    // two ways:
    //   (1) the reducer reads `newFleetId` from the payload — varying the
    //       payload value varies the resulting fleet id one-for-one;
    //   (2) two independent reducer applications of the same payload (a
    //       stand-in for two peers each receiving the wire bytes) produce
    //       the same new-fleet id, with no nondeterminism leaking through.
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-A', ['s1', 's2'])];
    // (1) The id in the payload is the id that lands in `fleets`.
    const peerAlphaCmd = splitCommand('charter', 'fleet-A', ['s1'], 'peer-alpha-fleet-7');
    const peerBetaCmd = splitCommand('charter', 'fleet-A', ['s1'], 'peer-beta-fleet-3');
    const fromAlpha = applySplitFleetCommands(fleets, [peerAlphaCmd]);
    const fromBeta = applySplitFleetCommands(fleets, [peerBetaCmd]);
    expect(fromAlpha.fleets.map((f) => f.id).sort()).toEqual(['fleet-A', 'peer-alpha-fleet-7']);
    expect(fromBeta.fleets.map((f) => f.id).sort()).toEqual(['fleet-A', 'peer-beta-fleet-3']);

    // (2) Two peers each independently apply the same submitted command;
    // the new fleet's id is identical on both. JSON-encode the command in
    // between so this also covers the wire-shape round trip — Session.submit
    // serializes the payload before broadcasting and every peer rebuilds
    // the same `IssuedGalaxyCommand` from those bytes (encoding.test.ts
    // pins the bit-identical round trip; this just composes that with the
    // reducer to demonstrate end-to-end fleet-id agreement).
    const wire = JSON.stringify(peerAlphaCmd);
    const peer1Cmd = JSON.parse(wire) as IssuedGalaxyCommand;
    const peer2Cmd = JSON.parse(wire) as IssuedGalaxyCommand;
    const peer1 = applySplitFleetCommands(fleets, [peer1Cmd]);
    const peer2 = applySplitFleetCommands(fleets, [peer2Cmd]);
    const peer1NewFleet = peer1.fleets.find((f) => f.id === 'peer-alpha-fleet-7');
    const peer2NewFleet = peer2.fleets.find((f) => f.id === 'peer-alpha-fleet-7');
    expect(peer1NewFleet).toBeDefined();
    expect(peer2NewFleet).toBeDefined();
    expect(peer1NewFleet!.ships.map((s) => s.id)).toEqual(['s1']);
    expect(peer2NewFleet!.ships.map((s) => s.id)).toEqual(['s1']);
    expect(JSON.stringify(peer1.fleets)).toBe(JSON.stringify(peer2.fleets));
  });
});
