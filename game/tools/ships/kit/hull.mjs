// Lofted hulls. You draw the plan and the profile as curves, the hull is the
// skin between cross-sections, and every flat run of the cross-section becomes a
// named "strip" that detail can be placed on.

import { Matrix4, Vector3 } from 'three';

import { lerp, lerp3, soup } from './mesh.mjs';

/** Smooth curve through [z, value] points, without overshoot. */
export function curve(points) {
  const n = points.length;
  const slope = (i) => (points[i + 1][1] - points[i][1]) / (points[i + 1][0] - points[i][0]);
  const m = points.map((_, i) => {
    if (i === 0) return slope(0);
    if (i === n - 1) return slope(n - 2);
    const a = slope(i - 1),
      b = slope(i);
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return (z) => {
    if (z <= points[0][0]) return points[0][1];
    if (z >= points[n - 1][0]) return points[n - 1][1];
    let i = 0;
    while (z > points[i + 1][0]) i++;
    const h = points[i + 1][0] - points[i][0];
    const t = (z - points[i][0]) / h;
    const t2 = t * t,
      t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * points[i][1] +
      (t3 - 2 * t2 + t) * h * m[i] +
      (-2 * t3 + 3 * t2) * points[i + 1][1] +
      (t3 - t2) * h * m[i + 1]
    );
  };
}

/** Straight lines through [z, value] points: hard, faceted shapes. */
export function line(points) {
  return (z) => {
    if (z <= points[0][0]) return points[0][1];
    for (let i = 0; i + 1 < points.length; i++) {
      const [z0, a] = points[i],
        [z1, b] = points[i + 1];
      if (z <= z1) return lerp(a, b, (z - z0) / (z1 - z0));
    }
    return points.at(-1)[1];
  };
}

/** Evenly spaced stations, plus any extra ones you need a hard break at. */
export function stations(from, to, count, extra = []) {
  const even = Array.from({ length: count }, (_, i) => lerp(from, to, i / (count - 1)));
  return [...new Set([...even, ...extra])].sort((a, b) => a - b);
}

/**
 * Cross-section: a rectangle with its own bevel at the top and the bottom.
 * w, h: size; x, y: centre; top / bottom: bevel [across, up]; lean: how far the
 * lower side edge tucks in; rake: shifts points along z by rake * height, for
 * sloped noses and sterns.
 * Strips: right, topRight, top, topLeft, left, bottomLeft, bottom, bottomRight.
 */
export function slab({ w, h, x = 0, y = 0, top = [1, 1], bottom = top, lean = 0, rake = 0 }) {
  const W = w / 2,
    H = h / 2;
  const [tx, ty] = [Math.min(top[0], W * 0.96), Math.min(top[1], H * 0.98)];
  const [bx, by] = [Math.min(bottom[0], W * 0.96), Math.min(bottom[1], H * 0.98)];
  const half = [
    [W - lean, -H + by],
    [W, H - ty],
    [W - tx, H],
    [W - bx - lean, -H],
  ];
  const p = [
    half[0],
    half[1],
    half[2],
    [-half[2][0], H],
    [-W, H - ty],
    [-W + lean, -H + by],
    [-half[3][0], -H],
    half[3],
  ];
  return {
    points: p.map(([px, py]) => [px + x, py + y, rake * py]),
    strips: ['right', 'topRight', 'top', 'topLeft', 'left', 'bottomLeft', 'bottom', 'bottomRight'],
  };
}

/** Skin `section(z)` over a list of stations. */
export function hull({ at: zs, section, capFront = true, capBack = true, crease = 28 }) {
  const secs = zs.map(section);
  const names = secs[0].strips;
  const count = names.length;
  const pockets = [];

  const strip = (name) => {
    const j = names.indexOf(name);
    if (j < 0)
      throw new Error(
        `no strip "${name}" (have: ${[...names, ...pockets.map((p) => p.name)].join(', ')})`,
      );
    return j;
  };
  const cell = (z) => {
    let i = 0;
    while (i < zs.length - 2 && z > zs[i + 1]) i++;
    return [i, (z - zs[i]) / (zs[i + 1] - zs[i])];
  };
  const raw = (j, s, z) => {
    const [i, t] = cell(z);
    const k = (j + 1) % count;
    const a = lerp3(secs[i].points[j], secs[i].points[k], s);
    const b = lerp3(secs[i + 1].points[j], secs[i + 1].points[k], s);
    const p = lerp3(a, b, t);
    p[2] += z;
    return p;
  };
  // Normal of strip j at (s, z), from the two tangents.
  const normal = (j, s, z) => {
    const e = 0.01 * (zs.at(-1) - zs[0]);
    const z0 = Math.max(zs[0], z - e),
      z1 = Math.min(zs.at(-1), z + e);
    const u = new Vector3().fromArray(raw(j, 1, z)).sub(new Vector3().fromArray(raw(j, 0, z)));
    const v = new Vector3().fromArray(raw(j, s, z1)).sub(new Vector3().fromArray(raw(j, s, z0)));
    return u.cross(v).normalize();
  };

  const surface = {
    zs,
    crease,
    from: zs[0],
    to: zs.at(-1),
    strips: names,
    /** Point on a strip: s runs 0..1 across it (counter-clockwise seen from behind), z is the station. */
    point(name, s, z, lift = 0) {
      const hole = pockets.find((p) => p.name === name);
      if (hole) return surface.point(hole.on, lerp(hole.s[0], hole.s[1], s), z, lift - hole.depth);
      const j = strip(name);
      const p = raw(j, s, z);
      if (lift) {
        const n = normal(j, 0.5, z);
        p[0] += n.x * lift;
        p[1] += n.y * lift;
        p[2] += n.z * lift;
      }
      return p;
    },
    normal(name, s, z) {
      const hole = pockets.find((p) => p.name === name);
      if (hole) return surface.normal(hole.on, 0.5, z);
      return normal(strip(name), s, z);
    },
    /** Width of a strip in units at station z. */
    width(name, z) {
      const a = surface.point(name, 0, z),
        b = surface.point(name, 1, z);
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    },
    /** Placement matrix: stands a part on the surface, its nose to -Z. `yaw` in degrees. */
    frame(name, s, z, { lift = 0, yaw = 0 } = {}) {
      const p = surface.point(name, s, z, lift);
      const n = surface.normal(name, s, z);
      const e = 0.5;
      const back = new Vector3()
        .fromArray(surface.point(name, s, Math.min(zs.at(-1), z + e)))
        .sub(new Vector3().fromArray(surface.point(name, s, Math.max(zs[0], z - e))));
      const x = new Vector3().crossVectors(n, back).normalize();
      const zAxis = new Vector3().crossVectors(x, n).normalize();
      const m = new Matrix4().makeBasis(x, n, zAxis).setPosition(p[0], p[1], p[2]);
      return yaw ? m.multiply(new Matrix4().makeRotationY((yaw * Math.PI) / 180)) : m;
    },
    /** Stations strictly between two z values. */
    between: (z0, z1) => zs.filter((z) => z > z0 + 0.01 && z < z1 - 0.01),
    /**
     * Sinks a rectangular well into a strip. The floor becomes a new strip with
     * the given name, so detail can be placed in it. Call before ship.add(hull).
     */
    pocket(on, { name, s, z, depth }) {
      strip(on);
      pockets.push({ on, name, s, z, depth });
      return surface;
    },
    geometry() {
      const g = soup();
      const cuts = [...new Set([...zs, ...pockets.flatMap((p) => p.z)])].sort((a, b) => a - b);
      names.forEach((name) => {
        const holes = pockets.filter((p) => p.on === name);
        const across = [...new Set([0, 1, ...holes.flatMap((p) => p.s)])].sort((a, b) => a - b);
        for (let i = 0; i + 1 < cuts.length; i++) {
          for (let k = 0; k + 1 < across.length; k++) {
            const [z0, z1, s0, s1] = [cuts[i], cuts[i + 1], across[k], across[k + 1]];
            const hole = holes.find(
              (p) => z0 >= p.z[0] && z1 <= p.z[1] && s0 >= p.s[0] && s1 <= p.s[1],
            );
            const q = [
              [s0, z0],
              [s1, z0],
              [s1, z1],
              [s0, z1],
            ];
            const rim = q.map(([s, z]) => surface.point(name, s, z));
            if (!hole) {
              g.quad(...rim);
              continue;
            }
            const floor = q.map(([s, z]) => surface.point(name, s, z, -hole.depth));
            g.quad(...floor);
            const wall = (a, b) => g.quad(rim[a], rim[b], floor[b], floor[a]);
            if (z0 === hole.z[0]) wall(0, 1);
            if (s1 === hole.s[1]) wall(1, 2);
            if (z1 === hole.z[1]) wall(2, 3);
            if (s0 === hole.s[0]) wall(3, 0);
          }
        }
      });
      const end = (i, flip) => {
        const ring = secs[i].points.map(([x, y, dz]) => [x, y, zs[i] + dz]);
        const c = ring.reduce(
          (a, p) => [a[0] + p[0] / count, a[1] + p[1] / count, a[2] + p[2] / count],
          [0, 0, 0],
        );
        ring.forEach((p, k) => {
          const q = ring[(k + 1) % count];
          if (flip) g.tri(c, q, p);
          else g.tri(c, p, q);
        });
      };
      if (capFront) end(0, true);
      if (capBack) end(zs.length - 1, false);
      return g.geometry();
    },
  };
  return surface;
}
