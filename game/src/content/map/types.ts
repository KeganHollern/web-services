// The shapes of the map data.

import type { SideId } from '../text/sides';
import type { WorldId } from './ids';
import type { RegionId } from './regions';
import type { PlanetModifierId } from '@core/types';

// What a world looks like: its sphere on the map and the backdrop of battles
// there. Only drawing reads it, so it isn't copied into the game state.
export type GalaxyBiome =
  | 'desert'
  | 'ice'
  | 'ocean'
  | 'forest'
  | 'gas-giant'
  | 'city'
  | 'lava'
  | 'barren'
  | 'swamp';

export type World = {
  readonly name: string;
  readonly biome: GalaxyBiome;
  /**
   * Credits per second, from 3 (hardly anyone lives there) to 16 (the richest).
   * The worlds near both starts add up to about the same; the rich ones in the
   * middle are guarded and meant for later in the game.
   */
  readonly income: number;
  /**
   * 0 to 4; anything above counts as 4, so that every world can be taken. An
   * attacker makes no progress until the square root of its capture power is
   * higher than this.
   */
  readonly defenseRating: number;
  /** Traits; leave the line out if there are none. `fortress` adds 1 to the defense, up to 4. */
  readonly modifiers?: readonly PlanetModifierId[];
};

/** What a file in `worlds/` holds. */
export type WorldFile = Readonly<Partial<Record<WorldId, World>>>;

/** Which side of a world its name stands on. */
export type LabelSide = 'left' | 'right';

/** Where a world lies and who starts there. */
export type Place = {
  /** Whole units from the middle of the map, west to east. */
  readonly x: number;
  /** The same, north to south. */
  readonly y: number;
  readonly region: RegionId;
  readonly owner: SideId | null;
  /** The side whose first fleet starts here. Each side has exactly one. */
  readonly home?: SideId;
  /** Without it the name stands below the world. */
  readonly label?: LabelSide;
};

/** One world with everything the game knows about it. */
export type GalaxyMapSystem = World & {
  readonly index: number;
  readonly systemId: string;
  readonly planetId: string;
  readonly owner: SideId | null;
  readonly position: { readonly x: number; readonly y: number };
  readonly home?: SideId;
  readonly label?: LabelSide;
};
