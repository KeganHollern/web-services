// The pictures behind the battles, one line per picture. Display only: the sim
// never reads this.
//
// Files live in `public/battle-bg/`. To replace a picture, overwrite its file,
// and change `file` here if the name or the type changed. To add one, add its
// file and a line here. To remove one, delete both and give the worlds that show
// it another one in `worlds.ts`. Numbers may have gaps.
//
// Worlds that aren't listed there pick from their kind by position in this list,
// so adding or removing a picture can change which one they show.
//
// `scripts/make-backdrops.mjs` makes the pictures marked CODE, which is all of them now. A
// picture from anywhere else needs its own `origin`: the credits page reads it.

import type { GalaxyBiome } from '@content/map';
import type { Origin } from '@content/music/origin';

export type BackdropPicture = {
  /** Its kind and a number. */
  readonly id: `${GalaxyBiome}-${number}`;
  /** The kind of world in the picture. */
  readonly kind: GalaxyBiome;
  /** File name in `public/battle-bg/`, with its extension. */
  readonly file: string;
  readonly origin: Origin;
};

const CODE = {
  origin: {
    licence: 'own',
    maker: 'Made in code for this game',
    source: 'scripts/make-backdrops.mjs',
  },
} as const;

export const BACKDROPS = [
  { id: 'barren-1', kind: 'barren', file: 'barren-1.webp', ...CODE },
  { id: 'barren-2', kind: 'barren', file: 'barren-2.webp', ...CODE },
  { id: 'barren-3', kind: 'barren', file: 'barren-3.webp', ...CODE },
  { id: 'barren-4', kind: 'barren', file: 'barren-4.webp', ...CODE },
  { id: 'barren-5', kind: 'barren', file: 'barren-5.webp', ...CODE },
  { id: 'barren-6', kind: 'barren', file: 'barren-6.webp', ...CODE },
  { id: 'barren-7', kind: 'barren', file: 'barren-7.webp', ...CODE },
  { id: 'barren-8', kind: 'barren', file: 'barren-8.webp', ...CODE },
  { id: 'barren-9', kind: 'barren', file: 'barren-9.webp', ...CODE },
  { id: 'barren-10', kind: 'barren', file: 'barren-10.webp', ...CODE },
  { id: 'city-1', kind: 'city', file: 'city-1.webp', ...CODE },
  { id: 'city-2', kind: 'city', file: 'city-2.webp', ...CODE },
  { id: 'city-3', kind: 'city', file: 'city-3.webp', ...CODE },
  { id: 'city-4', kind: 'city', file: 'city-4.webp', ...CODE },
  { id: 'desert-1', kind: 'desert', file: 'desert-1.webp', ...CODE },
  { id: 'desert-2', kind: 'desert', file: 'desert-2.webp', ...CODE },
  { id: 'desert-3', kind: 'desert', file: 'desert-3.webp', ...CODE },
  { id: 'desert-4', kind: 'desert', file: 'desert-4.webp', ...CODE },
  { id: 'desert-5', kind: 'desert', file: 'desert-5.webp', ...CODE },
  { id: 'forest-1', kind: 'forest', file: 'forest-1.webp', ...CODE },
  { id: 'forest-2', kind: 'forest', file: 'forest-2.webp', ...CODE },
  { id: 'forest-3', kind: 'forest', file: 'forest-3.webp', ...CODE },
  { id: 'forest-4', kind: 'forest', file: 'forest-4.webp', ...CODE },
  { id: 'forest-5', kind: 'forest', file: 'forest-5.webp', ...CODE },
  { id: 'forest-6', kind: 'forest', file: 'forest-6.webp', ...CODE },
  { id: 'forest-7', kind: 'forest', file: 'forest-7.webp', ...CODE },
  { id: 'forest-8', kind: 'forest', file: 'forest-8.webp', ...CODE },
  { id: 'forest-9', kind: 'forest', file: 'forest-9.webp', ...CODE },
  { id: 'forest-10', kind: 'forest', file: 'forest-10.webp', ...CODE },
  { id: 'gas-giant-1', kind: 'gas-giant', file: 'gas-giant-1.webp', ...CODE },
  { id: 'gas-giant-2', kind: 'gas-giant', file: 'gas-giant-2.webp', ...CODE },
  { id: 'ice-1', kind: 'ice', file: 'ice-1.webp', ...CODE },
  { id: 'lava-1', kind: 'lava', file: 'lava-1.webp', ...CODE },
  { id: 'lava-2', kind: 'lava', file: 'lava-2.webp', ...CODE },
  { id: 'lava-3', kind: 'lava', file: 'lava-3.webp', ...CODE },
  { id: 'ocean-1', kind: 'ocean', file: 'ocean-1.webp', ...CODE },
  { id: 'ocean-2', kind: 'ocean', file: 'ocean-2.webp', ...CODE },
  { id: 'ocean-3', kind: 'ocean', file: 'ocean-3.webp', ...CODE },
  { id: 'ocean-4', kind: 'ocean', file: 'ocean-4.webp', ...CODE },
  { id: 'ocean-5', kind: 'ocean', file: 'ocean-5.webp', ...CODE },
  { id: 'swamp-1', kind: 'swamp', file: 'swamp-1.webp', ...CODE },
  { id: 'swamp-2', kind: 'swamp', file: 'swamp-2.webp', ...CODE },
  { id: 'swamp-3', kind: 'swamp', file: 'swamp-3.webp', ...CODE },
] as const satisfies readonly BackdropPicture[];

export type BackdropId = (typeof BACKDROPS)[number]['id'];
