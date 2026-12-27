// The Charter's fleets on the map: the destroyer's shape, but shorter and broader, with gaps
// that stay open when the whole ship is 13 pixels long. Only the lit hull: the map paints every
// part in the side's color, so exhaust and windows would turn into solid shapes.
import { stations } from '../kit/index.mjs';
import { begin } from './charter-parts.mjs';
import { oval, skinOf, spline } from './style-d-kit.mjs';

export function marker() {
  const ship = begin();
  // One ridge, so that the light falls differently on the two sides.
  const spear = (from, to, half, high, x = () => 0, y = () => 0, paint = 'white') =>
    skinOf({
      at: stations(from, to, 12),
      crease: 20,
      paint,
      across: (z) => [
        [x(z) + half(z), y(z)],
        [x(z), y(z) + high(z)],
        [x(z) - half(z), y(z)],
        [x(z), y(z) - high(z) * 0.6],
      ],
    });
  ship.add(
    spear(
      -100,
      92,
      spline([
        [-100, 1.5],
        [-50, 11],
        [0, 18],
        [50, 20],
        [92, 18],
      ]),
      spline([
        [-100, 1.5],
        [-50, 10],
        [0, 18],
        [50, 22],
        [92, 18],
      ]),
    ),
  );
  ship.mirror(() =>
    ship.add(
      spear(
        -62,
        100,
        spline([
          [-62, 2],
          [-20, 15],
          [20, 21],
          [60, 19],
          [100, 2],
        ]),
        spline([
          [-62, 1],
          [-20, 10],
          [20, 15],
          [60, 13],
          [100, 1],
        ]),
        spline([
          [-62, 7],
          [-20, 24],
          [20, 42],
          [60, 55],
          [100, 62],
        ]),
        spline([
          [-62, 0],
          [20, -2],
          [100, -8],
        ]),
        'soft',
      ),
    ),
  );
  // A dark stern, so that the front is the bright end.
  ship.add(
    skinOf({
      at: [84, 96],
      crease: 30,
      paint: 'grey',
      across: () => oval({ y: 2, w: 28, h: 24, sides: 10 }),
    }),
  );
  return ship;
}

export default {
  name: 'charter-marker',
  class: 'destroyer',
  build: marker,
  limits: { triangles: 800, kb: 8 },
  export: { bits: { POSITION: 11, NORMAL: 7 }, shade: 1 },
};
