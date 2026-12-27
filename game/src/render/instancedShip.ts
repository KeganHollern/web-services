// InstancedMesh ship renderer. Renders every (Renderable + Position + Faction)
// entity in a battle world by bucketing into per-(shipClass × faction)
// instancer pools.
//
// Why instancing: at v1 entity counts (50–500 ships, target 60 fps) one draw
// call per ship is the wrong shape. We share one geometry+material per (class
// × faction) variant via the loader cache and pay one draw call per pool per
// frame.
//
// One InstancedMesh per source-Group sub-mesh: the procedural ship factories
// in src/assets/procedural/ships.ts emit a Group with TWO Meshes (hull +
// engine) so the engine glow can stay faction-neutral while the hull is
// faction-tinted (see ships.ts). Each variant owns one **logical** instancer
// that internally fans out to one InstancedMesh per source sub-mesh — all sub
// meshes share the per-instance world matrix, so a ship is still a single
// transform write per frame.
//
// Manual frustum culling: Three.js tests an InstancedMesh as a whole, so the
// ships are culled here. Each per-frame update() builds a Frustum from the
// camera, tests each entity's bounding sphere against it, and only writes
// visible instances into the InstancedMesh's matrix buffer (with `mesh.count`
// set to the visible count). Off-screen instances cost a sphere test, not a
// draw.
//
// What this module does NOT own:
//   - Disposal of source geometry / material — those live in the loader cache
//     (loader.disposeAll() owns them).
//   - Sim state — read-only consumer of `BattleWorld`. Position / Heading
//     mutations are MovementSystem / TargetingSystem's job.
//   - Rendering itself — caller adds `renderer.root` to its Scene and calls
//     update() each frame; WebGLRenderer.render() does the draw.
//   - Determinism — render is excluded from the determinism hash, so this file
//     is free to use Math transcendentals (via Object3D.lookAt internals) and
//     unsorted iteration.

import {
  type Camera,
  Frustum,
  Group as ThreeGroup,
  InstancedMesh,
  Matrix4,
  type Mesh,
  Object3D,
  Sphere,
} from 'three';

import type { BattleEntity, BattleWorld } from '@battle/world';
import type { ShipClassId } from '@core/types';

import { loadShipSync } from './loader';

const DEFAULT_INITIAL_CAPACITY = 64;
const GROWTH_FACTOR = 2;

// Render-side uniform scale applied to every ship instance. The GLB ship
// models are authored at a deliberate real-meter-derived scale (a destroyer
// is about 205 units long) that already carries the tier size gradient. At authored size
// (1×) the ships read far too large in the battle camera framing, so we render
// them at 0.4× (a 60% reduction). The cull sphere scales with this constant so
// per-instance frustum culling stays correct. Sim-side hitboxes are
// deliberately untouched (battle.md hullRadius lives in core/balance.ts and is a sim
// concern); this is purely a render-pass scale on the InstancedMesh matrix. (The
// procedural fallback ships are ~1-4 units and will look small at this scale —
// acceptable, as the fallback only triggers on a GLB load failure.) Tune in
// `?scene=battle`.
export const SHIP_RENDER_SCALE = 0.4;

export type FactionAssetIdResolver = (factionId: string) => string;

export type InstancedShipRendererOpts = {
  /**
   * Map a battle-world FactionId (any string from core/types) to the asset
   * faction id used by the ship registry (`charter` | `marshalate`).
   *
   * Default: identity mapping. v1 happens to use the same identifiers in both
   * layers; another map with other sides can plug in a
   * real mapper here without touching battle-side code.
   */
  resolveFactionAssetId?: FactionAssetIdResolver;
  /** Per-variant initial instance capacity. Default: 64. */
  initialCapacity?: number;
};

type SubInstancer = {
  instancedMesh: InstancedMesh;
  sourceMesh: Mesh;
};

type Variant = {
  shipClass: ShipClassId;
  factionAssetId: string;
  variantKey: string;
  subs: SubInstancer[];
  capacity: number;
  // World-space radius of the bounding sphere enclosing the variant's source
  // geometry. Computed once at variant creation; conservative (no rotation
  // correction) but stable across frames. Used as the per-instance cull
  // radius — center = entity position, radius = this value.
  cullRadius: number;
};

type Bucket = {
  variant: Variant;
  entities: BattleEntity[];
};

