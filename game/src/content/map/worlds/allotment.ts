// The worlds of the Allotment. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const ALLOTMENT = {
  'system-15': {
    name: 'Stannary',
    biome: 'barren',
    income: 13,
    defenseRating: 2,
    modifiers: ['fortress'],
  },
  'system-17': {
    name: 'Shapla',
    biome: 'swamp',
    income: 8,
    defenseRating: 0,
  },
  'system-33': {
    name: 'Ozolin',
    biome: 'forest',
    income: 11,
    defenseRating: 2,
  },
  'system-34': {
    name: 'Mavuno',
    biome: 'forest',
    income: 13,
    defenseRating: 3,
  },
  'system-35': {
    name: 'Novena',
    biome: 'barren',
    income: 8,
    defenseRating: 0,
  },
} as const satisfies WorldFile;
