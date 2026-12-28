// Low-level geometry helpers. Everything the kit makes is a plain Three.js
// BufferGeometry without an index, so any Three.js geometry can be mixed in.
// Axes: -Z is forward (the nose), +Y is up, +X is starboard. 1 unit = 1 authored
// metre; the battle draws ships at 0.4x.

import { BufferAttribute, BufferGeometry, Color, ShapeUtils, Vector2, Vector3 } from 'three';

const EPS = 1e-9;

/** Collects triangles and quads (counter-clockwise seen from outside). */
export function soup() {
  const pos = [];
  const col = [];
  const tri = (a, b, c, ca, cb, cc) => {
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      uz = b[2] - a[2];
    const vx = c[0] - a[0],
      vy = c[1] - a[1],
      vz = c[2] - a[2];
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz < EPS) return; // zero-area: skip
    pos.push(...a, ...b, ...c);
    if (ca) col.push(...ca, ...cb, ...cc);
  };
  return {
    tri,
    quad(a, b, c, d, ca, cb, cc, cd) {
      tri(a, b, c, ca, cb, cc);
      tri(a, c, d, ca, cc, cd);
    },
    geometry() {
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
      if (col.length) g.setAttribute('color', new BufferAttribute(new Float32Array(col), 4));
      return g;
    },
  };
}

/**
 * Skin a list of closed rings (each an array of [x,y,z], same length). Rings run
 * counter-clockwise when you look along -Z from behind, and march towards +Z.
 * `colors` (optional) is one [r,g,b,a] per ring, for glow gradients.
 */
export function skin(rings, { capStart = false, capEnd = false, colors } = {}) {
  const s = soup();
  const n = rings[0].length;
  for (let i = 0; i + 1 < rings.length; i++) {
    const a = rings[i],
      b = rings[i + 1];
    const ca = colors?.[i],
      cb = colors?.[i + 1];
    for (let j = 0; j < n; j++) {
      const k = (j + 1) % n;
      s.quad(a[j], a[k], b[k], b[j], ca, ca, cb, cb);
    }
  }
  if (capStart) cap(s, rings[0], true, colors?.[0]);
  if (capEnd) cap(s, rings.at(-1), false, colors?.at(-1));
  return s.geometry();
}

function cap(s, ring, flip, color) {
  const flat = ring.map((p) => new Vector2(p[0], p[1]));
  for (const [a, b, c] of ShapeUtils.triangulateShape(flat, [])) {
    const t = flip ? [ring[a], ring[c], ring[b]] : [ring[a], ring[b], ring[c]];
    s.tri(...t, color, color, color);
  }
}

/** Ring of `sides` points, radius rx/ry, at height z. */
export function circle(rx, z = 0, sides = 12, ry = rx, turn = 0) {
  return Array.from({ length: sides }, (_, i) => {
    const a = ((i + turn) / sides) * Math.PI * 2;
    return [Math.cos(a) * rx, Math.sin(a) * ry, z];
  });
}

/** Rectangle ring with cut corners, at height z. */
export function cutRect(w, h, cut, z = 0) {
  const x = w / 2,
    y = h / 2;
  const c = Math.max(0.001, Math.min(cut, x * 0.98, y * 0.98));
  return [
    [x, -y + c, z],
    [x, y - c, z],
    [x - c, y, z],
    [-x + c, y, z],
    [-x, y - c, z],
    [-x, -y + c, z],
    [-x + c, -y, z],
    [x - c, -y, z],
  ];
}

/**
 * Normals weighted by face area, split where faces meet at more than `crease`
 * degrees. Big faces stay flat and only the bevels pick up the gradient, so a
 * one-step bevel looks like a machined edge. (The game rebuilds normals without
 * weights when a file has none, which makes bevelled shapes look inflated.)
 */
export function weightedNormals(geometry, crease = 50) {
  const p = geometry.getAttribute('position').array;
  const n = new Float32Array(p.length);
  const cos = Math.cos((crease * Math.PI) / 180);
  const faces = p.length / 9;
  const area = new Float64Array(faces * 3);
  const unit = new Float64Array(faces * 3);
  const at = new Map();
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  for (let f = 0; f < faces; f++) {
    a.fromArray(p, f * 9);
    b.fromArray(p, f * 9 + 3).sub(a);
    c.fromArray(p, f * 9 + 6).sub(a);
    b.cross(c);
    b.toArray(area, f * 3);
    b.normalize().toArray(unit, f * 3);
    for (let v = 0; v < 3; v++) {
      const k = vertexKey(p, f * 9 + v * 3);
      const list = at.get(k);
      if (list) list.push(f);
      else at.set(k, [f]);
    }
  }
  for (let f = 0; f < faces; f++) {
    for (let v = 0; v < 3; v++) {
      let x = 0,
        y = 0,
        z = 0;
      for (const g of at.get(vertexKey(p, f * 9 + v * 3))) {
        const d =
          unit[f * 3] * unit[g * 3] +
          unit[f * 3 + 1] * unit[g * 3 + 1] +
          unit[f * 3 + 2] * unit[g * 3 + 2];
        if (d < cos) continue;
        x += area[g * 3];
        y += area[g * 3 + 1];
        z += area[g * 3 + 2];
      }
      const l = Math.hypot(x, y, z) || 1;
      n.set([x / l, y / l, z / l], f * 9 + v * 3);
    }
  }
  geometry.setAttribute('normal', new BufferAttribute(n, 3));
  return geometry;
}

function vertexKey(p, i) {
  return `${Math.round(p[i] * 500)},${Math.round(p[i + 1] * 500)},${Math.round(p[i + 2] * 500)}`;
}

/** '#rrggbb' to linear [r,g,b,a]. */
export function rgba(hex, alpha = 1, level = 1) {
  const c = new Color(hex);
  return [c.r * level, c.g * level, c.b * level, alpha];
}

export const lerp = (a, b, t) => a + (b - a) * t;
export const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
