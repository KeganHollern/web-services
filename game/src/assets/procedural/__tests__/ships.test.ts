import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Group, Mesh, MeshStandardMaterial } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
  listAssetIds,
} from '../../registry';
import {
  createCruiserShip,
  createDestroyerShip,
  createFrigateShip,
  registerShipAssets,
  SHIP_FACTIONS,
  SHIP_TIERS,
  shipAssetId,
  type FactionId,
  type ShipTier,
} from '../ships';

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

function getHullColorHex(group: Group): number {
  // Hull mesh is the first Mesh child by construction (engine mesh, if any,
  // comes second). Disambiguating by material type would also work, but
  // first-mesh-is-hull is a structural invariant of the factory.
  const meshes: Mesh[] = [];
  group.traverse((obj) => {
    if ((obj as Mesh).isMesh) meshes.push(obj as Mesh);
  });
  const hullMat = meshes[0].material as MeshStandardMaterial;
  return hullMat.color.getHex();
}

const FACTORIES: Record<ShipTier, (f: FactionId) => Group> = {
  frigate: createFrigateShip,
  cruiser: createCruiserShip,
  destroyer: createDestroyerShip,
};

const VERT_BUDGETS: Record<ShipTier, number> = {
  frigate: 500,
  cruiser: 1500,
  destroyer: 3000,
};

describe('ship factories — silhouette and budget', () => {
  for (const tier of SHIP_TIERS) {
    for (const faction of SHIP_FACTIONS) {
      test(`${faction} ${tier} returns a Group under the ${VERT_BUDGETS[tier]}-vert budget`, () => {
        const group = FACTORIES[tier](faction);
        expect(group).toBeInstanceOf(Group);
        const verts = countVerts(group);
        expect(verts).toBeGreaterThan(0);
        expect(verts).toBeLessThan(VERT_BUDGETS[tier]);
      });
    }
  }

  test('vertex counts grow monotonically with tier (silhouette gains complexity)', () => {
    const f = countVerts(createFrigateShip('charter'));
    const c = countVerts(createCruiserShip('charter'));
    const d = countVerts(createDestroyerShip('charter'));
    expect(c).toBeGreaterThan(f);
    expect(d).toBeGreaterThan(c);
  });
});

describe('ship factories — faction tinting', () => {
  for (const tier of SHIP_TIERS) {
    test(`${tier} hull material color differs between charter and marshalate`, () => {
      const charterHull = getHullColorHex(FACTORIES[tier]('charter'));
      const marshalateHull = getHullColorHex(FACTORIES[tier]('marshalate'));
      expect(charterHull).not.toBe(marshalateHull);
    });
  }

  test('same (tier, faction) pair yields the same hull color across calls', () => {
    const a = getHullColorHex(createCruiserShip('charter'));
    const b = getHullColorHex(createCruiserShip('charter'));
    expect(a).toBe(b);
  });

  test('hull pieces in one ship share a single material instance', () => {
    // One tinted material per (tier × faction): every hull piece in a built
    // ship references the same MeshStandardMaterial object, not a fresh
    // instance per piece. This makes a future material swap (damage states,
    // cloaking) one assignment per ship.
    const ship = createCruiserShip('marshalate');
    const materials = new Set<unknown>();
    ship.traverse((obj) => {
      const m = obj as Mesh;
      if (m.isMesh && m.material) materials.add(m.material);
    });
    // Hull material + engine material = exactly two unique materials.
    expect(materials.size).toBe(2);
  });
});

describe('ship factories — instance independence', () => {
  test('successive calls return distinct Group objects', () => {
    const a = createFrigateShip('charter');
    const b = createFrigateShip('charter');
    expect(a).not.toBe(b);
  });

  test('successive calls return distinct geometries (no shared GPU buffers)', () => {
    const a = createDestroyerShip('marshalate');
    const b = createDestroyerShip('marshalate');
    const aMeshes: Mesh[] = [];
    const bMeshes: Mesh[] = [];
    a.traverse((o) => {
      if ((o as Mesh).isMesh) aMeshes.push(o as Mesh);
    });
    b.traverse((o) => {
      if ((o as Mesh).isMesh) bMeshes.push(o as Mesh);
    });
    expect(aMeshes[0].geometry).not.toBe(bMeshes[0].geometry);
  });

  test('all hull positions are finite (no NaN from rotation/translation chains)', () => {
    const group = createDestroyerShip('charter');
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

describe('ship registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerShipAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers every (tier × faction) combination', () => {
    for (const tier of SHIP_TIERS) {
      for (const faction of SHIP_FACTIONS) {
        expect(hasAsset(shipAssetId(tier, faction))).toBe(true);
      }
    }
  });

  test('registered factory produces a Group on call', () => {
    const factory = getAssetFactory(shipAssetId('cruiser', 'charter'));
    expect(factory).toBeDefined();
    expect(factory!()).toBeInstanceOf(Group);
  });

  test('listAssetIds returns the expected ship ids in sorted order', () => {
    const ids = listAssetIds().filter((id) => id.startsWith('ship:'));
    expect(ids).toEqual([...ids].sort());
    expect(ids.length).toBe(SHIP_TIERS.length * SHIP_FACTIONS.length);
  });

  test('registerShipAssets throws on a second call (duplicate-id contract)', () => {
    expect(() => registerShipAssets()).toThrow(/already registered/);
  });
});
