import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Color, Group, type Mesh, type ShaderMaterial } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
} from '../../registry';
import {
  createProjectileBolt,
  projectileAssetId,
  registerProjectileAssets,
} from '../projectiles';
import { SHIP_FACTIONS } from '../ships';

/** All colors of a shot, in one string. */
function getBoltColors(group: Group): string {
  let colors = '';
  group.traverse((obj) => {
    const m = obj as Mesh;
    if (!m.isMesh) return;
    for (const { value } of Object.values((m.material as ShaderMaterial).uniforms))
      if ((value as Color | null)?.isColor) colors += (value as Color).getHexString() + ' ';
  });
  return colors;
}

describe('projectile bolt factory', () => {
  test('returns a Group with at least one Mesh', () => {
    const bolt = createProjectileBolt('charter');
    expect(bolt).toBeInstanceOf(Group);
    let meshCount = 0;
    bolt.traverse((o) => {
      if ((o as Mesh).isMesh) meshCount++;
    });
    expect(meshCount).toBeGreaterThan(0);
  });

  test('faction tinting yields distinct bolt colors', () => {
    const charter = getBoltColors(createProjectileBolt('charter'));
    const marshalate = getBoltColors(createProjectileBolt('marshalate'));
    expect(charter).not.toBe('');
    expect(charter).not.toBe(marshalate);
  });

  test('successive calls return distinct Groups', () => {
    const a = createProjectileBolt('charter');
    const b = createProjectileBolt('charter');
    expect(a).not.toBe(b);
  });
});

describe('projectile registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerProjectileAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers every faction', () => {
    for (const faction of SHIP_FACTIONS) {
      expect(hasAsset(projectileAssetId(faction))).toBe(true);
    }
  });

  test('registered factory produces a Group', () => {
    const factory = getAssetFactory(projectileAssetId('marshalate'));
    expect(factory).toBeDefined();
    expect(factory!()).toBeInstanceOf(Group);
  });
});
