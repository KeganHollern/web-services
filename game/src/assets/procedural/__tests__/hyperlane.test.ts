import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CylinderGeometry, Group, Mesh, Vector3 } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
} from '../../registry';
import {
  createHyperlane,
  HYPERLANE_ASSET_ID,
  registerHyperlaneAssets,
} from '../hyperlane';

function getMesh(group: Group): Mesh {
  let mesh: Mesh | null = null;
  group.traverse((obj) => {
    if ((obj as Mesh).isMesh) {
      mesh = obj as Mesh;
    }
  });
  if (!mesh) throw new Error('no Mesh found in lane group');
  return mesh;
}

describe('lane factory', () => {
  test('builds a cylinder Mesh whose midpoint is (from + to) / 2', () => {
    const from = new Vector3(1, 2, 3);
    const to = new Vector3(-4, 5, 6);
    const group = createHyperlane(from, to);
    expect(group).toBeInstanceOf(Group);

    const mesh = getMesh(group);
    expect(mesh.geometry).toBeInstanceOf(CylinderGeometry);

    const expectedMid = from.clone().add(to).multiplyScalar(0.5);
    expect(mesh.position.x).toBeCloseTo(expectedMid.x);
    expect(mesh.position.y).toBeCloseTo(expectedMid.y);
    expect(mesh.position.z).toBeCloseTo(expectedMid.z);
  });

  test('cylinder height matches the from→to distance', () => {
    const from = new Vector3(0, 0, 0);
    const to = new Vector3(3, 4, 0); // distance = 5
    const mesh = getMesh(createHyperlane(from, to));
    const params = (mesh.geometry as CylinderGeometry).parameters;
    expect(params.height).toBeCloseTo(5);
  });

  test('cylinder is oriented along the from→to direction', () => {
    // Cylinder's local +Y is its long axis; after orientation, transforming
    // +Y by the mesh's quaternion should give the normalized direction.
    const from = new Vector3(0, 0, 0);
    const to = new Vector3(1, 0, 0); // direction = +X
    const mesh = getMesh(createHyperlane(from, to));
    const longAxis = new Vector3(0, 1, 0).applyQuaternion(mesh.quaternion);
    expect(longAxis.x).toBeCloseTo(1);
    expect(longAxis.y).toBeCloseTo(0);
    expect(longAxis.z).toBeCloseTo(0);
  });

  test('material is faint (transparent / partial opacity) so overlapping routes stack', () => {
    const mesh = getMesh(
      createHyperlane(new Vector3(0, 0, 0), new Vector3(1, 0, 0)),
    );
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    expect(mat.transparent).toBe(true);
    expect((mat as { opacity: number }).opacity).toBeLessThan(1);
  });

  test('successive calls return distinct Groups and geometries', () => {
    const a = createHyperlane(new Vector3(), new Vector3(1, 0, 0));
    const b = createHyperlane(new Vector3(), new Vector3(1, 0, 0));
    expect(a).not.toBe(b);
    expect(getMesh(a).geometry).not.toBe(getMesh(b).geometry);
  });
});

describe('lane registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerHyperlaneAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers the default lane id', () => {
    expect(hasAsset(HYPERLANE_ASSET_ID)).toBe(true);
  });

  test('registered factory produces a Group with a cylinder Mesh', () => {
    const factory = getAssetFactory(HYPERLANE_ASSET_ID);
    expect(factory).toBeDefined();
    const group = factory!() as Group;
    expect(group).toBeInstanceOf(Group);
    expect(() => getMesh(group)).not.toThrow();
  });

  test('registerHyperlaneAssets throws on a second call', () => {
    expect(() => registerHyperlaneAssets()).toThrow(/already registered/);
  });
});
