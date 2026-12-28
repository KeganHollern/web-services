// @vitest-environment node
//
// systemRegistry — render-side lookup of a system's name and biome.
// Pins that main-map systems resolve to their authored biome, that names
// come from the game being played, and that unknown ids fall back safely (no
// throw), which is what keeps the renderer crash-free for synthetic test
// systems.

import { describe, expect, test } from 'vitest';

import { seedArmistice, seedTutorial } from '@core/scenarios';
import { GALAXY_MAP } from '@content/map';
import { TUTORIAL_MAP } from '@content/map/tutorial';

import { DEFAULT_BIOME, getBiome, getSystemName } from '../systemRegistry';

describe('systemRegistry', () => {
  test('every main-map system resolves to its biome', () => {
    for (const s of GALAXY_MAP) {
      expect(getBiome(s.systemId)).toBe(s.biome);
    }
  });

  test('names come from the game being played, though both maps use the same ids', () => {
    const main = seedArmistice(1, 'charter', 'marshalate');
    const tutorial = seedTutorial(1, 'charter', 'marshalate');
    for (const s of GALAXY_MAP) expect(getSystemName(s.systemId, main)).toBe(s.name);
    for (const s of TUTORIAL_MAP) expect(getSystemName(s.systemId, tutorial)).toBe(s.name);
  });

  test('the biome comes from the map of the era', () => {
    for (const s of TUTORIAL_MAP) expect(getBiome(s.systemId, 'tutorial')).toBe(s.biome);
  });

  test('unknown systemId falls back to the default biome', () => {
    expect(getBiome('system-does-not-exist')).toBe(DEFAULT_BIOME);
  });

  test('unknown or unnamed systems fall back to the raw id for their display name', () => {
    expect(getSystemName('system-does-not-exist', { planets: [] })).toBe('system-does-not-exist');
    const [planet] = seedTutorial(1, 'charter', 'marshalate').planets;
    const unnamed = { ...planet!, name: undefined };
    expect(getSystemName('system-00', { planets: [unnamed] })).toBe('system-00');
  });
});
