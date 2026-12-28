import { describe, expect, test } from 'vitest';
import { greebledCone } from '../greebledCone';

function assertNoNaN(geo: ReturnType<typeof greebledCone>): void {
  const arr = geo.attributes.position.array;
  for (let i = 0; i < arr.length; i++) {
    expect(Number.isFinite(arr[i])).toBe(true);
  }
}

describe('greebledCone', () => {
  test('returns a non-empty BufferGeometry with finite positions', () => {
    const geo = greebledCone();
    expect(geo.attributes.position.count).toBeGreaterThan(0);
    assertNoNaN(geo);
    geo.dispose();
  });

  test('vertex count is in the expected range for the default opts', () => {
    // ConeGeometry(0.4, 2, 12) ≈ 51 verts; each greeble box adds 24 verts.
    // Default greebleCount = 8 → ~243 verts. Range is wide enough to absorb
    // a Three.js minor-version change in cone tessellation.
    const geo = greebledCone();
    const n = geo.attributes.position.count;
    expect(n).toBeGreaterThan(150);
    expect(n).toBeLessThan(500);
    geo.dispose();
  });

  test('greebleCount = 0 collapses to a bare cone with strictly fewer verts', () => {
    const bare = greebledCone({ greebleCount: 0 });
    const dressed = greebledCone({ greebleCount: 8 });
    expect(dressed.attributes.position.count).toBeGreaterThan(bare.attributes.position.count);
    bare.dispose();
    dressed.dispose();
  });

  test('same seed produces identical position arrays', () => {
    const a = greebledCone({ seed: 42 });
    const b = greebledCone({ seed: 42 });
    expect(Array.from(a.attributes.position.array)).toEqual(
      Array.from(b.attributes.position.array),
    );
    a.dispose();
    b.dispose();
  });

  test('different seeds produce different greeble layouts', () => {
    const a = greebledCone({ seed: 1, greebleCount: 8 });
    const b = greebledCone({ seed: 2, greebleCount: 8 });
    expect(Array.from(a.attributes.position.array)).not.toEqual(
      Array.from(b.attributes.position.array),
    );
    a.dispose();
    b.dispose();
  });
});
