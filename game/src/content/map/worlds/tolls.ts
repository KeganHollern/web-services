// The worlds of the Tolls. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const TOLLS = {
  'system-08': {
    name: 'Jantar',
    biome: 'forest',
    income: 8,
    defenseRating: 1,
    modifiers: ['sensor-array'],
  },
  'system-10': {
    name: 'Mahala',
    biome: 'city',
    income: 11,
    defenseRating: 1,
  },
  'system-19': {
    name: 'Kisima',
    biome: 'desert',
    income: 4,
    defenseRating: 0,
  },
  'system-20': {
    name: 'Zelezna',
    biome: 'desert',
    income: 10,
    defenseRating: 0,
    modifiers: ['foundry'],
  },
  'system-23': {
    name: 'Pasang',
    biome: 'swamp',
    income: 8,
    defenseRating: 0,
  },
  'system-24': {
    name: 'Azalai',
    biome: 'desert',
    income: 6,
    defenseRating: 0,
  },
  'system-26': {
    name: 'Remedios',
    biome: 'ocean',
    income: 11,
    defenseRating: 1,
  },
  'system-36': {
    name: 'Inishmara',
    biome: 'ocean',
    income: 8,
    defenseRating: 2,
    modifiers: ['fortress'],
  },
} as const satisfies WorldFile;