export type InstancedShipRenderer = {
  /** Root scene-graph node. Add this to a Three.js Scene. */
  root: ThreeGroup;
  /**
   * Walk the world, frustum-cull, write per-instance matrices, set per-variant
   * draw counts. Call once per render frame, AFTER the sim tick has committed
   * positions.
   */
  update(camera: Camera): void;
  /**
   * Tear down: removes every InstancedMesh from the scene graph and disposes
   * its `instanceMatrix` buffer. Does NOT dispose the source geometry /
   * material — those are owned by the loader cache and freed by
   * `loader.disposeAll()`.
   */
  dispose(): void;
  /** Diagnostic — number of variant pools currently allocated. */
  variantCount(): number;
};

function variantKeyOf(shipClass: ShipClassId, factionAssetId: string): string {
  return `${shipClass}:${factionAssetId}`;
}

function shipAssetId(shipClass: ShipClassId, factionAssetId: string): string {
  // Mirrors src/assets/procedural/ships.ts shipAssetId — duplicated here only
  // to avoid a render→assets/procedural runtime import; the procedural module
  // is allowed to depend on three.js, but render/loader is the canonical seam
  // and the asset-id format is small and stable.
  return `ship:${shipClass}:${factionAssetId}`;
}

function collectMeshes(group: ThreeGroup): Mesh[] {
  const meshes: Mesh[] = [];
  group.traverse((obj) => {
    if ((obj as Mesh).isMesh === true) meshes.push(obj as Mesh);
  });
  return meshes;
}

function variantCullRadius(meshes: Mesh[]): number {
  let max = 0;
  for (const m of meshes) {
    const geo = m.geometry;
    if (geo.boundingSphere == null) geo.computeBoundingSphere();
    const r = geo.boundingSphere?.radius ?? 0;
    if (r > max) max = r;
  }
  return max;
}

