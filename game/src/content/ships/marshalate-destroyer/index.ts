import type { Destroyer, ShapePart } from '../types';
import model from './marshalate-destroyer.glb?url';
import marker from './marshalate-marker.glb?url';

const bothSides = (part: (x: 1 | -1) => ShapePart): ShapePart[] => [part(-1), part(1)];

export const marshalateDestroyer: Destroyer = {
  name: { full: 'Millstone-class Destroyer', short: 'Millstone' },
  model,
  // Split prow, two pairs of shoulders with barbs, the long deck.
  outline: {
    hull: 'M17.8 1.5 19.6 10 27.4 14.6 27.6 18.6 25.8 22.4 20.6 18.2 20.6 21.6 27.2 27.2 26.4 30.5 5.6 30.5 4.8 27.2 11.4 21.6 11.4 18.2 6.2 22.4 4.4 18.6 4.6 14.6 12.4 10 14.2 1.5 15 8.5 17 8.5Z',
    lines: 'M16 13V26.5M13.4 26.5H18.6',
  },
  // Pyramids for prongs, shoulders and tiers. In tenths of the real size.
  simple: {
    hull: [
      { kind: 'box', size: [4.6, 2.2, 10.4], at: [0, -0.1, 3.6], panels: 2 },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 1.3,
        length: 9.5,
        sides: 4,
        at: [x * 1.3, 0, -5.7],
      })),
      { kind: 'cylinder', radius: 0.4, length: 8.4, sides: 8, axis: 'ship', at: [0, 0, -5.4] },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 2.1,
        length: 9.2,
        sides: 4,
        at: [x * 2.4, -0.2, 0.4],
      })),
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 1.7,
        length: 5.4,
        sides: 4,
        at: [x * 2.7, -0.2, 7.7],
      })),
      { kind: 'cone', radius: 1.7, length: 11, sides: 4, at: [0, 1, 2.6] },
      { kind: 'cone', radius: 1, length: 4.6, sides: 4, at: [0, 2.2, 5] },
      { kind: 'box', size: [2.5, 2.5, 2.2], at: [0, 0.1, 9.2] },
      ...bothSides((x) => ({ kind: 'box', size: [1.8, 2.1, 2], at: [x * 2.1, 0, 9] })),
      ...bothSides((x) => ({
        kind: 'cylinder',
        radius: 0.17,
        length: 0.5,
        sides: 8,
        axis: 'up',
        at: [x * 2.4, 1.5, 2.4],
      })),
    ],
    engines: [
      { kind: 'cylinder', radius: 0.8, length: 0.3, sides: 8, axis: 'ship', at: [0, 0.2, 10.3] },
      ...bothSides((x) => ({
        kind: 'cylinder',
        radius: 0.62,
        length: 0.3,
        sides: 8,
        axis: 'ship',
        at: [x * 2.1, 0.1, 10],
      })),
    ],
    scale: 10,
  },
  marker: {
    // Its own model: the map draws every part solid, so the ship's flames would become a tail.
    model: marker,
    simple: [
      { kind: 'cone', radius: 0.07, length: 0.5, sides: 4 },
      ...bothSides((x) => ({
        kind: 'cone',
        radius: 0.075,
        length: 0.24,
        sides: 4,
        at: [x * 0.06, 0, 0.03],
      })),
    ],
  },
};
