import { describe, expect, test } from 'vitest';
import { panelledBox } from '../panelledBox';

describe('panelledBox', () => {
  test('vertex count matches BoxGeometry segment math: 6 * (panels+1)^2', () => {
    const geo = panelledBox({ panels: 2 });
    expect(geo.attributes.position.count).toBe(6 * 3 * 3);
    geo.dispose();
  });

  test('higher panel count produces more vertices', () => {
    const lo = panelledBox({ panels: 1 });
    const hi = panelledBox({ panels: 4 });
    expect(hi.attributes.position.count).toBeGreaterThan(lo.attributes.position.count);
    lo.dispose();
    hi.dispose();
  });

  test('positions are finite', () => {
    const geo = panelledBox();
    const arr = geo.attributes.position.array;
    for (let i = 0; i < arr.length; i++) {
      expect(Number.isFinite(arr[i])).toBe(true);
    }
    geo.dispose();
  });

  test('respects width/height/depth', () => {
    const geo = panelledBox({ width: 4, height: 2, depth: 6 });
    geo.computeBoundingBox();
    const bb = geo.boundingBox!;
    expect(bb.max.x - bb.min.x).toBeCloseTo(4);
    expect(bb.max.y - bb.min.y).toBeCloseTo(2);
    expect(bb.max.z - bb.min.z).toBeCloseTo(6);
    geo.dispose();
  });
});
