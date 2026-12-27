// The worlds of the Landings. ../types.ts explains the fields; places are in ../layout.ts.

import type { WorldFile } from '../types';

export const LANDINGS = {
  'system-00': {
    name: 'Perpetua',
    biome: 'city',
    income: 16,
    defenseRating: 4,
    modifiers: ['trade-hub'],
  },
  'system-01': {
    name: 'Garner',
    biome: 'barren',
    income: 7,
    defenseRating: 3,
  },
  'system-02': {
    name: 'Vanterpool',
    biome: 'ocean',
    income: 16,
    defenseRating: 3,
    modifiers: ['shipyard', 'repair-yard'],
  },
  'system-03': {
    name: 'Loveday',
    biome: 'barren',
    income: 12,
    defenseRating: 3,
    modifiers: ['shipyard'],
  },
  'system-04': {
    name: 'Belmira',
    biome: 'ocean',
    income: 13,
    defenseRating: 3,
    modifiers: ['shipyard', 'trade-hub', 'repair-yard'],
  },
  'system-05': {
    name: 'Candlemas',
    biome: 'forest',
    income: 14,
    defenseRating: 3,
  },
  'system-16': {
    name: 'Sarraf',
    biome: 'city',
    income: 10,
    defenseRating: 2,
    modifiers: ['trade-hub'],
  },
} as const satisfies WorldFile;
