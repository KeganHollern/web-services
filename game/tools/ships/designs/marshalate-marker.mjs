// The Marshalate's fleet marker for the map: the destroyer's shape, cut down to what still reads
// at 13 pixels. The map paints it in the side's color and draws every part solid, so the paint
// here is only light and dark, and there are no lights, flames or gaps thinner than a pixel.
import { createShip, line } from '../kit/index.mjs';
import { bake } from './style-d-detail.mjs';
import { facets, prism } from './style-d-forms-marshalate.mjs';
import { usePalette } from './style-d-kit.mjs';
import { EXPORT, trim } from './marshalate-kit.mjs';

const TONES = {
  top: '#ffffff',
  edge: '#ffffff',
  slope: '#8f8f8f',
  side: '#5a5a5a',
  gap: '#1c1c1c',
};

function marker() {
  usePalette(TONES);
  const ship = createShip({ paint: TONES });
  // Every wing: an inner and an outer line, highest at the inside.
  const wing = (at, i, o, h, y = 0) => {
    const [I, O, H] = [line(i), line(o), line(h)];
    const p = prism(
      at,
      (z) => {
        const [a, b, k] = [I(z), O(z), H(z)];
        const m = b - a;
        return [
          [a, y - k * 0.7],
          [b, y - k * 0.2],
          [b, y + k * 0.2],
          [a + m * 0.62, y + k * 0.75],
          [a, y + k],
        ];
      },
      (k) => ({ 2: 'slope', 3: 'top' })[k] ?? 'side',
    );
    ship.add(p);
    trim(ship, p, [2.04 / 5, 2.4 / 5], [at[0] + 0.5, at.at(-1) - 0.5], { lift: 0.8 });
  };
  ship.mirror(() => {
    wing(
      [-104, -60, -16],
      [
        [-104, 6],
        [-16, 5],
      ],
      [
        [-104, 11],
        [-60, 19],
        [-16, 27],
      ],
      [
        [-104, 4],
        [-60, 11],
        [-16, 14],
      ],
    );
    wing(
      [-42, 4, 26, 52],
      [
        [-42, 8],
        [16, 11],
        [52, 46],
      ],
      [
        [-42, 20],
        [4, 50],
        [26, 53],
        [52, 50],
      ],
      [
        [-42, 6],
        [4, 14],
        [26, 13],
        [52, 2],
      ],
    );
    wing(
      [52, 74, 90, 106],
      [
        [52, 12],
        [86, 20],
        [106, 46],
      ],
      [
        [52, 20],
        [74, 48],
        [90, 51],
        [106, 49],
      ],
      [
        [52, 5],
        [74, 12],
        [90, 10],
        [106, 2],
      ],
    );
  });
  const body = facets({
    at: [-34, -6, 40, 100],
    w: line([
      [-34, 10],
      [-6, 20],
      [40, 20],
      [70, 29],
      [100, 27],
    ]),
    up: line([
      [-34, 6],
      [-6, 10],
      [100, 13],
    ]),
    down: 6,
    belt: 0.5,
    shoulder: [0.9, 0.9],
    bilge: [0.9, 0.9],
    paint: (k) => (k === 3 ? 'gap' : 'side'),
  });
  ship.add(body);
  // The gun between the prongs. It fills the slot, so the bow is a gun and not a fork.
  ship.add(
    facets({
      at: [-90, -78, -30],
      w: line([
        [-90, 5],
        [-78, 6.5],
        [-30, 7.5],
      ]),
      up: line([
        [-90, 6],
        [-78, 8],
        [-30, 12],
      ]),
      down: 5,
      belt: 0.5,
      shoulder: [0.7, 0.7],
      bilge: [0.7, 0.7],
      paint: (k) => (k > 4 ? 'slope' : 'side'),
    }),
  );
  const deck = facets({
    at: [-38, 4, 60, 98],
    w: line([
      [-38, 1],
      [4, 13],
      [60, 15],
      [98, 12],
    ]),
    up: line([
      [-38, 14],
      [4, 22],
      [60, 32],
      [98, 26],
    ]),
    down: 0,
    belt: 0.3,
    shoulder: [0.86, 0.8],
    top: 0.6,
    paint: (k) => (k > 4 ? 'top' : k === 4 ? 'slope' : 'side'),
  });
  ship.add(deck);
  return bake(ship);
}

export default {
  name: 'marshalate-marker',
  class: 'destroyer',
  build: marker,
  limits: { triangles: 1500, kb: 12, length: [150, 212] },
  export: EXPORT,
};
