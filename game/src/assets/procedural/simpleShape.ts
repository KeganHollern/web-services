// Builds the simple shapes that ships describe in `src/content/ships/`.

import {
  type BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  Matrix4,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ShapePart, ShapeParts } from '@content/ships';
import { greebledCone } from './greebledCone';
import { panelledBox } from './panelledBox';

function partGeometry(part: ShapePart): BufferGeometry {
  if (part.kind === 'box') {
    const [width, height, depth] = part.size;
    return panelledBox({ width, height, depth, panels: part.panels ?? 1 });
  }
  const { radius, length, sides } = part;
  if (part.kind === 'cylinder') {
    const geo = new CylinderGeometry(radius, radius, length, sides);
    // Three.js stands it upright; +π/2 around X takes +Y to +Z.
    if (part.axis === 'ship') geo.applyMatrix4(new Matrix4().makeRotationX(Math.PI / 2));
    return geo;
  }
  const { bumps } = part;
  const geo = bumps
    ? greebledCone({
        radius,
        height: length,
        radialSegments: sides,
        greebleCount: bumps.count,
        greebleSize: bumps.size,
        seed: bumps.seed,
      })
    : new ConeGeometry(radius, length, sides);
  // The tip starts at +Y; -π/2 around X moves it to -Z, which is forward.
  geo.applyMatrix4(new Matrix4().makeRotationX(-Math.PI / 2));
  return geo;
}

/**
 * All parts as one geometry, so a shape is one draw call. `scale` is baked in,
 * because callers may overwrite the scale of the Group.
 */
export function simpleShape(parts: ShapeParts, scale = 1): BufferGeometry {
  const geometries = parts.map((part) => {
    const geo = partGeometry(part);
    if (part.at) geo.applyMatrix4(new Matrix4().makeTranslation(...part.at));
    return geo;
  });
  const merged = mergeGeometries(geometries);
  for (const geo of geometries) geo.dispose();
  if (!merged) throw new Error('simpleShape: mergeGeometries returned null (attribute mismatch)');
  if (scale !== 1) merged.applyMatrix4(new Matrix4().makeScale(scale, scale, scale));
  return merged;
}
