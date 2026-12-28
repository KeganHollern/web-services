import { expect, test } from 'vitest';
import { buildGalaxyReplayFixture } from './replay/galaxyReplayFixture.gen';
import { runWebRtcVehicle } from './replay/galaxyReplayVehicles';
import type { GalaxyReplayFixture } from '@galaxy/replay';

test('planet purchases and new build discounts agree on both multiplayer peers', async () => {
  const base = buildGalaxyReplayFixture();
  const fixture: GalaxyReplayFixture = {
    ...base,
    initialState: {
      ...base.initialState,
      factions: base.initialState.factions.map((f) => ({ ...f, credits: 10000 })),
    },
    charterCommands: [
      {
        atFrame: 0,
        command: {
          type: 'upgrade-planet',
          payload: { planetId: 'planet-00', modifierId: 'foundry' },
        },
      },
      {
        atFrame: 0,
        command: {
          type: 'upgrade-planet',
          payload: { planetId: 'planet-00', modifierId: 'shipyard' },
        },
      },
      ...base.charterCommands,
    ],
  };
  const result = await runWebRtcVehicle(fixture);
  expect(result.host).toEqual(result.guest);
  expect(result.host.some((h) => h.canonical.includes('modifiers=[foundry,shipyard]'))).toBe(true);
});
