// Cuts the hull of a ship into the pieces it breaks into.
//
// Works on any model, so a new ship needs nothing extra. Triangles across a cut
// are divided. The cuts stay open: the shader of the wreck shows the inside of
// the hull as glowing metal.

import { BufferGeometry, type BufferAttribute, Float32BufferAttribute, Vector3 } from 'three';
import type { InterleavedBufferAttribute } from 'three';
import type { ShipClassId } from '@core/types';

/** A flat cut through one piece. The part on the far side of it becomes a new, last piece. */
type Cut = {
  readonly piece: number;
  /** Direction the cut faces: x to starboard, y up, z to the stern. */
  readonly normal: readonly [number, number, number];
  /** Where it crosses its main axis, in shares of half the ship's length. */
  readonly at: number;
};

const CUTS: Readonly<Record<ShipClassId, readonly Cut[]>> = {
  frigate: [{ piece: 0, normal: [0.35, 0.1, 1], at: 0.08 }],
  cruiser: [
    { piece: 0, normal: [-0.3, 0.1, 1], at: -0.2 },
    { piece: 1, normal: [0.4, 0, 1], at: 0.38 },
  ],
  destroyer: [
    { piece: 0, normal: [0.25, 0.1, 1], at: -0.38 },
    { piece: 1, normal: [-0.3, 0, 1], at: 0.12 },
    // The stern loses its sides, the arms or shoulders.
    { piece: 2, normal: [1, 0, 0.12], at: 0.15 },
    { piece: 2, normal: [-1, 0, -0.08], at: 0.12 },
  ],
};

export const MAX_PIECES = 5;

const SLICES = 32;

export type SplitHull = {
  /** `aPiece` holds the number of the piece and the distance to its nearest cut. */
  readonly geometry: BufferGeometry;
  /** Middle of each piece. */
  readonly centers: readonly Vector3[];
  readonly halfLength: number;
  /**
   * Half the width of the hull at a place along it, from -1 at the nose to 1 at the stern.
   * As a share of half the length, too.
   */
  readonly widthAt: (along: number) => number;
};

type Source = BufferAttribute | InterleavedBufferAttribute;
/** position, normal, color, distance to the nearest cut */
const SIZE = 10;

/** The corners of the triangles. Every cut adds some. */
type Points = { values: Float32Array; count: number };

export function splitHull(source: BufferGeometry, shipClass: ShipClassId): SplitHull {
  const position = source.getAttribute('position') as Source;
  const normal = source.getAttribute('normal') as Source | undefined;
  const color = source.getAttribute('color') as Source | undefined;
  const index = source.getIndex();
  const count = position.count;

  let halfLength = 0;
  for (let i = 0; i < count; i++) halfLength = Math.max(halfLength, Math.abs(position.getZ(i)));

  // Room for the new corners as well. `corner` asks for more if a model needs it.
  const points: Points = { values: new Float32Array((count + 4096) * SIZE), count };
  const values = points.values;
  for (let i = 0, o = 0; i < count; i++, o += SIZE) {
    values[o] = position.getX(i);
    values[o + 1] = position.getY(i);
    values[o + 2] = position.getZ(i);
    values[o + 3] = normal?.getX(i) ?? 0;
    values[o + 4] = normal?.getY(i) ?? 1;
    values[o + 5] = normal?.getZ(i) ?? 0;
    values[o + 6] = color?.getX(i) ?? 1;
    values[o + 7] = color?.getY(i) ?? 1;
    values[o + 8] = color?.getZ(i) ?? 1;
    values[o + 9] = halfLength;
  }

  const all: number[] = [];
  const corners = index?.count ?? count;
  for (let i = 0; i < corners; i++) all.push(index === null ? i : index.getX(i));
  const widthAt = outline(values, all, halfLength);
  const pieces: number[][] = [all];
  for (const cut of CUTS[shipClass]) {
    const [near, far] = divide(points, pieces[cut.piece]!, cut, halfLength);
    pieces[cut.piece] = near;
    pieces.push(far);
  }

  return { ...assemble(points, pieces), halfLength, widthAt };
}

/** The widest point of the hull in each slice along its length. */
function outline(
  values: Float32Array,
  triangles: readonly number[],
  halfLength: number,
): (along: number) => number {
  const widths = new Float32Array(SLICES);
  const slice = (z: number): number =>
    Math.min(SLICES - 1, Math.max(0, Math.floor(((z / halfLength + 1) / 2) * SLICES)));
  const edge = (a: number, b: number): void => {
    const xa = Math.abs(values[a * SIZE]!);
    const xb = Math.abs(values[b * SIZE]!);
    const from = slice(values[a * SIZE + 2]!);
    const to = slice(values[b * SIZE + 2]!);
    const steps = Math.abs(to - from);
    for (let i = 0; i <= steps; i++) {
      const at = from + Math.sign(to - from) * i;
      const x = steps === 0 ? Math.max(xa, xb) : xa + ((xb - xa) * i) / steps;
      if (x > widths[at]!) widths[at] = x;
    }
  };
  for (let i = 0; i < triangles.length; i += 3) {
    edge(triangles[i]!, triangles[i + 1]!);
    edge(triangles[i + 1]!, triangles[i + 2]!);
    edge(triangles[i + 2]!, triangles[i]!);
  }
  return (along) =>
    Math.abs(along) > 1 ? 0 : widths[slice(along * halfLength)]! / (halfLength || 1);
}

