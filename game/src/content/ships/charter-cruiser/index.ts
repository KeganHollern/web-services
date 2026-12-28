import type { ShapePart, Ship } from '../types';
import model from './charter-cruiser.glb?url';

export const charterCruiser: Ship = {
  name: { full: 'Assize-class Cruiser', short: 'Assize' },
  model,
  // A broad leaf with two long windows in it. The windows run the other way round, so they stay open.
  outline: {
    hull: 'M16 1 17.3 9.4C19.2 12.6 25.6 16 25.6 21 25.6 25 21.4 27.8 19 31H13C10.6 27.8 6.4 25 6.4 21 6.4 16 12.8 12.6 14.7 9.4ZM19 15.6V27.6C20.6 25.6 22.4 23.8 22.4 21 22.4 18.8 20.8 17 19 15.6ZM13 15.6C11.2 17 9.6 18.8 9.6 21 9.6 23.8 11.4 25.6 13 27.6Z',
    lines: 'M14.6 10.5H17.4',
  },
  // The arms are short beams, each a step further out and then in again. Forty units to one.
  simple: {
    hull: [
      { kind: 'cone', radius: 0.21, length: 2, sides: 10, at: [0, 0, -0.63] },
      { kind: 'cylinder', radius: 0.21, length: 1.2, sides: 10, axis: 'ship', at: [0, 0, 0.97] },
      { kind: 'box', size: [0.24, 0.12, 1.4], at: [0, 0.2, 0.45] },
      { kind: 'box', size: [0.14, 0.1, 0.7], at: [0, 0.3, 0.7] },
      ...[-1, 1].flatMap((side): ShapePart[] => [
        { kind: 'cone', radius: 0.1, length: 0.8, sides: 8, at: [side * 0.24, -0.02, -0.55] },
        { kind: 'cone', radius: 0.13, length: 0.8, sides: 8, at: [side * 0.42, -0.02, -0.25] },
        { kind: 'cone', radius: 0.14, length: 0.7, sides: 8, at: [side * 0.6, -0.03, 0.1] },
        { kind: 'box', size: [0.26, 0.16, 0.6], at: [side * 0.67, -0.04, 0.6] },
        { kind: 'box', size: [0.2, 0.13, 0.4], at: [side * 0.54, -0.05, 1] },
        { kind: 'box', size: [0.14, 0.09, 0.4], at: [side * 0.4, -0.06, 1.3] },
      ]),
    ],
    engines: [
      { kind: 'cylinder', radius: 0.15, length: 0.08, sides: 10, axis: 'ship', at: [0, 0, 1.59] },
    ],
    scale: 40,
  },
};
