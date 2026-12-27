import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Group, Mesh, Points } from 'three';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
} from '../../registry';
import {
  createStarfield,
  registerStarfieldAssets,
  STARFIELD_ASSET_ID,
} from '../starfield';

describe('starfield factory', () => {
  test('returns a Group containing a backdrop Mesh and a Points cloud', () => {
    const group = createStarfield();
    expect(group).toBeInstanceOf(Group);

    let meshCount = 0;
    let pointsCount = 0;
    group.traverse((obj) => {
      if ((obj as Points).isPoints) pointsCount++;
      else if ((obj as Mesh).isMesh) meshCount++;
    });
    expect(meshCount).toBe(1);
    expect(pointsCount).toBe(1);
  });

  test('star count and seed are honored deterministically', () => {
    const a = createStarfield({ starCount: 200, seed: 42 });
    const b = createStarfield({ starCount: 200, seed: 42 });

    function getPositions(g: Group): Float32Array {
      let arr: Float32Array | null = null;
      g.traverse((obj) => {
        if ((obj as Points).isPoints) {
          arr = (obj as Points).geometry.attributes.position.array as Float32Array;
        }
      });
      if (!arr) throw new Error('no points found');
      return arr;
    }

    const pa = getPositions(a);
    const pb = getPositions(b);
    expect(pa.length).toBe(200 * 3);
    expect(pb.length).toBe(200 * 3);
    for (let i = 0; i < pa.length; i++) {
      expect(pa[i]).toBe(pb[i]);
    }
  });

  test('different seeds produce different starfields', () => {
    const a = createStarfield({ starCount: 100, seed: 1 });
    const b = createStarfield({ starCount: 100, seed: 2 });

    function firstPos(g: Group): number {
      let v = NaN;
      g.traverse((obj) => {
        if ((obj as Points).isPoints) {
          v = (obj as Points).geometry.attributes.position.array[0] as number;
        }
      });
      return v;
    }
    expect(firstPos(a)).not.toBe(firstPos(b));
  });

  test('all star positions are finite', () => {
    const group = createStarfield({ starCount: 64, seed: 99 });
    group.traverse((obj) => {
      if ((obj as Points).isPoints) {
        const arr = (obj as Points).geometry.attributes.position.array;
        for (let i = 0; i < arr.length; i++) {
          expect(Number.isFinite(arr[i])).toBe(true);
        }
      }
    });
  });

  test('backdrop and points use renderOrder < 0 to draw behind everything', () => {
    const group = createStarfield();
    group.traverse((obj) => {
      if ((obj as Mesh).isMesh || (obj as Points).isPoints) {
        expect(obj.renderOrder).toBeLessThan(0);
      }
    });
  });

  test('successive calls return distinct Groups', () => {
    const a = createStarfield();
    const b = createStarfield();
    expect(a).not.toBe(b);
  });
});

describe('starfield registry wiring', () => {
  beforeEach(() => {
    clearAssetRegistry();
    registerStarfieldAssets();
  });
  afterEach(() => {
    clearAssetRegistry();
  });

  test('registers the default starfield id', () => {
    expect(hasAsset(STARFIELD_ASSET_ID)).toBe(true);
  });

  test('registered factory produces a Group on call', () => {
    const factory = getAssetFactory(STARFIELD_ASSET_ID);
    expect(factory).toBeDefined();
    expect(factory!()).toBeInstanceOf(Group);
  });

  test('registerStarfieldAssets throws on a second call', () => {
    expect(() => registerStarfieldAssets()).toThrow(/already registered/);
  });
});
