// The main map, joined from its parts.
//
//   worlds/<region>.ts   name, kind and numbers of each world
//   layout.ts            place, region and starting owner of each world
//   regions.ts           the regions and the captions on the map
//   routes.ts            the fixed lanes
//   ids.ts               which worlds there are, and their order
//
// The files in worlds/ only divide the work. Which one a world is in, and the
// order of the files and of the worlds inside them, make no difference.

import type { WorldId } from './ids';
import { joinMap } from './join';
import { LAYOUT } from './layout';
import { ALLOTMENT } from './worlds/allotment';
import { COMMONAGE } from './worlds/commonage';
import { INTERVAL } from './worlds/interval';
import { LANDINGS } from './worlds/landings';
import { LAPSE } from './worlds/lapse';
import { LEE } from './worlds/lee';
import { TOLLS } from './worlds/tolls';

const WORLD_FILES = [LANDINGS, INTERVAL, ALLOTMENT, LEE, TOLLS, COMMONAGE, LAPSE] as const;

type Listed<Files extends readonly object[]> = { [I in keyof Files]: keyof Files[I] }[number];
type Repeated<Files extends readonly object[], Seen = never> = Files extends readonly [
  infer File,
  ...infer Rest extends readonly object[],
]
  ? (keyof File & Seen) | Repeated<Rest, Seen | keyof File>
  : never;
type None<T extends never> = T;

/** An error here names the worlds that are in no file (first line) or in two (second). */
export type EveryWorldOnce = [
  None<Exclude<WorldId, Listed<typeof WORLD_FILES>>>,
  None<Repeated<typeof WORLD_FILES>>,
];

export const GALAXY_MAP = joinMap(WORLD_FILES, LAYOUT);

export { ROUTES } from './routes';
export type { GalaxyBiome, GalaxyMapSystem } from './types';
