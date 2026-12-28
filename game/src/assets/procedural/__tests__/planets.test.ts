import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Group, Mesh, MeshStandardMaterial } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
  listAssetIds,
} from '../../registry';
import {
  createPlanet,
  PLANET_OWNERS,
  planetAssetId,
  registerPlanetAssets,
  type PlanetOwnerId,
} from '../planets';

function countVerts(group: Group): number {
  let n = 0;
  group.traverse((obj) => {
    const mesh = obj as Mesh;
    if (mesh.isMesh && mesh.geometry) {
      n += mesh.geometry.attributes.position.count;
    }
  });
  return n;
}

function getPlanetColorHex(group: Group): number {
  let hex = -1;
  group.traverse((obj) => {
    const m = obj as Mesh;
    if (m.isMesh && m.material) {
      hex = (m.material as MeshStandardMaterial).color.getHex();
    }
  });
  return hex;
}

describe('planet factory — silhouette and budget', () => {
  for (const owner of PLANET_OWNERS) {
    test(`${owner} planet returns a Group under the 1000-vert budget`, () => {
      const group = createPlanet(owner);
      expect(group).toBeInstanceOf(Group);
      const verts = countVerts(group);
      expect(verts).toBeGreaterThan(0);
      expect(verts).toBeLessThan(1000);
    });
  }
});

describe('planet factory — owner tinting', () => {
  test('every owner pair yields a distinct planet color', () => {
    const seen = new Set<number>();
    for (const owner of PLANET_OWNERS) {
      const hex = getPlanetColorHex(createPlanet(owner));
      expect(hex).toBeGreaterThan(0);
      seen.add(hex);
    }
    expect(seen.size).toBe(PLANET_OWNERS.length);
  });

  test('same owner yields the same color across calls', () => {
    const a = getPlanetColorHex(createPlanet('marshalate'));
    const b = getPlanetColorHex(createPlanet('marshalate'));
    expect(a).toBe(b);
  });
});

describe('planet factory — instance independence', () => {
  test('successive calls return distinct Group objects', () => {
    const a = createPlanet('charter');
    const b = createPlanet('charter');
    expect(a).not.toBe(b);
  });

  test('successive calls return distinct geometries (no shared GPU buffers)', () => {
    const aMeshes: Mesh[] = [];
    const bMeshes: Mesh[] = [];
    createPlanet('charter').traverse((o) => {
      if ((o as Mesh).isMesh) aMeshes.push(o as Mesh);
    });
    createPlanet('charter').traverse((o) => {
      if ((o as Mesh).isMesh) bMeshes.push(o as Mesh);
    });
    expect(aMeshes[0].geometry).not.toBe(bMeshes[0].geometry);
  });

  test('all positions are finite (no NaN from band rotation chain)', () => {
    const group = createPlanet('unowned');
    group.traverse((obj) => {
      const m = obj as Mesh;
      if (m.isMesh && m.geometry) {
        const arr = m.geometry.attributes.position.array;
        for (let i = 0; i < arr.length; i++) {
          expect(Number.isFinite(arr[i])).toBe(true);
        }
      }
    });
  });
});

describe('planet registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerPlanetAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers every owner', () => {
    for (const owner of PLANET_OWNERS) {
      expect(hasAsset(planetAssetId(owner))).toBe(true);
    }
  });

  test('registered factory produces a Group on call', () => {
    const factory = getAssetFactory(planetAssetId('charter'));
    expect(factory).toBeDefined();
    expect(factory!()).toBeInstanceOf(Group);
  });

  test('listAssetIds returns the expected planet ids in sorted order', () => {
    const ids = listAssetIds().filter((id) => id.startsWith('planet:'));
    expect(ids).toEqual([...ids].sort());
    expect(ids.length).toBe(PLANET_OWNERS.length);
  });

  test('registerPlanetAssets throws on a second call (duplicate-id contract)', () => {
    expect(() => registerPlanetAssets()).toThrow(/already registered/);
  });

  test('each registered factory tints to its declared owner color', () => {
    for (const owner of PLANET_OWNERS as readonly PlanetOwnerId[]) {
      const factory = getAssetFactory(planetAssetId(owner))!;
      const direct = getPlanetColorHex(createPlanet(owner));
      const fromRegistry = getPlanetColorHex(factory() as Group);
      expect(fromRegistry).toBe(direct);
    }
  });
});
