// @vitest-environment node
// Exercise the sole shipped brain through real wars: orders, expansion,
// production, encounters, reinforcements and battle-result fold-back.
import { describe, expect, test } from 'vitest';

import { CommanderAiDriver } from '@ai/index';
import { RngStream } from '@core/rng';
import { createBenchmarkGalaxy } from './benchmarkGalaxy';
import { runHeadlessMatch } from './headlessMatch';

const SEED = 0xa15ed;

describe('commander gameplay', () => {
  test.each(['authored', 'symmetric'] as const)(
    '%s map: both commanders expand and build a navy, and battles resolve',
    (map) => {
      const sides = ['charter', 'marshalate'] as const;
      const peakPlanets = { charter: 0, marshalate: 0 };
      const peakShips = { charter: 0, marshalate: 0 };
      const driver = (factionId: string) =>
        new CommanderAiDriver({
          factionId,
          cadenceK: 20,
          rng: new RngStream(`gameplay:${factionId}`),
          perfectInfo: true,
        });
      const result = runHeadlessMatch({
        seed: SEED,
        initialGalaxy: map === 'symmetric' ? createBenchmarkGalaxy(SEED) : undefined,
        drivers: { charter: driver('charter'), marshalate: driver('marshalate') },
        onSample(galaxy) {
          for (const side of sides) {
            const planets = galaxy.planets.filter((p) => p.ownerId === side);
            const ships =
              planets.reduce((n, p) => n + p.garrison.length, 0) +
              galaxy.fleets
                .filter((f) => f.ownerFactionId === side)
                .reduce((n, f) => n + f.ships.length, 0);
            peakPlanets[side] = Math.max(peakPlanets[side], planets.length);
            peakShips[side] = Math.max(peakShips[side], ships);
          }
        },
      });
      for (const side of sides) {
        expect(peakPlanets[side]).toBeGreaterThan(2);
        expect(peakShips[side]).toBeGreaterThan(3);
      }
      expect(result.battlesStarted).toBeGreaterThan(0);
      expect(result.battlesResolved).toBeGreaterThan(0);
      expect(result.battlesResolved).toBeLessThanOrEqual(result.battlesStarted);
      expect(result.endedAtTick).toBeLessThanOrEqual(36_000);
    },
    120_000,
  );
});
