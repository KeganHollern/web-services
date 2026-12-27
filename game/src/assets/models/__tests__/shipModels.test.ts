import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { SHIP_MODEL_CONFIGS } from '../modelConfig';
import { disposeShipModels, loadModels, modelsReady, preloadShipModels } from '../shipModels';

const net = vi.hoisted(() => ({
  asked: [] as string[],
  broken: new Set<string>(),
  unpackers: 0,
  freed: 0,
}));

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    setDRACOLoader(): void {}
    async loadAsync(file: string): Promise<{ scene: Group }> {
      net.asked.push(file);
      await Promise.resolve();
      if (net.broken.has(file)) throw new Error(`no ${file}`);
      return { scene: new Group().add(new Mesh(new BoxGeometry(), new MeshStandardMaterial())) };
    }
  },
}));
vi.mock('three/examples/jsm/loaders/DRACOLoader.js', () => ({
  DRACOLoader: class {
    constructor() {
      net.unpackers++;
    }
    setDecoderPath(): void {}
    dispose(): void {
      net.freed++;
    }
  },
}));

const filesOf = (set: 'markers' | 'ships'): string[] =>
  SHIP_MODEL_CONFIGS.filter((cfg) => cfg.set === set).map((cfg) => cfg.file);

afterEach(async () => {
  // Leaves no half-used unpacker behind for the next test.
  net.broken.clear();
  await preloadShipModels();
  disposeShipModels();
  net.asked.length = 0;
  net.unpackers = net.freed = 0;
});

describe('loadModels', () => {
  test('the map fetches its markers, a battle its ships, each once', async () => {
    await Promise.all([loadModels('markers'), loadModels('markers')]);
    expect(net.asked.sort()).toEqual(filesOf('markers').sort());
    expect([modelsReady('markers'), modelsReady('ships')]).toEqual([true, false]);
    net.asked.length = 0;
    await loadModels('ships');
    expect(net.asked.sort()).toEqual(filesOf('ships').sort());
    expect(modelsReady('ships')).toBe(true);
    // One unpacker for both, freed when the last model is there.
    expect([net.unpackers, net.freed]).toEqual([1, 1]);
  });

  test('says so when a model is missing, and fetches only that one the next time', async () => {
    const missing = filesOf('ships')[2]!;
    net.broken.add(missing);
    await expect(loadModels('ships')).rejects.toThrow(missing);
    expect(modelsReady('ships')).toBe(false);
    net.broken.clear();
    net.asked.length = 0;
    await loadModels('ships');
    expect(net.asked).toEqual([missing]);
    expect(modelsReady('ships')).toBe(true);
    // The first unpacker may be the one that failed.
    expect(net.unpackers).toBe(2);
  });
});

describe('preloadShipModels', () => {
  test('settles with the simple shapes when a model is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    net.broken.add(filesOf('markers')[0]!);
    await preloadShipModels();
    expect([modelsReady('markers'), modelsReady('ships')]).toEqual([true, true]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
