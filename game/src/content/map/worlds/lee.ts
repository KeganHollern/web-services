// The worlds of the Lee. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const LEE = {
  'system-14': {
    name: 'Querencia',
    biome: 'forest',
    income: 8,
    defenseRating: 1,
  },
  'system-29': {
    name: 'Nagisa',
    biome: 'ocean',
    income: 16,
    defenseRating: 2,
    modifiers: ['shipyard', 'repair-yard'],
  },
  'system-30': {
    name: 'Kalayo',
    biome: 'lava',
    income: 11,
    defenseRating: 1,
    modifiers: ['foundry'],
  },
  'system-37': {
    name: 'Thabana',
    biome: 'barren',
    income: 7,
    defenseRating: 0,
  },
} as const satisfies WorldFile;
