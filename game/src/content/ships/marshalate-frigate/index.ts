import type { Ship, ShapePart } from '../types';
import model from './marshalate-frigate.glb?url';

const bothSides = (part: (x: 1 | -1) => ShapePart): ShapePart[] => [part(-1), part(1)];

export const marshalateFrigate: Ship = {
  name: { full: 'Billhook-class Frigate', short: 'Billhook' },
  model,
  // A long prow, and on each side a hook that points ahead.
  outline: {
    hull: 'M16.8 1.5 19 9 19 20.6 22.9 17 24 10 28 16.5 28 22.5 25 26.6 21.4 27.2 21.4 30.5 10.6 30.5 10.6 27.2 7 26.6 4 22.5 4 16.5 8 10 9.1 17 13 20.6 13 9 15.2 1.5Z',
    lines: 'M16 10V26',
  },
  // Pyramids for prow, hooks and deck. In tenths of the real size.
  simple: {
    hull: [
      { kind: 'cone', radius: 0.75, length: 4.6, sides: 4, at: [0, 0, -1.45] },
      { kind: 'box', size: [1.4, 1, 2.2], at: [0, 0, 1.7] },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 0.75,
        length: 3.6,
        sides: 4,
        at: [x * 1.4, -0.05, 0.6],
      })),
      { kind: 'cone', radius: 0.5, length: 4, sides: 4, at: [0, 0.5, 0.7] },
      { kind: 'box', size: [1.8, 1.3, 1.1], at: [0, 0, 3.1] },
    ],
    engines: [
      { kind: 'cylinder', radius: 0.5, length: 0.3, sides: 8, axis: 'ship', at: [0, 0, 3.7] },
    ],
    scale: 10,
  },
};
