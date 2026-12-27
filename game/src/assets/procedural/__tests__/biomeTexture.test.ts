import { describe, expect, test } from 'vitest';
import { NoColorSpace, SRGBColorSpace } from 'three';
import { createBiomeMaps, type BiomeMaps } from '../biomeTexture';

function dispose(maps: BiomeMaps): void {
  Object.values(maps).forEach((map) => map?.dispose());
}

describe('biome surface maps', () => {
  test('reproduces each world from its seed, with independent texture ownership', () => {
    const first = createBiomeMaps('forest', 'ashgrove');
    const second = createBiomeMaps('forest', 'ashgrove');
    const other = createBiomeMaps('forest', 'comfrey');
    expect(first.albedo).not.toBe(second.albedo);
    expect(first.albedo.image.data).toEqual(second.albedo.image.data);
    expect(first.albedo.image.data).not.toEqual(other.albedo.image.data);
    expect(first.albedo.colorSpace).toBe(SRGBColorSpace);
    expect(first.surface.colorSpace).toBe(NoColorSpace);
    expect(first.clouds).not.toBeNull();
    expect(first.emission).toBeNull();
    dispose(first);
    dispose(second);
    dispose(other);
  });

  test('limits emission to volcanic/city worlds and clouds to wet worlds', () => {
    const lava = createBiomeMaps('lava', 'solfatara');
    const barren = createBiomeMaps('barren', 'moon');
    expect(lava.emission).not.toBeNull();
    expect(lava.clouds).toBeNull();
    expect(barren.emission).toBeNull();
    expect(barren.clouds).toBeNull();
    const data = lava.emission!.image.data!;
    let dark = 0;
    let bright = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 0) dark++;
      if (data[i]! > 100) bright++;
    }
    expect(dark).toBeGreaterThan(bright);
    expect(bright).toBeGreaterThan(0);
    dispose(lava);
    dispose(barren);
  });
});
