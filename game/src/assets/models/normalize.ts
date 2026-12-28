// GLB → instancer-ready flattening. The InstancedMesh ship renderer
// (src/render/instancedShip.ts) consumes a Group by walking its Meshes and
// using ONLY each mesh's geometry + material — a mesh's own local/world
// transform is ignored, and the per-entity instance matrix supplies
// position/heading/scale. A raw GLTF scene is a nested hierarchy of
// transformed nodes, so we must collapse it: bake every mesh's world matrix
// into a cloned geometry and emit a flat Group of identity-transform Meshes.
//
// We additionally MERGE geometries that share a material so each variant
// collapses to one InstancedMesh per unique material (one draw call per
// material per frame), mirroring the "merge per material" discipline the
// procedural ships use (src/assets/procedural/ships.ts). Without this a
// many-submesh model would spawn one InstancedMesh per submesh.
//
// No rotation / recenter / scale: the models are authored at correct scale,
// facing -Z, centered. The flatten preserves authored transforms exactly.
//
// Compressed ships omit normals. Reconstruct angle-limited normals once on
// load: curved hulls shade smoothly while wing and armour edges remain crisp.
// Re-indexing retains the memory benefits of the InstancedMesh path. Authored
// normals, when present, are preserved. Materials are cloned per source so
// faction tuning never changes another model slot or the raw GLTF scene.
//
// Determinism: render-only module, excluded from the sim hash.

import { type BufferGeometry, Group, type Material, Mesh, type Object3D } from 'three';
import {
  mergeGeometries,
  mergeVertices,
  toCreasedNormals,
} from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export type FlattenModelOpts = {
  /** Opt into the old fully faceted style. Default false: retain hard edges. */
  faceted?: boolean;
};

type BakedEntry = { geo: BufferGeometry; material: Material | Material[] };

function isMesh(obj: Object3D): obj is Mesh {
  return (obj as Mesh).isMesh === true;
}

// Bake a mesh's world transform into a clone of its geometry. applyMatrix4
// transforms position + normal attributes, so the cloned geometry sits where
// the node hierarchy placed the original — but at identity transform.
function bakeMeshGeometry(mesh: Mesh): BufferGeometry {
  mesh.updateWorldMatrix(true, false);
  const geo = mesh.geometry.clone();
  geo.applyMatrix4(mesh.matrixWorld);
  return geo;
}

// Enable faceted shading on a material (or array). `flatShading` only exists
// on lit materials (MeshStandardMaterial etc.); the property assignment is a
// harmless no-op on materials that lack it. needsUpdate recompiles the shader.
function applyFaceted(material: Material | Material[], faceted: boolean): void {
  const mats = Array.isArray(material) ? material : [material];
  for (const m of mats) {
    const lit = m as Material & { flatShading?: boolean };
    if ('flatShading' in lit) {
      lit.flatShading = faceted;
      lit.needsUpdate = true;
    }
  }
}

export function flattenModel(srcScene: Object3D, opts: FlattenModelOpts = {}): Group {
  const faceted = opts.faceted ?? false;
  // Clone so we never mutate the cached raw GLTF scene (a model file may back
  // more than one asset slot — a destroyer is usually its side's fleet icon too).
  const root = srcScene.clone(true);
  root.updateMatrixWorld(true);

  // Single-material meshes are mergeable by material identity; multi-material
  // meshes (geometry groups + Material[]) are kept as standalone meshes since
  // merging across group layouts is fragile.
  const byMaterial = new Map<Material, BufferGeometry[]>();
  const standalone: BakedEntry[] = [];
  const materialClones = new Map<Material, Material>();
  const cloneMaterial = (source: Material): Material => {
    let clone = materialClones.get(source);
    if (!clone) {
      clone = source.clone();
      materialClones.set(source, clone);
    }
    return clone;
  };

  root.traverse((obj) => {
    if (!isMesh(obj)) return;
    const baked = bakeMeshGeometry(obj);
    const mat = Array.isArray(obj.material)
      ? obj.material.map(cloneMaterial)
      : cloneMaterial(obj.material);
    if (Array.isArray(mat)) {
      standalone.push({ geo: baked, material: mat });
      return;
    }
    const bucket = byMaterial.get(mat);
    if (bucket) bucket.push(baked);
    else byMaterial.set(mat, [baked]);
  });

  const out = new Group();
  out.name = 'GlbShipModel';

  for (const [material, geos] of byMaterial) {
    if (geos.length === 1) {
      out.add(finalizeMesh(geos[0], material, faceted));
      continue;
    }
    const merged = mergeGeometries(geos, false);
    if (merged) {
      // mergeGeometries copies into a fresh geometry; free the per-submesh
      // clones we no longer need.
      for (const g of geos) g.dispose();
      out.add(finalizeMesh(merged, material, faceted));
    } else {
      // Attribute mismatch (e.g. some submeshes have UVs, some don't) — keep
      // them separate rather than dropping geometry.
      for (const g of geos) out.add(finalizeMesh(g, material, faceted));
    }
  }

  for (const entry of standalone) {
    out.add(finalizeMesh(entry.geo, entry.material, faceted));
  }

  if (out.children.length === 0) {
    throw new Error('flattenModel: source scene contained no meshes');
  }

  for (const child of out.children) {
    const mat = (child as Mesh).material;
    if (mat) applyFaceted(mat, faceted);
  }
  return out;
}

// instancedShip.variantCullRadius reads geometry.boundingSphere; compute it now
// so the cull radius is correct on first use.
function finalizeMesh(
  source: BufferGeometry,
  material: Material | Material[],
  faceted: boolean,
): Mesh {
  let geo = source;
  if (!faceted && !geo.hasAttribute('normal')) {
    // Draco ships omit normals. Rebuild smooth curved hulls while preserving
    // panel/wing corners steeper than 50 degrees, then restore indexing so
    // instancing does not pay the expanded triangle-list memory cost.
    const creased = toCreasedNormals(geo, (50 * Math.PI) / 180);
    geo = mergeVertices(creased);
    if (creased !== source) creased.dispose();
    source.dispose();
  }
  geo.computeBoundingSphere();
  const mesh = new Mesh(geo, material);
  mesh.name = 'GlbShipMesh';
  return mesh;
}
