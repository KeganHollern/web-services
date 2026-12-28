// @vitest-environment node
//
// Headless coverage for the world-space spiral galactic disc. Runs under `environment: node` (no DOM), so `createGalaxyDisc`
// takes the `map: null` path — the procedural-canvas branch is DOM-only and
// covered by manual smoke, exactly like `galaxyBackground.ts`'s procedural path.
//
// What this pins:
//   1. The disc material composites the way the design requires: additive
//      blending, no depth write, transparent, behind the scene's other content.
//   2. The plane geometry is baked flat onto the XZ plane (normal +Y) so it
//      lies under the planets rather than facing the camera edge-on.
//   3. dispose() is idempotent and detaches root from its parent.

import { describe, expect, test } from 'vitest';
import { AdditiveBlending, Group, Mesh, MeshBasicMaterial } from 'three';

import { createGalaxyDisc, GALAXY_DISC_RADIUS, GALAXY_DISC_RENDER_ORDER } from '../galaxyDisc';

describe('createGalaxyDisc', () => {
  test('builds an additive, depth-write-off, behind-everything disc plane', () => {
    const disc = createGalaxyDisc({ imageUrl: null });
    const meshes = disc.root.children.filter((c): c is Mesh => c instanceof Mesh);
    expect(meshes).toHaveLength(1);

    const mat = meshes[0]!.material as MeshBasicMaterial;
    expect(mat.blending).toBe(AdditiveBlending);
    expect(mat.depthWrite).toBe(false);
    expect(mat.transparent).toBe(true);
    expect(meshes[0]!.renderOrder).toBe(GALAXY_DISC_RENDER_ORDER);
    // Headless (no canvas) → no map; additive black plane is a visual no-op.
    expect(mat.map).toBeNull();

    disc.dispose();
  });

  test('plane geometry lies flat on the XZ plane (normal +Y)', () => {
    const disc = createGalaxyDisc({ imageUrl: null });
    const mesh = disc.root.children.find((c): c is Mesh => c instanceof Mesh)!;
    mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox!;
    // After rotateX(-PI/2) the plane spans X and Z; its Y extent collapses to ~0.
    expect(Math.abs(box.max.y - box.min.y)).toBeLessThan(1e-3);
    // And it spans the full disc diameter in X and Z.
    expect(box.max.x - box.min.x).toBeCloseTo(GALAXY_DISC_RADIUS * 2, 3);
    expect(box.max.z - box.min.z).toBeCloseTo(GALAXY_DISC_RADIUS * 2, 3);
    disc.dispose();
  });

  test('dispose is idempotent and detaches root from its parent', () => {
    const parent = new Group();
    const disc = createGalaxyDisc({ imageUrl: null });
    parent.add(disc.root);
    expect(disc.root.parent).toBe(parent);

    disc.dispose();
    expect(disc.root.parent).toBeNull();
    expect(() => disc.dispose()).not.toThrow();
  });
});
