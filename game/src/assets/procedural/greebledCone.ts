// Cone hull dressed with deterministic box "greebles" along its surface.
// Returned as a single merged BufferGeometry so consumers attach one material
// and ship it through an InstancedMesh later.

import {
  BoxGeometry,
  type BufferGeometry,
  ConeGeometry,
  Matrix4,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export type GreebledConeOpts = {
  radius?: number;
  height?: number;
  radialSegments?: number;
  greebleCount?: number;
  greebleSize?: number;
  seed?: number;
};

const DEFAULTS: Required<GreebledConeOpts> = {
  radius: 0.4,
  height: 2,
  radialSegments: 12,
  greebleCount: 8,
  greebleSize: 0.08,
  seed: 1,
};

// Linear congruential generator for repeatable greeble placement. Asset code
// is not on the determinism contract path (determinism.md — that applies to
// core/ and sim layers), but identical input → identical output is still the
// right discipline for a content pipeline.
function lcg(seed: number): () => number {
  let s = (seed | 0) || 1;
  return () => {
    s = Math.imul(s, 1664525) + 1013904223;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

export function greebledCone(opts: GreebledConeOpts = {}): BufferGeometry {
  const o = { ...DEFAULTS, ...opts };

  const hull = new ConeGeometry(o.radius, o.height, o.radialSegments);
  const parts: BufferGeometry[] = [hull];

  const rand = lcg(o.seed);
  for (let i = 0; i < o.greebleCount; i++) {
    const t = rand(); // [0,1] along cone height (0 = base, 1 = tip)
    const angle = rand() * Math.PI * 2;
    const r = o.radius * (1 - t * 0.95); // taper toward tip so greebles cling to the hull
    const y = -o.height / 2 + t * o.height;
    const x = Math.cos(angle) * r;
    const z = Math.sin(angle) * r;

    const greeble = new BoxGeometry(o.greebleSize, o.greebleSize, o.greebleSize);
    greeble.applyMatrix4(new Matrix4().makeTranslation(x, y, z));
    parts.push(greeble);
  }

  const merged = mergeGeometries(parts);
  // mergeGeometries copies attributes into a fresh BufferGeometry; the source
  // geometries can be released back to the GC immediately.
  for (const g of parts) g.dispose();
  if (!merged) {
    throw new Error('greebledCone: mergeGeometries returned null (attribute mismatch)');
  }
  return merged;
}
