// Solid building blocks. They stand on the XZ plane (y = 0 is the mounting face,
// open underneath) with their nose to -Z, ready for hull.frame().

import { Matrix4, ShapeUtils, Vector2 } from 'three';

import { circle, cutRect, skin, soup } from './mesh.mjs';

/** Rectangle footprint with cut corners, optionally narrower at the front. */
export function footprint(w, d, { cut = 0.6, front = 1 } = {}) {
  const f = (w / 2) * front,
    b = w / 2,
    z = d / 2;
  const c = Math.min(cut, f * 0.9, z * 0.9);
  if (c <= 0)
    return [
      [f, -z],
      [-f, -z],
      [-b, z],
      [b, z],
    ];
  return [
    [f, -z + c],
    [f - c, -z],
    [-f + c, -z],
    [-f, -z + c],
    [-b, z - c],
    [-b + c, z],
    [b - c, z],
    [b, z - c],
  ];
}

/**
 * Block with a bevelled top edge, from a footprint [[x, z], ...].
 * taper: how far the walls lean in over the full height. slope: raises (+) or
 * lowers (-) the top towards the nose, per unit of length. base: y of the bottom.
 */
export function block(outline, height, { bevel = 0.4, taper = 0, slope = 0, base = 0 } = {}) {
  const pts = outline.map(([x, z]) => [x, z]);
  const area = pts.reduce((a, p, i) => {
    const q = pts[(i + 1) % pts.length];
    return a + p[0] * q[1] - q[0] * p[1];
  }, 0);
  if (area > 0) pts.reverse(); // want counter-clockwise seen from above
  const b = Math.min(bevel, height * 0.9);
  const wallTop = inset(pts, (taper * (height - b)) / height);
  const lid = inset(pts, taper + b);
  const s = soup();
  const n = pts.length;
  const up = (p, y) => [p[0], y - p[1] * slope, p[1]];
  for (let i = 0; i < n; i++) {
    const k = (i + 1) % n;
    s.quad(
      [pts[i][0], base, pts[i][1]],
      [pts[k][0], base, pts[k][1]],
      up(wallTop[k], base + height - b),
      up(wallTop[i], base + height - b),
    );
    s.quad(
      up(wallTop[i], base + height - b),
      up(wallTop[k], base + height - b),
      up(lid[k], base + height),
      up(lid[i], base + height),
    );
  }
  const flat = lid.map((p) => new Vector2(p[0], -p[1]));
  for (const [a, c, d] of ShapeUtils.triangulateShape(flat, []))
    s.tri(up(lid[a], base + height), up(lid[c], base + height), up(lid[d], base + height));
  const g = s.geometry();
  g.userData.crease = 30; // walls and bevels stay crisp
  return g;
}

// Moves every edge of an outline inwards by d.
function inset(pts, d) {
  if (!d) return pts;
  const n = pts.length;
  return pts.map((p, i) => {
    const a = pts[(i + n - 1) % n],
      c = pts[(i + 1) % n];
    const u = norm(p[0] - a[0], p[1] - a[1]),
      v = norm(c[0] - p[0], c[1] - p[1]);
    // Inward normals of the two edges (outline is counter-clockwise from above).
    const n1 = [u[1], -u[0]],
      n2 = [v[1], -v[0]];
    const k = 1 + n1[0] * n2[0] + n1[1] * n2[1];
    return [p[0] + ((n1[0] + n2[0]) * d) / k, p[1] + ((n1[1] + n2[1]) * d) / k];
  });
}
const norm = (x, y) => {
  const l = Math.hypot(x, y) || 1;
  return [x / l, y / l];
};

/** Plain box with bevelled top, standing on y = 0. */
export const box = (w, h, d, opts = {}) =>
  block(footprint(w, d, { cut: opts.cut ?? Math.min(w, d) * 0.18, front: opts.front }), h, {
    bevel: Math.min(w, h, d) * 0.18,
    ...opts,
  });

/** Turned shape: profile is [[radius, y], ...] from the bottom up. */
export function lathe(profile, { sides = 12, turn = 0.5 } = {}) {
  const g = skin(
    profile.map(([r, y]) => circle(Math.max(r, 1e-4), y, sides, undefined, turn)),
    { capEnd: profile.at(-1)[0] > 0.01 },
  );
  return g.applyMatrix4(new Matrix4().makeRotationX(-Math.PI / 2)); // +Z becomes +Y
}

/** Tapered tube between two points. */
export function tube(a, b, r0, r1 = r0, sides = 6) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const len = Math.hypot(...d);
  const z = d.map((v) => v / len);
  const ref = Math.abs(z[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const x = unit(cross(ref, z)),
    y = cross(z, x);
  const place = ([px, py, pz]) => [0, 1, 2].map((i) => a[i] + x[i] * px + y[i] * py + z[i] * pz);
  return skin(
    [circle(r0, 0, sides), circle(Math.max(r1, 1e-3), len, sides)].map((r) => r.map(place)),
    { capStart: true, capEnd: true },
  );
}
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (v) => {
  const l = Math.hypot(...v);
  return v.map((n) => n / l);
};

/** Beam along Z with a cut-corner section that can change size and height along the way. */
export const beam = (rings) =>
  skin(
    rings.map(({ z, w, h, x = 0, y = 0, cut = Math.min(w, h) * 0.25 }) =>
      cutRect(w, h, cut, z).map((p) => [p[0] + x, p[1] + y, p[2]]),
    ),
    { capStart: true, capEnd: true },
  );
