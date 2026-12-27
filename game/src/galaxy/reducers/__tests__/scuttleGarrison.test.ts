// @vitest-environment node
//
// `scuttle-garrison` reducer coverage.
//   - successful scuttle: planet's garrison is emptied; no fleet created.
//   - unknown planet id no-ops with `'planet-not-found'`.
//   - non-owner issuer no-ops with `'not-owner'`.
//   - empty garrison no-ops with `'garrison-empty'`.
//   - non-scuttle-garrison commands are skipped (single-walk friendly).
//   - purity: empty command list returns input by reference.

import { describe, expect, test } from 'vitest';

import type { Planet, PlanetId, ShipInstance } from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyScuttleGarrisonCommands } from '../scuttleGarrison';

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

function scuttleCmd(factionId: string, planetId: PlanetId): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'scuttle-garrison',
      payload: { planetId },
    },
  };
}

describe('applyScuttleGarrisonCommands', () => {
  test('empty command list returns input by reference', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter')];
    const result = applyScuttleGarrisonCommands(planets, []);
    expect(result.planets).toBe(planets);
    expect(result.trace).toEqual([]);
  });

  test('happy path — garrison empties; no fleet involved', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1', 'ship-2'])];
    const result = applyScuttleGarrisonCommands(planets, [scuttleCmd('charter', 'p1')]);
    const after = result.planets.find((p) => p.id === 'p1')!;
    expect(after.garrison).toEqual([]);
    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'scuttle-garrison', outcome: 'applied' },
    ]);
  });

  test('unknown planet id no-ops with planet-not-found', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const result = applyScuttleGarrisonCommands(planets, [scuttleCmd('charter', 'p-missing')]);
    expect(result.planets).toBe(planets);
    expect(result.trace).toEqual([
      {
        factionId: 'charter',
        type: 'scuttle-garrison',
        outcome: 'no-op',
        reason: 'planet-not-found',
      },
    ]);
  });

  test('non-owner issuer no-ops with not-owner', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const result = applyScuttleGarrisonCommands(planets, [scuttleCmd('marshalate', 'p1')]);
    expect(result.planets).toBe(planets);
    expect(result.trace).toEqual([
      {
        factionId: 'marshalate',
        type: 'scuttle-garrison',
        outcome: 'no-op',
        reason: 'not-owner',
      },
    ]);
  });

  test('empty garrison no-ops with garrison-empty', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', [])];
    const result = applyScuttleGarrisonCommands(planets, [scuttleCmd('charter', 'p1')]);
    expect(result.planets).toBe(planets);
    expect(result.trace).toEqual([
      {
        factionId: 'charter',
        type: 'scuttle-garrison',
        outcome: 'no-op',
        reason: 'garrison-empty',
      },
    ]);
  });

  test('non-scuttle-garrison commands are skipped', () => {
    const planets: readonly Planet[] = [planet('p1', 's1', 'charter', ['ship-1'])];
    const otherCmd: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'deploy-garrison',
        payload: { planetId: 'p1', newFleetId: 'fleet-deploy' },
      },
    };
    const result = applyScuttleGarrisonCommands(planets, [otherCmd]);
    expect(result.planets).toBe(planets);
    expect(result.trace).toEqual([]);
  });
});
