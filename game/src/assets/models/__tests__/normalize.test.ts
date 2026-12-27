import { describe, expect, test } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, SphereGeometry } from 'three';
import { disposeObject3D } from '../../dispose';
import { flattenModel } from '../normalize';

describe('compressed ship normal reconstruction', () => {
  test('smooths a curved hull without expanding it into a triangle list', () => {
    const sphere = new SphereGeometry(4, 16, 12);
    sphere.deleteAttribute('normal');
    const root = new Group();
    root.add(new Mesh(sphere, new MeshStandardMaterial()));
    const flattened = flattenModel(root);
    const geometry = (flattened.children[0] as Mesh).geometry;
    const positions = geometry.getAttribute('position');
    const normals = geometry.getAttribute('normal');
    expect(geometry.index).not.toBeNull();
    expect(positions.count).toBeLessThan(geometry.index!.count);
    for (let i = 0; i < normals.count; i++) {
      const dot =
        (positions.getX(i) * normals.getX(i) +
          positions.getY(i) * normals.getY(i) +
          positions.getZ(i) * normals.getZ(i)) /
        4;
      expect(dot).toBeGreaterThan(0.95);
    }
    disposeObject3D(flattened);
    disposeObject3D(root);
  });

  test('preserves hard armour corners and leaves source materials untouched', () => {
    const geometry = new BoxGeometry(2, 2, 2);
    geometry.deleteAttribute('normal');
    const material = new MeshStandardMaterial({ flatShading: true });
    const root = new Mesh(geometry, material);
    const flattened = flattenModel(root);
    const mesh = flattened.children[0] as Mesh;
    expect(mesh.material).not.toBe(material);
    expect(material.flatShading).toBe(true);
    expect((mesh.material as MeshStandardMaterial).flatShading).toBe(false);
    const normals = mesh.geometry.getAttribute('normal');
    for (let i = 0; i < normals.count; i++) {
      expect(
        Math.max(Math.abs(normals.getX(i)), Math.abs(normals.getY(i)), Math.abs(normals.getZ(i))),
      ).toBeCloseTo(1);
    }
    expect(geometry.hasAttribute('normal')).toBe(false);
    disposeObject3D(flattened);
    disposeObject3D(root);
  });
});
