import { afterEach, describe, expect, test } from 'vitest';
import { Group } from 'three';
import {
  assetRegistry,
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
  listAssetIds,
  registerAsset,
} from '../registry';

afterEach(() => {
  clearAssetRegistry();
});

describe('asset registry', () => {
  test('register / get round-trips a factory and produces a fresh instance per call', () => {
    let calls = 0;
    registerAsset('test:fake-ship', () => {
      calls++;
      return new Group();
    });

    const factory = getAssetFactory('test:fake-ship');
    expect(factory).toBeDefined();

    const a = factory!();
    const b = factory!();
    expect(a).toBeInstanceOf(Group);
    expect(b).toBeInstanceOf(Group);
    expect(a).not.toBe(b); // factories never cache
    expect(calls).toBe(2);
  });

  test('duplicate registration throws so silent overwrites can never happen at module load', () => {
    registerAsset('test:dupe', () => new Group());
    expect(() => registerAsset('test:dupe', () => new Group())).toThrow(/already registered/);
  });

  test('hasAsset and getAssetFactory both reflect registration state', () => {
    expect(hasAsset('test:absent')).toBe(false);
    expect(getAssetFactory('test:absent')).toBeUndefined();

    registerAsset('test:present', () => new Group());
    expect(hasAsset('test:present')).toBe(true);
    expect(getAssetFactory('test:present')).toBeDefined();
  });

  test('listAssetIds returns sorted ids regardless of registration order', () => {
    registerAsset('z-asset', () => new Group());
    registerAsset('a-asset', () => new Group());
    registerAsset('m-asset', () => new Group());
    expect(listAssetIds()).toEqual(['a-asset', 'm-asset', 'z-asset']);
  });

  test('exported assetRegistry Map mirrors the live state', () => {
    registerAsset('test:visible', () => new Group());
    expect(assetRegistry.has('test:visible')).toBe(true);
    expect(assetRegistry.size).toBe(1);
  });

  test('clearAssetRegistry empties the registry', () => {
    registerAsset('test:will-clear', () => new Group());
    clearAssetRegistry();
    expect(listAssetIds()).toEqual([]);
    expect(hasAsset('test:will-clear')).toBe(false);
  });
});
