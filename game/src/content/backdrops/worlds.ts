// Which picture each world shows, by system id. A world that isn't listed gets a
// picture of its kind, always the same one.

import type { BackdropId } from './pictures';

type WorldBackdrops = Readonly<Record<string, BackdropId>>;

export const WORLD_BACKDROPS: WorldBackdrops = {
  'system-00': 'city-1',
  'system-01': 'barren-1',
  'system-02': 'ocean-1',
  'system-03': 'barren-2',
  'system-04': 'ocean-2',
  'system-05': 'forest-1',
  'system-06': 'forest-2',
  'system-07': 'barren-3',
  'system-08': 'forest-3',
  'system-09': 'barren-4',
  'system-10': 'city-2',
  'system-11': 'forest-4',
  'system-12': 'forest-5',
  'system-13': 'desert-1',
  'system-14': 'forest-6',
  'system-15': 'barren-5',
  'system-16': 'city-3',
  'system-17': 'swamp-1',
  'system-18': 'lava-2',
  'system-19': 'desert-2',
  'system-20': 'desert-3',
  'system-21': 'barren-7',
  'system-22': 'barren-6',
  'system-23': 'swamp-2',
  'system-24': 'desert-4',
  'system-25': 'swamp-3',
  'system-26': 'ocean-3',
  'system-27': 'forest-7',
  'system-28': 'city-4',
  'system-29': 'ocean-4',
  'system-30': 'lava-1',
  'system-31': 'gas-giant-1',
  'system-32': 'barren-8',
  'system-33': 'forest-8',
  'system-34': 'forest-9',
  'system-35': 'barren-9',
  'system-36': 'ocean-5',
  'system-37': 'barren-10',
  'system-38': 'ice-1',
  'system-39': 'desert-5',

  // The battle scene without a galaxy (`?scene=battle`), and battles that don't
  // say where they are.
  'demo-system': 'forest-10',
  unknown: 'forest-10',
};

// The tutorial has its own four worlds under the same ids as the main map.
export const TUTORIAL_BACKDROPS: WorldBackdrops = {
  'system-00': 'city-1',
  'system-01': 'barren-4',
  'system-02': 'barren-5',
  'system-03': 'forest-9',
};
