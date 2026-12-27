// Baked ambient occlusion: how much sky each vertex sees. The game has no
// shadows, so without this every gap and recess is as bright as the open hull.

const LEAF = 6;

/** positions: Float32Array of triangle corners. Returns anyHit(origin, dir, max) -> distance or Infinity. */
function buildTree(positions) {
  const n = positions.length / 9;
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const centre = new Float32Array(n * 3);
  for (let i = 0; i < n; i++)
    for (let a = 0; a < 3; a++)
      centre[i * 3 + a] =
        (positions[i * 9 + a] + positions[i * 9 + 3 + a] + positions[i * 9 + 6 + a]) / 3;
  const nodes = []; // {box, from, to} or {box, left, right}
  const make = (from, to) => {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) {
      const t = order[i] * 9;
      for (let v = 0; v < 9; v++) {
        const a = v % 3,
          p = positions[t + v];
        if (p < box[a]) box[a] = p;
        if (p > box[a + 3]) box[a + 3] = p;
      }
    }
    const id = nodes.push({ box, from, to, left: -1, right: -1 }) - 1;
    if (to - from <= LEAF) return id;
    const size = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
    const axis = size.indexOf(Math.max(...size));
    const part = order
      .slice(from, to)
      .sort((x, y) => centre[x * 3 + axis] - centre[y * 3 + axis] || x - y);
    order.set(part, from);
    const mid = (from + to) >> 1;
    nodes[id].left = make(from, mid);
    nodes[id].right = make(mid, to);
    return id;
  };
  if (n) make(0, n);

  const stack = new Int32Array(128);
  return (ox, oy, oz, dx, dy, dz, max) => {
    let best = max,
      top = 0;
    const ix = 1 / dx,
      iy = 1 / dy,
      iz = 1 / dz;
    stack[top++] = 0;
    while (top) {
      const node = nodes[stack[--top]],
        b = node.box;
      const x0 = (b[0] - ox) * ix,
        x1 = (b[3] - ox) * ix,
        y0 = (b[1] - oy) * iy,
        y1 = (b[4] - oy) * iy,
        z0 = (b[2] - oz) * iz,
        z1 = (b[5] - oz) * iz;
      const near = Math.max(Math.min(x0, x1), Math.min(y0, y1), Math.min(z0, z1), 0);
      const far = Math.min(Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1), best);
      if (near > far) continue;
      if (node.left >= 0) {
        stack[top++] = node.left;
        stack[top++] = node.right;
        continue;
      }
      for (let i = node.from; i < node.to; i++) {
        const t = order[i] * 9,
          p = positions;
        const ax = p[t],
          ay = p[t + 1],
          az = p[t + 2];
        const ex = p[t + 3] - ax,
          ey = p[t + 4] - ay,
          ez = p[t + 5] - az;
        const fx = p[t + 6] - ax,
          fy = p[t + 7] - ay,
          fz = p[t + 8] - az;
        const px = dy * fz - dz * fy,
          py = dz * fx - dx * fz,
          pz = dx * fy - dy * fx;
        const det = ex * px + ey * py + ez * pz;
        if (det > -1e-9 && det < 1e-9) continue;
        const inv = 1 / det,
          sx = ox - ax,
          sy = oy - ay,
          sz = oz - az;
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * ez - sz * ey,
          qy = sz * ex - sx * ez,
          qz = sx * ey - sy * ex;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const d = (fx * qx + fy * qy + fz * qz) * inv;
        if (d > 1e-4 && d < best) best = d;
      }
    }
    return best < max ? best : Infinity;
  };
}

/** Returns one value 0 (closed in) to 1 (open) per vertex. */
export function occlusion(positions, normals, { rays = 40, reach = 26, offset = 0.12 } = {}) {
  const hit = buildTree(positions);
  // Fixed, cosine-weighted directions over the half sphere.
  const dirs = Array.from({ length: rays }, (_, i) => {
    const u = (i + 0.5) / rays,
      a = i * 2.399963229728653,
      r = Math.sqrt(u);
    return [Math.cos(a) * r, Math.sin(a) * r, Math.sqrt(1 - u)];
  });
  const out = new Float32Array(positions.length / 3);
  const seen = new Map();
  for (let i = 0; i < out.length; i++) {
    const p = i * 3;
    const key = [0, 1, 2]
      .map((a) => `${Math.round(positions[p + a] * 100)}/${Math.round(normals[p + a] * 20)}`)
      .join();
    const known = seen.get(key);
    if (known !== undefined) {
      out[i] = known;
      continue;
    }
    const nx = normals[p],
      ny = normals[p + 1],
      nz = normals[p + 2];
    const s = nz >= 0 ? 1 : -1,
      a = -1 / (s + nz),
      b = nx * ny * a;
    const t = [1 + s * nx * nx * a, s * b, -s * nx],
      w = [b, s + ny * ny * a, -ny];
    let blocked = 0;
    for (const [x, y, z] of dirs) {
      const d = hit(
        positions[p] + nx * offset,
        positions[p + 1] + ny * offset,
        positions[p + 2] + nz * offset,
        t[0] * x + w[0] * y + nx * z,
        t[1] * x + w[1] * y + ny * z,
        t[2] * x + w[2] * y + nz * z,
        reach,
      );
      if (d < reach) blocked += 1 - (d / reach) ** 0.7;
    }
    out[i] = 1 - blocked / rays;
    seen.set(key, out[i]);
  }
  return out;
}
