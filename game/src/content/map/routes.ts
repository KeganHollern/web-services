// The lanes that are always there. All others are worked out from the distances
// (`@core/scenarios/armistice`), which may drop its own lanes but never these.
//
// `docs/world.md` section 5 gives the names of the worlds and the great lanes.

import type { WorldId } from './ids';

export const ROUTES: readonly (readonly [WorldId, WorldId])[] = [
  // The two starting worlds of each side. The second pair is too far apart to
  // get a lane from the distances alone.
  ['system-00', 'system-01'],
  ['system-34', 'system-33'],

  // From the first capital outward, and across the open middle to the Tolls.
  ['system-00', 'system-02'],
  ['system-00', 'system-04'],
  ['system-04', 'system-10'],
  ['system-10', 'system-24'],

  // The Stair, from the shipyard down to the south.
  ['system-03', 'system-28'],
  ['system-28', 'system-18'],
  ['system-18', 'system-25'],

  // The rest keep the pattern of lanes that matches are balanced around. The
  // distances alone would drop these, or join one of their worlds to another.

  // The two roads between the capitals, and inside the Allotment.
  ['system-09', 'system-33'],
  ['system-15', 'system-33'],
  ['system-33', 'system-35'],

  // The Landings, and from there to the Lapse.
  ['system-01', 'system-03'],
  ['system-03', 'system-16'],
  ['system-01', 'system-13'],
  ['system-01', 'system-38'],
  ['system-03', 'system-38'],
  ['system-06', 'system-13'],
  ['system-27', 'system-38'],

  // The long way around: the Lee, the Tolls, the Commonage.
  ['system-30', 'system-37'],
  ['system-08', 'system-19'],
  ['system-10', 'system-19'],
  ['system-10', 'system-11'],
  ['system-11', 'system-28'],
  ['system-18', 'system-32'],
];
