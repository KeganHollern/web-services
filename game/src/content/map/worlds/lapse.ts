// The worlds of the Lapse. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const LAPSE = {
  'system-13': {
    name: 'Rukham',
    biome: 'desert',
    income: 6,
    defenseRating: 1,
  },
  'system-21': {
    name: 'Ahangar',
    biome: 'barren',
    income: 6,
    defenseRating: 0,
    modifiers: ['foundry'],
  },
  'system-27': {
    name: 'Hafod',
    biome: 'forest',
    income: 3,
    defenseRating: 0,
  },
  'system-31': {
    name: 'Wayra',
    biome: 'gas-giant',
    income: 13,
    defenseRating: 1,
  },
  'system-38': {
    name: 'Hanki',
    biome: 'ice',
    income: 3,
    defenseRating: 0,
  },
  'system-39': {
    name: 'Dasht',
    biome: 'desert',
    income: 3,
    defenseRating: 0,
  },
} as const satisfies WorldFile;
