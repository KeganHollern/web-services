// Render-side lookup from a star system's stable `systemId` to what players see
// of it: its name and the kind of world it is (galaxy view and backdrops).
//
// An id alone does not say which world is meant: the tutorial has its own map
// that uses `system-00` to `system-03` again. So the name is read from the game
// being played, and the biome from the map of its era.
//
// Why a separate render-side module rather than fields on `Planet`:
//   the biome is a pure cosmetic the sim never reads. Putting it
//   on `Planet` would bloat every replay fixture, persistence snapshot, and
//   state hash with data irrelevant to determinism. Keep sim state lean; let
//   the render layer resolve cosmetics by systemId here.
//
// Unknown ids (synthetic test systems) get a neutral `barren` biome, so the
// renderer never throws.

import type { EraId, GalaxyState } from '@core/types';
import { GALAXY_MAP, type GalaxyBiome } from '@content/map';
import { TUTORIAL_MAP } from '@content/map/tutorial';

// Default biome for systems not present in the authored map.
export const DEFAULT_BIOME: GalaxyBiome = 'barren';

export function getBiome(systemId: string, era: EraId = 'armistice'): GalaxyBiome {
  const map = era === 'tutorial' ? TUTORIAL_MAP : GALAXY_MAP;
  return map.find((s) => s.systemId === systemId)?.biome ?? DEFAULT_BIOME;
}

// Human-readable system name for the HUD. Falls back to the raw systemId for
// systems without a name so the renderer never shows blank.
export function getSystemName(systemId: string, galaxy: Pick<GalaxyState, 'planets'>): string {
  return galaxy.planets.find((p) => p.systemId === systemId)?.name ?? systemId;
}
