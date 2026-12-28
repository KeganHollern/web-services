// The marks, each in two versions: `large` fills a square of 100, `small` is redrawn for a square of
// 16 so that its edges fall on whole pixels in a browser tab.

import { SIMPLE_MARKER_COLOR } from '../../src/content/sideColors.ts';

const hex = (color) => `#${color.toString(16).padStart(6, '0')}`;
export const BLUE = hex(SIMPLE_MARKER_COLOR.charter);
export const AMBER = hex(SIMPLE_MARKER_COLOR.marshalate);
export const WHITE = '#f1f5fa';
export const PALE = '#dbe6f2';

export const shape = (d, fill) => `<path fill="${fill}" d="${d}"/>`;

const n = (value) => String(Math.round(value * 100) / 100);

/**
 * A ring in two halves with a blade between them. The left half is round and the right half has
 * facets, like the ships of the two sides; the blade is the armistice.
 */
function dividedRing({ size, outer, inner, half, blade, tip, top }) {
  const c = size / 2;
  const across = (r) => Math.sqrt(r * r - half * half);
  const round =
    `M${n(c - half)} ${n(c - across(outer))}A${outer} ${outer} 0 0 0 ${n(c - half)} ${n(c + across(outer))}` +
    `V${n(c + across(inner))}A${inner} ${inner} 0 0 1 ${n(c - half)} ${n(c - across(inner))}Z`;

  const corners = (r) => {
    const slope = half * Math.tan(Math.PI / 8);
    const d = r * Math.SQRT1_2;
    return [
      [half, slope - r],
      [d, -d],
      [r, 0],
      [d, d],
      [half, r - slope],
    ].map(([x, y]) => `${n(c + x)} ${n(c + y)}`);
  };
  // Facets cut inside the circle, so they need a little more room to look as large.
  const facets = `M${[...corners(outer * 1.03), ...corners(inner * 1.05).reverse()].join('L')}Z`;

  const needle =
    `M${n(c)} ${n(top)}L${n(c + blade)} ${n(top + tip)}V${n(size - top - tip)}L${n(c)} ${n(size - top)}` +
    `L${n(c - blade)} ${n(size - top - tip)}V${n(top + tip)}Z`;
  return shape(round, BLUE) + shape(facets, AMBER) + shape(needle, WHITE);
}

export const ring = {
  large: dividedRing({ size: 100, outer: 39, inner: 21, half: 6.6, blade: 3, tip: 17, top: 0 }),
  small: dividedRing({ size: 16, outer: 6.5, inner: 3, half: 2, blade: 1, tip: 2.6, top: 1 }),
};

/** Two bows nose to nose, which also make an hourglass. */
export const hourglass = {
  large:
    shape('M14 2H86C85 28 60 32 53.5 47.5H46.5C40 32 15 28 14 2Z', PALE) +
    shape('M14 98H86V80L74 66L53.5 52.5H46.5L26 66L14 80Z', AMBER),
  small:
    shape('M3 1H13C13 4.6 9.6 5 9 7.5H7C6.4 5 3 4.6 3 1Z', PALE) +
    shape('M3 15H13V12.4L11.4 10.4L9 8.5H7L4.6 10.4L3 12.4Z', AMBER),
};

/** A world cut in two, with the halves pushed along the cut. */
export const world = {
  large:
    '<g transform="rotate(35 50 50)">' +
    shape('M46.5 0A43 43 0 0 0 46.5 86Z', PALE) +
    shape('M53.5 14A43 43 0 0 1 53.5 100Z', AMBER) +
    '</g>',
  small:
    '<g transform="rotate(35 8 8)">' +
    shape('M7.4 1A6 6 0 0 0 7.4 13Z', PALE) +
    shape('M8.6 3A6 6 0 0 1 8.6 15Z', AMBER) +
    '</g>',
};
