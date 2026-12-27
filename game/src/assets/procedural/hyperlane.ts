// Lane connecting two planets on the galaxy map. Implemented as a
// thin cylinder Mesh oriented along (to - from), centered at their
// midpoint — NOT a LineSegments. WebGL caps `LineBasicMaterial.linewidth`
// at 1px on most desktop platforms, so a true thicker lane needs
// either Line2 (with extra resize wiring for LineMaterial.resolution) or a
// triangulated tube. The tube is the simpler shape, and reads as a real 3D
// thread from any angle.
//
// `createHyperlane(from, to)` is the primary entry point — every real
// lane needs concrete planet positions. The registry factory yields
// a unit-length placeholder along +X for symmetry with the other assets.

import { CylinderGeometry, Group, Mesh, Vector3 } from 'three';
import { registerAsset } from '../registry';
import {
  createHyperlaneGlowMaterial,
  createHyperlaneMaterial,
} from '../materials';

// Uniform lane weight: every lane renders the same so the network reads as
// one consistent web rather than tiered noise.
const HYPERLANE_RADIUS = 0.12;
const HYPERLANE_RADIAL_SEGMENTS = 8;
// The glow halo is a coaxial cylinder a few times wider than the core; under
// additive blending its faint fill bleeds outward as a soft edge rather than
// reading as a second solid tube.
const HYPERLANE_GLOW_RADIUS_SCALE = 2.6;
const Y_AXIS = new Vector3(0, 1, 0);

export function createHyperlane(from: Vector3, to: Vector3): Group {
  const group = new Group();

  const direction = to.clone().sub(from);
  const length = direction.length();
  const midpoint = from.clone().add(to).multiplyScalar(0.5);
  // CylinderGeometry's long axis is +Y; align it with the from→to vector
  // by rotating +Y onto direction. Zero-length lanes (from === to)
  // would produce NaN here — left as a programmer error to catch upstream
  // rather than a silent fallback.
  const orientation = Y_AXIS.clone();
  const directionUnit = direction.clone().normalize();
  const coreRadius = HYPERLANE_RADIUS;

  // Bright near-opaque core.
  const coreGeo = new CylinderGeometry(
    coreRadius,
    coreRadius,
    length,
    HYPERLANE_RADIAL_SEGMENTS,
  );
  const core = new Mesh(coreGeo, createHyperlaneMaterial());
  core.position.copy(midpoint);
  core.quaternion.setFromUnitVectors(orientation, directionUnit);

  // Wider additive halo drawn under the core so the bright thread sits on top
  // of its own glow.
  const glowRadius = coreRadius * HYPERLANE_GLOW_RADIUS_SCALE;
  const glowGeo = new CylinderGeometry(
    glowRadius,
    glowRadius,
    length,
    HYPERLANE_RADIAL_SEGMENTS,
  );
  const glow = new Mesh(glowGeo, createHyperlaneGlowMaterial());
  glow.position.copy(midpoint);
  glow.quaternion.setFromUnitVectors(orientation, directionUnit);
  glow.renderOrder = -1;

  group.add(glow);
  group.add(core);
  return group;
}

export const HYPERLANE_ASSET_ID = 'hyperlane:default';

export function registerHyperlaneAssets(): void {
  registerAsset(HYPERLANE_ASSET_ID, () =>
    createHyperlane(new Vector3(0, 0, 0), new Vector3(1, 0, 0)),
  );
}
