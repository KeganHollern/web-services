// render/loader.ts: per-id cache + disposeAll release.
//
// The loader wraps the asset registry with a shared-instance cache: repeated
// loadShip/loadIcon calls with the same id MUST return the same Group
// reference (otherwise instancedShip.ts would build duplicate
// geometry+material per pool, defeating the InstancedMesh layout). disposeAll
// MUST then release every cached Group's geometry+material — verified here
// via Three.js's 'dispose' EventDispatcher hook (same approach the
// assets/dispose tests use).

import { afterEach, describe, expect, test } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';

import { clearAssetRegistry, registerAsset } from '@assets/registry';

import {
  disposeAll,
  getLoaderCacheSize,
  hasLoaderCacheEntry,
  loadIcon,
  loadShip,
  loadShipSync,
} from '../loader';

afterEach(() => {
  // Always dispose first — clearing the registry doesn't dispose cached
  // assets, and a cached reference here would survive the registry clear.
  disposeAll();
  clearAssetRegistry();
});

function makeFakeShipGroup(): Group {
  const g = new Group();
  g.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
  return g;
}

describe('render/loader', () => {
  test('loadShip caches per id — second call returns the same Group reference', async () => {
    let factoryCalls = 0;
    registerAsset('ship:cruiser:charter', () => {
      factoryCalls++;
      return makeFakeShipGroup();
    });

    const a = await loadShip('ship:cruiser:charter');
    const b = await loadShip('ship:cruiser:charter');

    expect(a).toBe(b);
    expect(factoryCalls).toBe(1);
    expect(hasLoaderCacheEntry('ship:cruiser:charter')).toBe(true);
    expect(getLoaderCacheSize()).toBe(1);
  });

  test('loadShipSync returns the same instance as loadShip', async () => {
    registerAsset('ship:frigate:marshalate', () => makeFakeShipGroup());

    const sync1 = loadShipSync('ship:frigate:marshalate');
    const sync2 = loadShipSync('ship:frigate:marshalate');
    const asyncOne = await loadShip('ship:frigate:marshalate');

    expect(sync1).toBe(sync2);
    expect(sync1).toBe(asyncOne);
  });

  test('loadIcon caches per id and returns the registered Group', async () => {
    let calls = 0;
    registerAsset('fleetIcon:charter', () => {
      calls++;
      return makeFakeShipGroup();
    });

    const a = await loadIcon('fleetIcon:charter');
    const b = await loadIcon('fleetIcon:charter');
    expect(a).toBe(b);
    expect(calls).toBe(1);
  });

  test('different ids resolve to independent cached Groups', async () => {
    registerAsset('ship:frigate:charter', () => makeFakeShipGroup());
    registerAsset('ship:frigate:marshalate', () => makeFakeShipGroup());

    const e = await loadShip('ship:frigate:charter');
    const r = await loadShip('ship:frigate:marshalate');
    expect(e).not.toBe(r);
    expect(getLoaderCacheSize()).toBe(2);
  });

  test('loadShip rejects on an unregistered id (no silent fallback)', async () => {
    await expect(loadShip('ship:nope:nobody')).rejects.toThrow(/not registered/);
  });

  test('loadShip rejects if the registered asset is a Texture', async () => {
    registerAsset('weird:texture', () => new Texture());
    await expect(loadShip('weird:texture')).rejects.toThrow(/not a Group/);
  });

  test('loadIcon rejects if the registered asset is a Texture (icons are Groups in v1)', async () => {
    // Icons are procedural Groups. A Texture is an error, and this pins
    // it.
    registerAsset('fleetIcon:tex', () => new Texture());
    await expect(loadIcon('fleetIcon:tex')).rejects.toThrow(/not a Group/);
  });

  test("disposeAll releases every cached Group's geometry and material", async () => {
    const seen: string[] = [];

    registerAsset('ship:a:charter', () => {
      const g = new Group();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial();
      geo.addEventListener('dispose', () => seen.push('a:geo'));
      mat.addEventListener('dispose', () => seen.push('a:mat'));
      g.add(new Mesh(geo, mat));
      return g;
    });
    registerAsset('ship:b:marshalate', () => {
      const g = new Group();
      const geo = new BoxGeometry(2, 2, 2);
      const mat = new MeshStandardMaterial();
      geo.addEventListener('dispose', () => seen.push('b:geo'));
      mat.addEventListener('dispose', () => seen.push('b:mat'));
      g.add(new Mesh(geo, mat));
      return g;
    });

    await loadShip('ship:a:charter');
    await loadShip('ship:b:marshalate');

    expect(getLoaderCacheSize()).toBe(2);
    disposeAll();

    expect(seen.sort()).toEqual(['a:geo', 'a:mat', 'b:geo', 'b:mat']);
    expect(getLoaderCacheSize()).toBe(0);
    expect(hasLoaderCacheEntry('ship:a:charter')).toBe(false);
  });

  test('disposeAll is safe to call on an empty cache', () => {
    expect(() => disposeAll()).not.toThrow();
    expect(getLoaderCacheSize()).toBe(0);
  });
});
