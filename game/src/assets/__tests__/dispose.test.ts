import { describe, expect, test } from 'vitest';
import {
  BoxGeometry,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshStandardMaterial,
  SphereGeometry,
  Texture,
} from 'three';
import { disposeObject3D } from '../dispose';

// Three's BufferGeometry / Material both extend EventDispatcher and emit
// 'dispose' on .dispose(). Listening for that event is the most direct way
// to verify a recursive dispose visited every owned resource.
describe('disposeObject3D', () => {
  test('disposes geometry and material on every Mesh in the subtree', () => {
    const seen: string[] = [];

    const geoA = new BoxGeometry(1, 1, 1);
    const matA = new MeshStandardMaterial();
    const meshA = new Mesh(geoA, matA);
    geoA.addEventListener('dispose', () => seen.push('geoA'));
    matA.addEventListener('dispose', () => seen.push('matA'));

    const geoB = new SphereGeometry(0.5, 8, 6);
    const matB = new MeshStandardMaterial();
    const meshB = new Mesh(geoB, matB);
    geoB.addEventListener('dispose', () => seen.push('geoB'));
    matB.addEventListener('dispose', () => seen.push('matB'));

    const root = new Group();
    const child = new Group();
    root.add(meshA);
    root.add(child);
    child.add(meshB);

    disposeObject3D(root);

    expect(seen.sort()).toEqual(['geoA', 'geoB', 'matA', 'matB']);
  });

  test('handles Mesh whose material is an array', () => {
    const seen: string[] = [];

    const geo = new BoxGeometry(1, 1, 1);
    const m1 = new MeshStandardMaterial();
    const m2 = new MeshStandardMaterial();
    const mesh = new Mesh(geo, [m1, m2]);
    geo.addEventListener('dispose', () => seen.push('geo'));
    m1.addEventListener('dispose', () => seen.push('m1'));
    m2.addEventListener('dispose', () => seen.push('m2'));

    disposeObject3D(mesh);
    expect(seen.sort()).toEqual(['geo', 'm1', 'm2']);
  });

  test('also disposes Line geometry/material (anything with .geometry+.material)', () => {
    const seen: string[] = [];

    const geo = new BoxGeometry(1, 1, 1);
    const mat = new LineBasicMaterial();
    const line = new Line(geo, mat);
    geo.addEventListener('dispose', () => seen.push('geo'));
    mat.addEventListener('dispose', () => seen.push('mat'));

    disposeObject3D(line);
    expect(seen.sort()).toEqual(['geo', 'mat']);
  });

  test('no-op on a bare Group with no resources', () => {
    expect(() => disposeObject3D(new Group())).not.toThrow();
  });

  test('disposes owned textures once even when relief and roughness share a map', () => {
    const map = new Texture();
    let disposals = 0;
    map.addEventListener('dispose', () => disposals++);
    const material = new MeshStandardMaterial({ bumpMap: map, roughnessMap: map });
    const mesh = new Mesh(new BoxGeometry(), material);
    disposeObject3D(mesh, { textures: true });
    expect(disposals).toBe(1);
  });

  test('keeps shared loader textures alive unless ownership is explicit', () => {
    const map = new Texture();
    let disposals = 0;
    map.addEventListener('dispose', () => disposals++);
    disposeObject3D(new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map })));
    expect(disposals).toBe(0);
    map.dispose();
  });
});
