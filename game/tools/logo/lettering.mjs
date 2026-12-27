// Sets a line of capitals and turns it into an SVG path. The spacing comes from the shapes of the
// letters: every gap gets about the same amount of air, so any name looks evenly set.

const ROWS = 48;

const at = (k, t) => [
  (1 - t) ** 2 * k[0] + 2 * t * (1 - t) * k[2] + t * t * k[4],
  (1 - t) ** 2 * k[1] + 2 * t * (1 - t) * k[3] + t * t * k[5],
];

/** Left and right edge of a letter at each height. */
function profile(contours) {
  const left = new Array(ROWS).fill(Infinity);
  const right = new Array(ROWS).fill(-Infinity);
  for (const k of contours.flat()) {
    const steps = Math.max(2, Math.ceil(Math.abs(k[5] - k[1]) * ROWS * 2) + 6);
    for (let i = 0; i <= steps; i++) {
      const [x, y] = at(k, i / steps);
      const row = Math.min(ROWS - 1, Math.max(0, Math.floor(y * ROWS)));
      left[row] = Math.min(left[row], x);
      right[row] = Math.max(right[row], x);
    }
  }
  return { left, right, from: Math.min(...left), to: Math.max(...right) };
}

/** How far to move the second letter so that the air between the two is `air` wide on average. */
function distance(a, b, air) {
  // Deep openings (under a T, beside an L) count only so far, as the eye does.
  const deep = air + 0.34;
  let low = -1;
  let high = 3;
  for (let i = 0; i < 40; i++) {
    const shift = (low + high) / 2;
    let sum = 0;
    let closest = Infinity;
    for (let row = 0; row < ROWS; row++) {
      const gap = b.left[row] + shift - a.right[row];
      sum += Math.min(deep, Number.isFinite(gap) ? gap : deep);
      closest = Math.min(closest, gap);
    }
    if (sum / ROWS > air && closest > air * 0.45) high = shift;
    else low = shift;
  }
  return high;
}

export function setLine(font, text, { air, word = 0.42 + air }) {
  const out = [];
  let x = 0;
  let before = null;
  let space = 0;
  for (const letter of text.toUpperCase()) {
    if (letter === ' ') {
      space = word;
      continue;
    }
    const { contours } = font.glyph(letter);
    const edges = profile(contours);
    if (before === null) x = -edges.from;
    else if (space > 0) x += before.to + space - edges.from;
    else x += distance(before, edges, air);
    out.push({ letter, x, contours: contours.map((c) => c.map((k) => shift(k, x, 0))) });
    before = edges;
    space = 0;
  }
  return { letters: out, width: x + (before?.to ?? 0) };
}

/**
 * Lines of capitals under each other, all the same height and all as wide as the widest one. A line
 * that is much shorter than the others stays short and stands in the middle.
 */
export function setBlock(font, lines, { width, gap, air }) {
  const set = lines.map((text) => setLine(font, text, { air }));
  const scale = width / Math.max(...set.map((line) => line.width));
  return set.map((line, i) => {
    let fitted = line;
    let low = air;
    let high = 0.75;
    for (let step = 0; step < 24 && line.width * scale < width - 0.01; step++) {
      const middle = (low + high) / 2;
      fitted = setLine(font, lines[i], { air: middle });
      if (fitted.width * scale > width) high = middle;
      else low = middle;
    }
    return place(fitted, { scale, x: (width - fitted.width * scale) / 2, y: i * (scale + gap) });
  });
}

/** A line as a path, with its top left corner at x, y and capitals `scale` high. */
export function place({ letters, width }, { scale, x, y }) {
  const contours = letters.flatMap((letter) => letter.contours);
  const d = toPath(contours, (px, py) => [x + px * scale, y + scale - py * scale]);
  return { d, x, y, width: width * scale, height: scale };
}

const shift = (k, dx, dy) => k.map((v, i) => v + (i % 2 ? dy : dx));

const fixed = (n) => String(Math.round(n * 100) / 100).replace(/^(-?)0\./, '$1.');

/** SVG path data. `move` takes a point from letter units to the picture. */
function toPath(contours, move) {
  return contours
    .filter((c) => c.length > 0)
    .map((contour) => {
      const p = (x, y) => move(x, y).map(fixed).join(' ');
      let d = `M${p(contour[0][0], contour[0][1])}`;
      for (const [x0, y0, cx, cy, x1, y1] of contour) {
        const straight = Math.abs((x1 - x0) * (cy - y0) - (y1 - y0) * (cx - x0)) < 1e-5;
        d += straight ? `L${p(x1, y1)}` : `Q${p(cx, cy)} ${p(x1, y1)}`;
      }
      return `${d}Z`;
    })
    .join('');
}
