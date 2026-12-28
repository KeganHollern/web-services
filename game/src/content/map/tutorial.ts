// The small map of the tutorial: four worlds in a row, west to east, each with a
// lane to the next.
//
// They lie 100 units apart around the point the camera looks at, (250, 200), so
// all four fit on screen and each hop takes about 5 seconds.
//
// The worlds are four of the main map's, with the same names and kinds but
// numbers and places of their own. They use the ids `system-00` to `system-03`,
// which mean other worlds there. So an id alone doesn't say which world is meant.

import type { GalaxyMapSystem } from './types';

export const TUTORIAL_MAP: readonly GalaxyMapSystem[] = [
  // The player's home.
  {
    index: 0,
    systemId: 'system-00',
    planetId: 'planet-00',
    name: 'Perpetua',
    owner: 'charter',
    biome: 'city',
    income: 10,
    defenseRating: 0,
    position: { x: 100, y: 200 },
  },
  // The first world to take: no guns, nobody there.
  {
    index: 1,
    systemId: 'system-01',
    planetId: 'planet-01',
    name: 'Comfrey',
    owner: null,
    biome: 'barren',
    income: 8,
    defenseRating: 0,
    position: { x: 200, y: 200 },
  },
  // The lesson about defenses. Three frigates have capture power 3, and √3 ≈ 1.73
  // is below 2; with a cruiser it is 7, and √7 ≈ 2.65 is enough. It also keeps the
  // enemy's lone frigate here (√1 = 1) from ever taking the world.
  {
    index: 2,
    systemId: 'system-02',
    planetId: 'planet-02',
    name: 'Stannary',
    owner: null,
    biome: 'barren',
    income: 6,
    defenseRating: 2,
    position: { x: 300, y: 200 },
  },
  // The enemy's only world. Taking it wins the game.
  {
    index: 3,
    systemId: 'system-03',
    planetId: 'planet-03',
    name: 'Mavuno',
    owner: 'marshalate',
    biome: 'forest',
    income: 5,
    defenseRating: 0,
    position: { x: 400, y: 200 },
  },
];
