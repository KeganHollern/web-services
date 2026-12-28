// The worlds of the Commonage. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const COMMONAGE = {
  'system-11': {
    name: 'Bocage',
    biome: 'forest',
    income: 10,
    defenseRating: 1,
  },
  'system-18': {
    name: 'Solfatara',
    biome: 'lava',
    income: 10,
    defenseRating: 1,
  },
  'system-22': {
    name: 'Amba',
    biome: 'barren',
    income: 6,
    defenseRating: 0,
  },
  'system-25': {
    name: 'Muskeg',
    biome: 'swamp',
    income: 3,
    defenseRating: 0,
  },
  'system-28': {
    name: 'Ekundayo',
    biome: 'city',
    income: 10,
    defenseRating: 1,
  },
  'system-32': {
    name: 'Halite',
    biome: 'barren',
    income: 3,
    defenseRating: 0,
  },
} as const satisfies WorldFile;