/** Each piece gets its own copies of the corners it shares with its neighbor. */
function assemble(
  points: Points,
  pieces: readonly number[][],
): Pick<SplitHull, 'geometry' | 'centers'> {
  const { values } = points;
  const moved = new Int32Array(points.count);
  const order: number[] = [];
  const pieceOf: number[] = [];
  const index: number[] = [];
  const centers = pieces.map((triangles, piece) => {
    moved.fill(-1);
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    const p = new Vector3();
    for (const v of triangles) {
      if (moved[v] === -1) {
        moved[v] = order.length;
        order.push(v);
        pieceOf.push(piece);
        p.fromArray(values, v * SIZE);
        min.min(p);
        max.max(p);
      }
      index.push(moved[v]!);
    }
    return triangles.length === 0 ? new Vector3() : min.add(max).multiplyScalar(0.5);
  });

  const position = new Float32Array(order.length * 3);
  const normal = new Float32Array(order.length * 3);
  const color = new Float32Array(order.length * 3);
  const aPiece = new Float32Array(order.length * 2);
  for (let i = 0; i < order.length; i++) {
    const o = order[i]! * SIZE;
    for (let k = 0; k < 3; k++) {
      position[i * 3 + k] = values[o + k]!;
      normal[i * 3 + k] = values[o + 3 + k]!;
      color[i * 3 + k] = values[o + 6 + k]!;
    }
    aPiece[i * 2] = pieceOf[i]!;
    aPiece[i * 2 + 1] = values[o + 9]!;
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(position, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(normal, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(color, 3));
  geometry.setAttribute('aPiece', new Float32BufferAttribute(aPiece, 2));
  geometry.setIndex(index);
  return { geometry, centers };
}

/** Sorts triangles to the near and far side of a cut. New corners go to the end of `points`. */
function divide(
  points: Points,
  triangles: readonly number[],
  cut: Cut,
  halfLength: number,
): [number[], number[]] {
  const [nx, ny, nz] = cut.normal;
  const length = Math.hypot(nx, ny, nz);
  const main = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz));
  const at = (cut.at * halfLength * main) / length;

  // Signed distance of every corner of this piece to the cut.
  const before = points.count;
  const side = new Float32Array(before);
  for (const v of triangles) {
    const o = v * SIZE;
    const { values } = points;
    const d = (values[o]! * nx + values[o + 1]! * ny + values[o + 2]! * nz) / length - at;
    side[v] = d;
    values[o + 9] = Math.min(values[o + 9]!, Math.abs(d));
  }

  const made = new Map<number, number>();
  const corner = (a: number, b: number): number => {
    const key = Math.min(a, b) * before + Math.max(a, b);
    let v = made.get(key);
    if (v === undefined) {
      v = points.count++;
      if (points.count * SIZE > points.values.length) {
        const more = new Float32Array(points.values.length * 2);
        more.set(points.values);
        points.values = more;
      }
      const { values } = points;
      const t = side[a]! / (side[a]! - side[b]!);
      for (let i = 0; i < SIZE - 1; i++) {
        const from = values[a * SIZE + i]!;
        values[v * SIZE + i] = from + (values[b * SIZE + i]! - from) * t;
      }
      values[v * SIZE + SIZE - 1] = 0;
      made.set(key, v);
    }
    return v;
  };

  const near: number[] = [];
  const far: number[] = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const t = [triangles[i]!, triangles[i + 1]!, triangles[i + 2]!] as const;
    const f0 = side[t[0]]! > 0;
    const f1 = side[t[1]]! > 0;
    const f2 = side[t[2]]! > 0;
    if (f0 === f1 && f1 === f2) {
      (f0 ? far : near).push(t[0], t[1], t[2]);
      continue;
    }
    // One corner is alone on its side: a triangle there, two on the other side.
    const lone = f1 === f2 ? 0 : f0 === f2 ? 1 : 2;
    const a = t[lone];
    const b = t[(lone + 1) % 3]!;
    const c = t[(lone + 2) % 3]!;
    const ab = corner(a, b);
    const ac = corner(a, c);
    const [own, other] = side[a]! > 0 ? [far, near] : [near, far];
    own.push(a, ab, ac);
    other.push(ab, b, c, ab, c, ac);
  }
  return [near, far];
}
