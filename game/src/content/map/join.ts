// Puts names, numbers and places together, one row per world.

import { WORLD_IDS } from './ids';
import { MIDDLE } from './layout';
import { REGION_IDS } from './regions';
import type { GalaxyMapSystem, Place, World, WorldFile } from './types';

/**
 * The rows in the order of `WORLD_IDS`, whatever file a world is in.
 *
 * @throws if a world is missing, in two files, without a place or in no region.
 *   The type check finds the same mistakes; this also stops a build that skipped it.
 */
export function joinMap(
  files: readonly WorldFile[],
  layout: Readonly<Record<string, Place>>,
): readonly GalaxyMapSystem[] {
  const worlds = new Map<string, World>();
  for (const file of files) {
    for (const [id, world] of Object.entries(file)) {
      if (worlds.has(id)) throw new Error(`map: ${id} is there twice`);
      worlds.set(id, world);
    }
  }

  const rows = WORLD_IDS.map((systemId, index): GalaxyMapSystem => {
    const number = String(index).padStart(2, '0');
    if (systemId !== `system-${number}`) {
      throw new Error(`map: ${systemId} is out of order in ids.ts`);
    }
    const world = worlds.get(systemId);
    if (world === undefined) throw new Error(`map: ${systemId} is in no file in worlds/`);
    const place = layout[systemId];
    if (place === undefined) throw new Error(`map: ${systemId} has no place in layout.ts`);
    if (!REGION_IDS.includes(place.region)) throw new Error(`map: ${systemId} is in no region`);
    return {
      index,
      systemId,
      planetId: `planet-${number}`,
      name: world.name,
      owner: place.owner,
      biome: world.biome,
      income: world.income,
      defenseRating: world.defenseRating,
      position: { x: MIDDLE.x + place.x, y: MIDDLE.y + place.y },
      ...(world.modifiers !== undefined ? { modifiers: world.modifiers } : {}),
      ...(place.home !== undefined ? { home: place.home } : {}),
      ...(place.label !== undefined ? { label: place.label } : {}),
    };
  });

  if (worlds.size !== WORLD_IDS.length) throw new Error('map: a world is not listed in ids.ts');
  return rows;
}
