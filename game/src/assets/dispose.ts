// Recursive dispose for any Object3D subtree. Three.js does not free GPU-side
// geometry/material/texture memory on its own — the renderer listens for the
// 'dispose' event each resource emits, and only then drops the underlying
// WebGL handles. Every scene teardown path must dispose what it created.

import { Texture, type BufferGeometry, type Material, type Object3D } from 'three';

type Disposable = { dispose(): void };
type ObjectWithResources = Object3D & {
  geometry?: BufferGeometry | null;
  material?: Material | Material[] | null;
};

export function disposeObject3D(
  root: Object3D,
  { textures = false }: { textures?: boolean } = {},
): void {
  const disposed = new Set<Disposable>();
  const disposeOne = (resource: Disposable | null | undefined): void => {
    if (resource == null || disposed.has(resource)) return;
    disposed.add(resource);
    resource.dispose();
  };
  const disposeMaterial = (material: Material): void => {
    // Texture ownership is explicit: loader clones can share textures with
    // live source models. Per-world procedural maps have one scene owner.
    if (textures) {
      for (const value of Object.values(material)) {
        if (value instanceof Texture) disposeOne(value);
      }
    }
    disposeOne(material);
  };
  root.traverse((obj) => {
    const o = obj as ObjectWithResources;
    disposeOne(o.geometry);
    if (Array.isArray(o.material)) {
      for (const m of o.material) disposeMaterial(m);
    } else if (o.material) {
      disposeMaterial(o.material);
    }
  });
}
