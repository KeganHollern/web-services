// @vitest-environment node
// A real capture must finish even when income makes a more tempting expansion
// newly affordable. This exercises the commander's ledger across committed
// ticks, including the enemy-owned -> neutral -> owned transition.
import { describe, expect, test } from 'vitest';

import { CommanderAiDriver } from '@ai/index';
import { captureBaseRate } from '@core/balance';
import { RngStream } from '@core/rng';
import type { GalaxyCommand, IssuedGalaxyCommand } from '@galaxy/commands';
import { galaxyTick } from '@galaxy/tick';
import type { AiCommand } from '@session/aiPeer';
import { makeGalaxy, ship } from '../../src/ai/commander/__tests__/helpers';

describe.each([20, 60, 200])('commander capture commitment at cadence %i', (cadenceK) => {
  test.each([null, 'charter'] as const)(
    'finishes the claim from initial owner %s before retasking',
    (owner) => {
      let galaxy = makeGalaxy({
        planets: [
          { id: 'home', owner: 'marshalate', income: 25, x: 0 },
          {
            id: 'claim',
            owner,
            income: 0,
            capturingFaction: 'marshalate',
            captureProgress: 0.3,
            x: 10,
          },
          { id: 'tempting', owner: null, income: 100, x: 20 },
          {
            id: 'enemy',
            owner: 'charter',
            income: 0,
            garrison: [ship('frigate', 'enemy-garrison')],
            x: 30,
          },
        ],
        fleets: [
          {
            id: 'capturer',
            owner: 'marshalate',
            at: 'claim',
            ships: [ship('cruiser', 'capture-cruiser')],
          },
        ],
        lanes: [
          ['home', 'claim'],
          ['claim', 'tempting'],
          ['tempting', 'enemy'],
        ],
        credits: { marshalate: 0, charter: 0 },
      });
      const pending: AiCommand[] = [];
      const driver = new CommanderAiDriver({
        factionId: 'marshalate',
        cadenceK,
        rng: new RngStream('capture-commitment'),
        perfectInfo: true,
      });
      driver.attach({ submit: (command) => pending.push(command) });
      // One cruiser has capture power 4. Allow both capture phases plus a
      // cadence cycle, but require ownership to actually change, not just idle.
      const tickLimit = Math.ceil((owner === null ? 0.7 : 1.7) / (captureBaseRate * 2)) + cadenceK;
      let completed = false;
      let sawNeutralization = false;
      let sawFundedExpansion = false;
      try {
        for (let tick = 0; tick < tickLimit; tick++) {
          driver.onTickCommitted(galaxy.tick, galaxy);
          const issued: IssuedGalaxyCommand[] = pending.splice(0).map((command) => {
            if (command.type === 'route-fleet') {
              const payload = command.payload as {
                fleetIds: readonly string[];
                destinationPlanetId: string;
              };
              if (payload.fleetIds.includes('capturer'))
                expect(payload.destinationPlanetId).toBe('planet-claim');
            }
            return {
              factionId: 'marshalate',
              peerId: 'ai-marshalate',
              command: { type: command.type, payload: command.payload } as GalaxyCommand,
            };
          });
          galaxy = galaxyTick(galaxy, issued, null, 1).next;
          const claim = galaxy.planets.find((planet) => planet.id === 'planet-claim')!;
          if (owner === 'charter' && claim.ownerId === null) sawNeutralization = true;
          if ((galaxy.factions.find((faction) => faction.id === 'marshalate')?.credits ?? 0) > 0)
            sawFundedExpansion = true;
          if (claim.ownerId === 'marshalate') {
            completed = true;
            break;
          }
        }
      } finally {
        driver.onClose();
      }
      expect(completed).toBe(true);
      expect(sawFundedExpansion).toBe(true);
      if (owner === 'charter') expect(sawNeutralization).toBe(true);
    },
  );
});
