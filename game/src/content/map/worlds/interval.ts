// The worlds of the Interval. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const INTERVAL = {
  'system-06': {
    name: 'Merritt',
    biome: 'forest',
    income: 10,
    defenseRating: 1,
  },
  'system-07': {
    name: 'Ardavan',
    biome: 'barren',
    income: 10,
    defenseRating: 2,
  },
  'system-09': {
    name: 'Comfrey',
    biome: 'barren',
    income: 9,
    defenseRating: 0,
  },
  'system-12': {
    name: 'Giria',
    biome: 'forest',
    income: 8,
    defenseRating: 2,
  },
} as const satisfies WorldFile;
