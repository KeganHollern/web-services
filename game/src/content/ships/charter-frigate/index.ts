import type { ShapePart, Ship } from '../types';
import model from './charter-frigate.glb?url';

export const charterFrigate: Ship = {
  name: { full: 'Witness-class Frigate', short: 'Witness' },
  model,
  // A needle that splits into two tails, with the engine in the notch.
  outline: {
    hull: 'M16 1.5 17.6 12C19 17.4 23.4 23 27.4 30.5L20 24V27H12V24L4.6 30.5C8.6 23 13 17.4 14.4 12Z',
    lines: 'M16 12V22',
  },
  // The same in cones, one behind the other. Forty units to one, so it is as long as the model.
  simple: {
    hull: [
      { kind: 'cone', radius: 0.12, length: 1.3, sides: 8, at: [0, 0, -0.3] },
      { kind: 'cylinder', radius: 0.12, length: 0.28, sides: 8, axis: 'ship', at: [0, 0, 0.47] },
      { kind: 'box', size: [0.12, 0.07, 0.5], at: [0, 0.12, 0.1] },
      ...[-1, 1].flatMap((side): ShapePart[] => [
        { kind: 'cone', radius: 0.08, length: 0.9, sides: 6, at: [side * 0.14, -0.01, 0.1] },
        { kind: 'cone', radius: 0.07, length: 0.8, sides: 6, at: [side * 0.25, -0.02, 0.32] },
        { kind: 'cone', radius: 0.06, length: 0.7, sides: 6, at: [side * 0.36, -0.03, 0.6] },
      ]),
    ],
    engines: [
      { kind: 'cylinder', radius: 0.08, length: 0.06, sides: 8, axis: 'ship', at: [0, 0, 0.64] },
    ],
    scale: 40,
  },
};