export function createInstancedShipRenderer(
  world: BattleWorld,
  opts: InstancedShipRendererOpts = {},
): InstancedShipRenderer {
  const initialCapacity = opts.initialCapacity ?? DEFAULT_INITIAL_CAPACITY;
  const resolveFactionAssetId = opts.resolveFactionAssetId ?? ((id) => id);

  const root = new ThreeGroup();
  root.name = 'InstancedShipRoot';
  const variants = new Map<string, Variant>();

  // Single-threaded sim + render — scratch objects avoid per-entity allocation.
  const scratchObj = new Object3D();
  const scratchMatrix = new Matrix4();
  const scratchSphere = new Sphere();
  const projScreen = new Matrix4();
  const frustum = new Frustum();

  function makeSubInstancer(sourceMesh: Mesh, capacity: number): SubInstancer {
    const inst = new InstancedMesh(sourceMesh.geometry, sourceMesh.material, capacity);
    // Disable Three.js's per-mesh frustum cull — it culls the entire
    // InstancedMesh against an (often-empty) bounding sphere, never per
    // instance. Per-instance culling is done explicitly in update().
    inst.frustumCulled = false;
    inst.count = 0;
    inst.name = `InstancedShip:${sourceMesh.name || 'mesh'}`;
    return { instancedMesh: inst, sourceMesh };
  }

  function makeVariant(shipClass: ShipClassId, factionAssetId: string): Variant {
    const sourceGroup = loadShipSync(shipAssetId(shipClass, factionAssetId));
    const sourceMeshes = collectMeshes(sourceGroup);
    if (sourceMeshes.length === 0) {
      throw new Error(
        `instancedShip: source ${shipAssetId(shipClass, factionAssetId)} has no Meshes`,
      );
    }
    const subs = sourceMeshes.map((m) => makeSubInstancer(m, initialCapacity));
    const variant: Variant = {
      shipClass,
      factionAssetId,
      variantKey: variantKeyOf(shipClass, factionAssetId),
      subs,
      capacity: initialCapacity,
      // Bake the render scale into the cull sphere so per-instance frustum
      // culling matches the actual on-screen silhouette. Without this the
      // sphere stays at source-geometry size and large-but-far ships would
      // get culled while their visible extent still pokes into the frustum.
      cullRadius: variantCullRadius(sourceMeshes) * SHIP_RENDER_SCALE,
    };
    for (const s of subs) root.add(s.instancedMesh);
    return variant;
  }

  function ensureCapacity(variant: Variant, needed: number): void {
    if (needed <= variant.capacity) return;
    let nextCapacity = variant.capacity;
    while (nextCapacity < needed) nextCapacity *= GROWTH_FACTOR;
    const newSubs: SubInstancer[] = [];
    for (const sub of variant.subs) {
      // Drop the old InstancedMesh's instance buffer; geometry + material are
      // shared with the loader cache and stay alive.
      sub.instancedMesh.removeFromParent();
      sub.instancedMesh.dispose();
      const fresh = makeSubInstancer(sub.sourceMesh, nextCapacity);
      root.add(fresh.instancedMesh);
      newSubs.push(fresh);
    }
    variant.subs = newSubs;
    variant.capacity = nextCapacity;
  }

  function buildInstanceMatrix(
    px: number,
    py: number,
    pz: number,
    heading: { x: number; y: number; z: number } | undefined,
  ): Matrix4 {
    scratchObj.position.set(px, py, pz);
    if (heading) {
      // Object3D.lookAt for non-Camera nodes orients the object so its local
      // **+Z** axis points at the target (see three.js Object3D source — the
      // Mesh branch swaps the Matrix4.lookAt args relative to the Camera
      // branch). Procedural ship geometry was authored with forward = -Z
      // (src/assets/procedural/ships.ts), so we look at `position - heading`
      // — that puts +Z on the back of the ship and -Z (the nose) along the
      // heading direction. Tested explicitly in __tests__/instancedShip.test.ts.
      scratchObj.lookAt(px - heading.x, py - heading.y, pz - heading.z);
    } else {
      scratchObj.quaternion.identity();
    }
    scratchObj.scale.set(SHIP_RENDER_SCALE, SHIP_RENDER_SCALE, SHIP_RENDER_SCALE);
    scratchObj.updateMatrix();
    scratchMatrix.copy(scratchObj.matrix);
    return scratchMatrix;
  }

  function update(camera: Camera): void {
    // Defensive matrix refresh — callers driving update() in headless tests
    // (no WebGLRenderer.render() pass) would otherwise see stale
    // matrixWorldInverse / projectionMatrix.
    camera.updateMatrixWorld();
    const cameraWithProjection = camera as Camera & {
      updateProjectionMatrix?: () => void;
    };
    cameraWithProjection.updateProjectionMatrix?.();
    projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projScreen);

    const buckets = new Map<string, Bucket>();
    const ships = world.with('position', 'renderable', 'faction').entities;

    for (const entity of ships) {
      const renderable = entity.renderable;
      const faction = entity.faction;
      const position = entity.position;
      if (!renderable || !faction || !position) continue;
      const factionAssetId = resolveFactionAssetId(faction.id);
      const key = variantKeyOf(renderable.meshTemplateId, factionAssetId);
      let bucket = buckets.get(key);
      if (!bucket) {
        let variant = variants.get(key);
        if (!variant) {
          variant = makeVariant(renderable.meshTemplateId, factionAssetId);
          variants.set(key, variant);
        }
        bucket = { variant, entities: [] };
        buckets.set(key, bucket);
      }
      bucket.entities.push(entity);
    }

    // Variants that didn't appear this frame draw zero instances. Without
    // this, a ship class wiped mid-battle would keep rendering its last
    // surviving instances forever.
    for (const variant of variants.values()) {
      if (!buckets.has(variant.variantKey)) {
        for (const sub of variant.subs) sub.instancedMesh.count = 0;
      }
    }

    for (const { variant, entities } of buckets.values()) {
      ensureCapacity(variant, entities.length);
      let visible = 0;
      for (const entity of entities) {
        const p = entity.position;
        if (!p) continue;
        scratchSphere.center.set(p.x, p.y, p.z);
        scratchSphere.radius = variant.cullRadius;
        if (!frustum.intersectsSphere(scratchSphere)) continue;
        const matrix = buildInstanceMatrix(p.x, p.y, p.z, entity.heading);
        for (const sub of variant.subs) {
          sub.instancedMesh.setMatrixAt(visible, matrix);
        }
        visible++;
      }
      for (const sub of variant.subs) {
        sub.instancedMesh.count = visible;
        sub.instancedMesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  function dispose(): void {
    for (const variant of variants.values()) {
      for (const sub of variant.subs) {
        sub.instancedMesh.removeFromParent();
        sub.instancedMesh.dispose();
      }
    }
    variants.clear();
    root.removeFromParent();
  }

  return {
    root,
    update,
    dispose,
    variantCount: () => variants.size,
  };
}
