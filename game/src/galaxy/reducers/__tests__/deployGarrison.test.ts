// @vitest-environment node
//
// `deploy-garrison` reducer coverage.
//   - successful deploy: garrison empties, new docked fleet at planet's
//     system contains every garrison ship in id-sorted order.
//   - unknown planet id no-ops with `'planet-not-found'`.
//   - non-owner issuer no-ops with `'not-owner'`.
//   - empty garrison no-ops with `'garrison-empty'`.
//   - newFleetId collision no-ops with `'fleet-id-collision'`.
//   - non-deploy commands in the same list are skipped (single-walk
//     dispatch friendly).
//   - purity: empty command list returns inputs by reference; same
//     input → same output.

import { describe, expect, test } from 'vitest';

import type { Fleet, FleetId, Planet, PlanetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyDeployGarrisonCommands } from '../deployGarrison';

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function planet(
  id: PlanetId,
  systemId: string,
  ownerId: string | null,
  garrisonShipIds: readonly string[] = [],
): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison: garrisonShipIds.map(ship),
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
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

function deployCmd(
  factionId: string,
  planetId: PlanetId,
  newFleetId: FleetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'deploy-garrison',
      payload: { planetId, newFleetId },
    },
  };
}

describe('applyDeployGarrisonCommands', () => {
  test('empty command list returns inputs by reference', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter')];
    const fleets: readonly Fleet[] = [];
    const result = applyDeployGarrisonCommands(planets, fleets, []);
    expect(result.planets).toBe(planets);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([]);
  });

  test('happy path — garrison empties, new docked fleet appears at planet system', () => {
    const planets: readonly Planet[] = [
      planet('p1', 's1', 'charter', ['ship-1', 'ship-2', 'ship-3']),
    ];
    const fleets: readonly Fleet[] = [];
    const result = applyDeployGarrisonCommands(planets, fleets, [
      deployCmd('charter', 'p1', 'fleet-deploy'),
    ]);
    const after = result.planets.find((p) => p.id === 'p1')!;
    expect(after.garrison).toEqual([]);
    expect(result.fleets.length).toBe(1);
    const newFleet = result.fleets[0]!;
    expect(newFleet.id).toBe('fleet-deploy');
    expect(newFleet.ownerFactionId).toBe('charter');
    expect(newFleet.location).toEqual({ kind: 'docked', systemId: 's1' });
    expect(newFleet.ships.map((s) => s.id)).toEqual(['ship-1', 'ship-2', 'ship-3']);
    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'deploy-garrison', outcome: 'applied' },
    ]);
  });

  test('new fleet ships are id-sorted ascending even if garrison was not', () => {
    // Force an unsorted garrison input — even though the build-queue
    // tick maintains the invariant, the reducer must not depend on it.
    const planets: readonly Planet[] = [
      {
        ...planet('p1', 's1', 'charter'),
        garrison: [ship('ship-c'), ship('ship-a'), ship('ship-b')],
      },
    ];
    const result = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p1', 'fleet-deploy')],
    );
    expect(result.fleets[0]!.ships.map((s) => s.id)).toEqual(['ship-a', 'ship-b', 'ship-c']);
  });

  test('unknown planet id no-ops with planet-not-found', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter')];
    const result = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p-missing', 'fleet-deploy')],
    );
    expect(result.planets).toBe(planets);
    expect(result.fleets).toEqual([]);
    expect(result.trace).toEqual([
      {
        factionId: 'charter',
        type: 'deploy-garrison',
        outcome: 'no-op',
        reason: 'planet-not-found',
      },
    ]);
  });

  test('non-owner issuer no-ops with not-owner (planet untouched)', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const result = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('marshalate', 'p1', 'fleet-deploy')],
    );
    expect(result.planets).toBe(planets);
    expect(result.fleets).toEqual([]);
    expect(result.trace).toEqual([
      {
        factionId: 'marshalate',
        type: 'deploy-garrison',
        outcome: 'no-op',
        reason: 'not-owner',
      },
    ]);
  });

  test('empty garrison no-ops with garrison-empty', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', [])];
    const result = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p1', 'fleet-deploy')],
    );
    expect(result.planets).toBe(planets);
    expect(result.fleets).toEqual([]);
    expect(result.trace).toEqual([
      {
        factionId: 'charter',
        type: 'deploy-garrison',
        outcome: 'no-op',
        reason: 'garrison-empty',
      },
    ]);
  });

  test('newFleetId collision no-ops with fleet-id-collision', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-existing', 'charter', 's1', ['ship-other']),
    ];
    const result = applyDeployGarrisonCommands(planets, fleets, [
      deployCmd('charter', 'p1', 'fleet-existing'),
    ]);
    expect(result.planets).toBe(planets);
    expect(result.fleets).toBe(fleets);
    expect(result.trace).toEqual([
      {
        factionId: 'charter',
        type: 'deploy-garrison',
        outcome: 'no-op',
        reason: 'fleet-id-collision',
      },
    ]);
  });

  test('non-deploy commands in the same list are skipped', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const otherCmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'scuttle-garrison',
        payload: { planetId: 'p1' },
      },
    };
    const result = applyDeployGarrisonCommands(planets, [], [otherCmd]);
    expect(result.planets).toBe(planets);
    expect(result.fleets).toEqual([]);
    expect(result.trace).toEqual([]);
  });

  test('determinism — same input → same output', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1', 'ship-2'])];
    const r1 = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p1', 'fleet-deploy')],
    );
    const r2 = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p1', 'fleet-deploy')],
    );
    expect(r1.planets).toEqual(r2.planets);
    expect(r1.fleets).toEqual(r2.fleets);
    expect(r1.trace).toEqual(r2.trace);
  });

  test('two same-tick deploys against same planet: first wins, second sees empty garrison', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const result = applyDeployGarrisonCommands(
      planets,
      [],
      [deployCmd('charter', 'p1', 'fleet-A'), deployCmd('charter', 'p1', 'fleet-B')],
    );
    const fleetIds = result.fleets.map((f) => f.id);
    expect(fleetIds).toContain('fleet-A');
    expect(fleetIds).not.toContain('fleet-B');
    expect(result.trace.map((t) => `${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'applied:',
      'no-op:garrison-empty',
    ]);
  });
});
