// Where every world of the main map lies, its region, and who starts there.
// Moving a world is a change to its line here and nowhere else.

import type { WorldId } from './ids';
import type { Place } from './types';

/**
 * The middle of the map, where the camera looks at the start. Its limits
 * (`@galaxy/cameraController`) and the galaxy disc are built around it too.
 */
export const MIDDLE = { x: 250, y: 200 } as const;

// Places are written from the middle: `x` runs west to east, `y` north to south.
//
// Moving a world changes matches. A crossing takes one tick for every 62 units
// of the squared length, so twice as far is four times as long, and each world
// gets lanes to its three nearest neighbors. Between the two capitals, that is in
// the Landings, the Interval and the Allotment, a few units decide who gets
// where first; the other regions are much more patient.
//
// `label` puts a world's name beside it instead of below, where names would
// otherwise cover each other. Only drawing reads it.
export const LAYOUT = {
  'system-00': { x: 41, y: -9, region: 'landings', owner: 'charter', home: 'charter' },
  'system-01': { x: 56, y: 66, region: 'landings', owner: 'charter', label: 'left' },
  'system-02': { x: 83, y: -12, region: 'landings', owner: null, label: 'right' },
  'system-03': { x: 113, y: 117, region: 'landings', owner: null },
  'system-04': { x: 110, y: 41, region: 'landings', owner: null },
  'system-05': { x: 107, y: 10, region: 'landings', owner: null, label: 'right' },
  'system-06': { x: 13, y: -1, region: 'interval', owner: null, label: 'left' },
  'system-07': { x: 64, y: -47, region: 'interval', owner: null, label: 'right' },
  'system-08': { x: -91, y: -73, region: 'tolls', owner: null, label: 'right' },
  'system-09': { x: -10, y: -36, region: 'interval', owner: null, label: 'left' },
  'system-10': { x: -94, y: 87, region: 'tolls', owner: null },
  'system-11': { x: -89, y: 169, region: 'commonage', owner: null, label: 'right' },
  'system-12': { x: 155, y: -68, region: 'interval', owner: null, label: 'right' },
  'system-13': { x: -29, y: 115, region: 'lapse', owner: null },
  'system-14': { x: 8, y: -297, region: 'lee', owner: null, label: 'left' },
  'system-15': { x: 140, y: -149, region: 'allotment', owner: null, label: 'right' },
  'system-16': { x: 135, y: 32, region: 'landings', owner: null, label: 'right' },
  'system-17': { x: 145, y: -273, region: 'allotment', owner: null, label: 'right' },
  'system-18': { x: 27, y: 219, region: 'commonage', owner: null, label: 'right' },
  'system-19': { x: -96, y: 7, region: 'tolls', owner: null, label: 'left' },
  'system-20': { x: -170, y: 31, region: 'tolls', owner: null },
  'system-21': { x: 65, y: 248, region: 'lapse', owner: null, label: 'right' },
  'system-22': { x: -60, y: 250, region: 'commonage', owner: null, label: 'left' },
  'system-23': { x: -83, y: -152, region: 'tolls', owner: null },
  'system-24': { x: -158, y: 90, region: 'tolls', owner: null },
  'system-25': { x: -13, y: 247, region: 'commonage', owner: null, label: 'right' },
  'system-26': { x: -152, y: -29, region: 'tolls', owner: null, label: 'left' },
  'system-27': { x: 137, y: 179, region: 'lapse', owner: null },
  'system-28': { x: -9, y: 188, region: 'commonage', owner: null },
  'system-29': { x: 75, y: -337, region: 'lee', owner: null, label: 'right' },
  'system-30': { x: -34, y: -243, region: 'lee', owner: null, label: 'left' },
  'system-31': { x: 140, y: 226, region: 'lapse', owner: null },
  'system-32': { x: -53, y: 204, region: 'commonage', owner: null, label: 'left' },
  'system-33': { x: -4, y: -145, region: 'allotment', owner: 'marshalate', label: 'left' },
  'system-34': {
    x: 138,
    y: -197,
    region: 'allotment',
    owner: 'marshalate',
    home: 'marshalate',
    label: 'right',
  },
  'system-35': { x: 125, y: -172, region: 'allotment', owner: null, label: 'left' },
  'system-36': { x: -143, y: -106, region: 'tolls', owner: null },
  'system-37': { x: 73, y: -256, region: 'lee', owner: null, label: 'left' },
  'system-38': { x: 21, y: 148, region: 'lapse', owner: null, label: 'right' },
  'system-39': { x: 91, y: 192, region: 'lapse', owner: null, label: 'left' },
} as const satisfies Readonly<Record<WorldId, Place>>;
