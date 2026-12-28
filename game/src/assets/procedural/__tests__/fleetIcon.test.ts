import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Group, Mesh, MeshStandardMaterial } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
} from '../../registry';
import {
  createFleetIcon,
  fleetIconAssetId,
  registerFleetIconAssets,
} from '../fleetIcon';
import { SHIP_FACTIONS } from '../ships';

function countVerts(group: Group): number {
  let n = 0;
  group.traverse((obj) => {
    const m = obj as Mesh;
    if (m.isMesh && m.geometry) {
      n += m.geometry.attributes.position.count;
    }
  });
  return n;
}

function getIconColorHex(group: Group): number {
  let hex = -1;
  group.traverse((obj) => {
    const m = obj as Mesh;
    if (m.isMesh && m.material) {
      hex = (m.material as MeshStandardMaterial).color.getHex();
    }
  });
  return hex;
}

describe('fleet icon factory', () => {
  for (const faction of SHIP_FACTIONS) {
    test(`${faction} icon returns a Group under the 100-vert budget`, () => {
      const group = createFleetIcon(faction);
      expect(group).toBeInstanceOf(Group);
      const verts = countVerts(group);
      expect(verts).toBeGreaterThan(0);
      expect(verts).toBeLessThan(100);
    });
  }

  test('faction tinting yields distinct icon colors', () => {
    const charter = getIconColorHex(createFleetIcon('charter'));
    const marshalate = getIconColorHex(createFleetIcon('marshalate'));
    expect(charter).not.toBe(marshalate);
  });

  test('successive calls return distinct Groups', () => {
    const a = createFleetIcon('charter');
    const b = createFleetIcon('charter');
    expect(a).not.toBe(b);
  });
});

describe('fleet icon registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerFleetIconAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers every faction', () => {
    for (const faction of SHIP_FACTIONS) {
      expect(hasAsset(fleetIconAssetId(faction))).toBe(true);
    }
  });

  test('registered factory produces a Group', () => {
    const factory = getAssetFactory(fleetIconAssetId('marshalate'));
    expect(factory).toBeDefined();
    expect(factory!()).toBeInstanceOf(Group);
  });

  test('registerFleetIconAssets throws on a second call', () => {
    expect(() => registerFleetIconAssets()).toThrow(/already registered/);
  });
});
