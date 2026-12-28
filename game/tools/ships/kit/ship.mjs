// The ship being built: collects parts, paints them, and hands over the finished
// triangles. See docs/ship-recipe.md.

import { BufferGeometry, Euler, Matrix4, Quaternion, Vector3 } from 'three';

import { rgba, weightedNormals } from './mesh.mjs';

/**
 * Paint, as sRGB. Keep it close to neutral: the game multiplies the whole hull
 * with a cool (first side) or warm (second side) tint.
 */
export const PAINT = {
  armour: '#c3c7cb',
  armourDark: '#8f969d',
  armourDeep: '#5d646c',
  machine: '#4a4f57',
  machineLight: '#7b828a',
  seam: '#666d76',
  accent: '#c2622b',
};

/** Colours of the light material. It is not shaded, so these are what you see. */
export const LIGHT = { window: '#ffdca3', engine: '#8fd6ff', red: '#ff5a3c', green: '#7dffb0' };

export function createShip({ paint = {}, light = {} } = {}) {
  const paints = { ...PAINT, ...paint },
    lights = { ...LIGHT, ...light };
  const parts = []; // { geometry (position, normal), color(4) or color attribute, lit }
  const mirrors = [];
  let outer = new Matrix4();

  const ship = {
    /**
     * Adds a hull, a geometry, a part, or a list of parts.
     * at: Matrix4, or [x, y, z] with rotate [x, y, z] in degrees and scale.
     * paint / light: used where the part does not name its own.
     */
    add(what, opts = {}) {
      if (Array.isArray(what)) {
        for (const p of what) ship.add(p, opts);
        return ship;
      }
      const part =
        what instanceof BufferGeometry
          ? { geometry: what }
          : typeof what.geometry === 'function'
            ? { geometry: what.geometry(), crease: what.crease }
            : what;
      let g = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
      if (!g.getAttribute('position')?.count) return ship;
      const own = g.getAttribute('color');
      const m = outer.clone().multiply(place(opts));
      if (part.at) m.multiply(part.at);
      g.applyMatrix4(m);
      if (m.determinant() < 0) g = flipped(g);
      const lit = Boolean(part.light ?? opts.light);
      const name = part.paint ?? opts.paint ?? 'armour';
      const level = (part.level ?? 1) * (opts.level ?? 1);
      let color = part.color;
      if (!own && !color) {
        const hex = lit ? (lights[part.light ?? opts.light] ?? part.light) : (paints[name] ?? name);
        if (!/^#/.test(hex)) throw new Error(`unknown ${lit ? 'light' : 'paint'} "${hex}"`);
        color = rgba(hex, 1, lit ? 1 : level);
      }
      g.deleteAttribute('normal');
      g.deleteAttribute('uv');
      weightedNormals(g, part.crease ?? opts.crease ?? part.geometry.userData.crease ?? 50);
      parts.push({ geometry: g, color, lit });
      for (const x of mirrors) {
        const copy = g
          .clone()
          .applyMatrix4(new Matrix4().makeScale(-1, 1, 1).setPosition(2 * x, 0, 0));
        parts.push({ geometry: flipped(copy), color, lit });
      }
      return ship;
    },
    /** Everything added inside fn is also added mirrored across the plane x = centre. */
    mirror(fn, centre = 0) {
      mirrors.push(centre);
      try {
        fn();
      } finally {
        mirrors.pop();
      }
      return ship;
    },
    /** Everything added inside fn is moved by a placement: { at, rotate, scale } as in add(). */
    group(placement, fn) {
      const before = outer;
      outer = before.clone().multiply(place(placement));
      try {
        fn();
      } finally {
        outer = before;
      }
      return ship;
    },
    parts,
  };
  return ship;
}

function place({ at = [0, 0, 0], rotate = [0, 0, 0], scale = 1 }) {
  if (at instanceof Matrix4) return at.clone();
  const s = Array.isArray(scale) ? scale : [scale, scale, scale];
  const turn = new Quaternion().setFromEuler(new Euler(...rotate.map((d) => (d * Math.PI) / 180)));
  return new Matrix4().compose(new Vector3(...at), turn, new Vector3(...s));
}

// Swaps two corners of every triangle, so a mirrored part faces outwards again.
function flipped(g) {
  for (const a of Object.values(g.attributes)) {
    const n = a.itemSize;
    for (let i = 0; i < a.count; i += 3) {
      for (let k = 0; k < n; k++) {
        const t = a.array[(i + 1) * n + k];
        a.array[(i + 1) * n + k] = a.array[(i + 2) * n + k];
        a.array[(i + 2) * n + k] = t;
      }
    }
  }
  return g;
}
