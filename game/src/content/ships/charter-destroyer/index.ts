import type { Destroyer, ShapePart } from '../types';
import markerModel from './charter-marker.glb?url';
import model from './charter-destroyer.glb?url';

/** One arm as spearheads side by side, each further out and further back. */
const arm = (side: 1 | -1): ShapePart[] => [
  { kind: 'cone', radius: 0.17, length: 2.6, sides: 8, at: [side * 0.34, 0, -0.1] },
  { kind: 'cone', radius: 0.18, length: 2.6, sides: 8, at: [side * 0.62, -0.02, 0.5] },
  { kind: 'cone', radius: 0.16, length: 2.4, sides: 8, at: [side * 0.86, -0.05, 1] },
  { kind: 'cone', radius: 0.13, length: 2.2, sides: 8, at: [side * 1.05, -0.08, 1.45] },
  { kind: 'cylinder', radius: 0.19, length: 0.7, sides: 10, axis: 'ship', at: [side * 0.74, 0, 2] },
];

export const charterDestroyer: Destroyer = {
  name: { full: 'Verdict-class Destroyer', short: 'Verdict' },
  model,
  // A needle that opens into two curved arms, with the hull between them.
  outline: {
    hull: 'M16 1 17.4 9.5C19.4 14 28.6 17 29.6 30.5L23 28.5 19.4 16.5V30.5H12.6V16.5L9 28.5 2.4 30.5C3.4 17 12.6 14 14.6 9.5Z',
    lines: 'M16 12V25',
  },
  // Forty units to one, so it is as long as the model.
  simple: {
    hull: [
      { kind: 'cone', radius: 0.34, length: 3.3, sides: 12, at: [0, 0, -0.95] },
      { kind: 'cylinder', radius: 0.34, length: 1.6, sides: 12, axis: 'ship', at: [0, 0, 1.5] },
      { kind: 'cone', radius: 0.22, length: 2.6, sides: 10, at: [0, -0.26, -0.3] },
      {
        kind: 'cylinder',
        radius: 0.22,
        length: 0.9,
        sides: 10,
        axis: 'ship',
        at: [0, -0.26, 1.45],
      },
      { kind: 'box', size: [0.38, 0.16, 2.3], at: [0, 0.32, 0.65] },
      { kind: 'box', size: [0.26, 0.12, 1.5], at: [0, 0.45, 0.95] },
      { kind: 'box', size: [0.18, 0.1, 0.8], at: [0, 0.55, 1.2] },
      ...arm(-1),
      ...arm(1),
    ],
    engines: [
      { kind: 'cylinder', radius: 0.25, length: 0.1, sides: 12, axis: 'ship', at: [0, 0, 2.34] },
      {
        kind: 'cylinder',
        radius: 0.14,
        length: 0.1,
        sides: 10,
        axis: 'ship',
        at: [-0.74, 0, 2.39],
      },
      { kind: 'cylinder', radius: 0.14, length: 0.1, sides: 10, axis: 'ship', at: [0.74, 0, 2.39] },
    ],
    scale: 40,
  },
  // A model of its own. The full ship is 13 pixels long on the map, where its gaps close up, and
  // the map would paint its see-through exhaust as solid cones.
  marker: {
    model: markerModel,
    simple: [
      { kind: 'cone', radius: 0.07, length: 0.5, sides: 4 },
      { kind: 'cone', radius: 0.06, length: 0.36, sides: 4, at: [-0.13, 0, 0.09] },
      { kind: 'cone', radius: 0.06, length: 0.36, sides: 4, at: [0.13, 0, 0.09] },
    ],
  },
};
