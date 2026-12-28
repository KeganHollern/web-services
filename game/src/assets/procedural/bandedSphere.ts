// Sphere with thin torus rings parallel to the equator — planet geometry
// whose silhouette reads as "gas giant / ringed body" without any texture
// work. Bands are extruded geometry, not shaded stripes, so they show in
// the silhouette too.

import {
  type BufferGeometry,
  Matrix4,
  SphereGeometry,
  TorusGeometry,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export type BandedSphereOpts = {
  radius?: number;
  widthSegments?: number;
  heightSegments?: number;
  bandCount?: number;
  bandThickness?: number;
};

const DEFAULTS: Required<BandedSphereOpts> = {
  radius: 1,
  widthSegments: 24,
  heightSegments: 16,
  bandCount: 3,
  bandThickness: 0.04,
};

export function bandedSphere(opts: BandedSphereOpts = {}): BufferGeometry {
  const o = { ...DEFAULTS, ...opts };

  const body = new SphereGeometry(o.radius, o.widthSegments, o.heightSegments);
  const parts: BufferGeometry[] = [body];

  for (let i = 0; i < o.bandCount; i++) {
    // Distribute bands evenly across (-radius, +radius), excluding the poles
    // so a band never collapses to a point.
    const t = (i + 1) / (o.bandCount + 1);
    const y = (t - 0.5) * 2 * o.radius * 0.9;
    const bandRadius = Math.sqrt(Math.max(0, o.radius * o.radius - y * y));

    const torus = new TorusGeometry(bandRadius, o.bandThickness, 6, 24);
    // TorusGeometry sits in the XY plane by default; rotate into XZ so the
    // ring is parallel to the equator, then translate up to its band height.
    torus.applyMatrix4(new Matrix4().makeRotationX(Math.PI / 2).setPosition(0, y, 0));
    parts.push(torus);
  }

  const merged = mergeGeometries(parts);
  for (const g of parts) g.dispose();
  if (!merged) {
    throw new Error('bandedSphere: mergeGeometries returned null (attribute mismatch)');
  }
  return merged;
}
