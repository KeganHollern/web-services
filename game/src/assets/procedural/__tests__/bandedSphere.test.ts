import { describe, expect, test } from 'vitest';
import { bandedSphere } from '../bandedSphere';

describe('bandedSphere', () => {
  test('returns a non-empty BufferGeometry with finite positions', () => {
    const geo = bandedSphere();
    const arr = geo.attributes.position.array;
    expect(arr.length).toBeGreaterThan(0);
    for (let i = 0; i < arr.length; i++) {
      expect(Number.isFinite(arr[i])).toBe(true);
    }
    geo.dispose();
  });

  test('vertex count is in the expected range for default opts', () => {
    // SphereGeometry(1, 24, 16) ≈ 425 verts; each torus band adds (radial+1)*(tubular+1)
    // = 7 * 25 = 175 verts. Default bandCount = 3 → ~950 verts.
    const geo = bandedSphere();
    const n = geo.attributes.position.count;
    expect(n).toBeGreaterThan(800);
    expect(n).toBeLessThan(1200);
    geo.dispose();
  });

  test('bandCount = 0 reduces to a bare sphere with strictly fewer verts', () => {
    const bare = bandedSphere({ bandCount: 0 });
    const ringed = bandedSphere({ bandCount: 4 });
    expect(ringed.attributes.position.count).toBeGreaterThan(bare.attributes.position.count);
    bare.dispose();
    ringed.dispose();
  });

  test('higher bandCount monotonically increases vertex count', () => {
    const counts = [1, 2, 5].map((bandCount) => {
      const g = bandedSphere({ bandCount });
      const c = g.attributes.position.count;
      g.dispose();
      return c;
    });
    expect(counts[0]).toBeLessThan(counts[1]);
    expect(counts[1]).toBeLessThan(counts[2]);
  });

  test('respects radius via bounding-sphere check', () => {
    const geo = bandedSphere({ radius: 3, bandCount: 0 });
    geo.computeBoundingSphere();
    expect(geo.boundingSphere!.radius).toBeCloseTo(3);
    geo.dispose();
  });
});
