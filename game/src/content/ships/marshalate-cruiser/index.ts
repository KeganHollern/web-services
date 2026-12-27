import type { Ship, ShapePart } from '../types';
import model from './marshalate-cruiser.glb?url';

const bothSides = (part: (x: 1 | -1) => ShapePart): ShapePart[] => [part(-1), part(1)];

export const marshalateCruiser: Ship = {
  name: { full: 'Mattock-class Cruiser', short: 'Mattock' },
  model,
  // An arrow with long barbs on a slim body that widens at the engines.
  outline: {
    hull: 'M17.4 1.5 19.6 6 28.5 18 27.4 23 20 15.5V22L22.6 24.6V30H9.4V24.6L12 22V15.5L4.6 23 3.5 18 12.4 6 14.6 1.5 15.2 7H16.8Z',
    lines: 'M16 11V26',
  },
  // Pyramids for prongs, head, bridge and keel. In tenths of the real size.
  simple: {
    hull: [
      { kind: 'box', size: [2.5, 1.7, 7.6], at: [0, 0, 1.2], panels: 2 },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 0.95,
        length: 5,
        sides: 4,
        at: [x * 0.95, 0, -3.95],
      })),
      { kind: 'cylinder', radius: 0.3, length: 4.8, sides: 8, axis: 'ship', at: [0, 0, -3.6] },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 1.7,
        length: 7.4,
        sides: 4,
        at: [x * 1.75, -0.1, -0.5],
      })),
      { kind: 'box', size: [3.6, 1.7, 2], at: [0, 0, 5] },
      { kind: 'cone', radius: 0.9, length: 7.6, sides: 4, at: [0, 0.7, 0.8] },
      { kind: 'cone', radius: 0.7, length: 3.8, sides: 4, at: [0, 1.3, 0.9] },
      { kind: 'cone', radius: 0.8, length: 6.6, sides: 4, at: [0, -1, -0.4] },
    ],
    engines: [
      { kind: 'cylinder', radius: 0.55, length: 0.4, sides: 8, axis: 'ship', at: [0, 0.1, 6.1] },
      ...bothSides((x) => ({
        kind: 'cylinder',
        radius: 0.44,
        length: 0.4,
        sides: 8,
        axis: 'ship',
        at: [x * 1.24, 0, 6],
      })),
    ],
    scale: 10,
  },
};
