// @vitest-environment node
//
// `scuttle-fleet` reducer coverage.
//   - successful scuttle removes the fleet from `GalaxyState.fleets`.
//   - unknown fleet id no-ops with `'fleet-not-found'`.
//   - non-owner issuer no-ops with `'not-owner'` (fleet untouched).
//   - mid-transit scuttle is allowed in v1 (the upkeep recovery path
//     must not stall waiting for arrival).
//   - non-scuttle commands in the same list are skipped (single-walk
//     dispatch friendly).
//   - purity: empty command list returns input by reference; input is
//     not mutated; same input → same output.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyScuttleFleetCommands } from '../scuttleFleet';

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

function scuttleFleetCmd(factionId: string, fleetId: FleetId): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: { type: 'scuttle-fleet', payload: { fleetId } },
  };
}

describe('scuttle-fleet — successful scuttle', () => {
  test('removes the named fleet from the fleet set', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const result = applyScuttleFleetCommands(fleets, [scuttleFleetCmd('charter', 'fleet-A')]);
    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'scuttle-fleet', outcome: 'applied' },
    ]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-B']);
  });

  test('mid-transit fleet can be scuttled (no docked restriction in v1)', () => {
    const fleets: readonly Fleet[] = [
      transitFleet('fleet-A', 'charter', 'system-1', 'system-2', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
    ];
    const result = applyScuttleFleetCommands(fleets, [scuttleFleetCmd('charter', 'fleet-A')]);
    expect(result.trace[0]).toEqual({
      factionId: 'charter',
      type: 'scuttle-fleet',
      outcome: 'applied',
    });
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-B']);
  });

  test('returned fleets array is sorted ascending by id', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-3', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-1', 'charter', 'system-1', ['s2']),
      dockedFleet('fleet-2', 'charter', 'system-1', ['s3']),
    ];
    const result = applyScuttleFleetCommands(fleets, [scuttleFleetCmd('charter', 'fleet-3')]);
    expect(result.fleets.map((f) => f.id)).toEqual(['fleet-1', 'fleet-2']);
  });
});

describe('scuttle-fleet — validation', () => {
  test('unknown fleet id silently no-ops with reason "fleet-not-found"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleFleetCommands(fleets, [scuttleFleetCmd('charter', 'ghost')]);
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
    expect(result.fleets).toBe(fleets);
  });

  test('non-owner issuer silently no-ops with reason "not-owner"', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleFleetCommands(fleets, [scuttleFleetCmd('marshalate', 'fleet-A')]);
    expect(result.trace[0]!.reason).toBe('not-owner');
    expect(result.fleets).toBe(fleets);
  });
});

describe('applyScuttleFleetCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const fleets: readonly Fleet[] = [dockedFleet('fleet-A', 'charter', 'system-1', ['s1'])];
    const result = applyScuttleFleetCommands(fleets, []);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1', 's2']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s3']),
    ];
    const before = JSON.stringify(fleets);
    applyScuttleFleetCommands(fleets, [scuttleFleetCmd('charter', 'fleet-A')]);
    expect(JSON.stringify(fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-1', ['s1']),
      dockedFleet('fleet-B', 'charter', 'system-1', ['s2']),
    ];
    const cmds = [scuttleFleetCmd('charter', 'fleet-A')];
    const r1 = applyScuttleFleetCommands(fleets, cmds);
    const r2 = applyScuttleFleetCommands(fleets, cmds);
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
    const result = applyScuttleFleetCommands(fleets, [otherCmd]);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });
});
