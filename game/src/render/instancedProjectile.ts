// InstancedMesh projectile-bolt renderer. Walks every (Position + Velocity +
// Projectile) entity in a battle world and writes per-instance matrices into
// one InstancedMesh per `projectile.ownerFaction`.
//
// Why a separate renderer (parallel to instancedShip.ts): per battle.md,
// `ProjectileEntity = Position & Velocity & Projectile` — projectiles
// deliberately do not carry the ship-side `Renderable` component, so the
// ship renderer's `world.with('position', 'renderable', 'faction')` query
// skips them entirely. Without this module, sim-side bolts are completely
// invisible at the render layer.
//
// Asset source: `projectileAssetId(faction)` from src/assets/procedural —
// the same Group the asset gallery shows. It has a single Mesh, a streak of
// light with forward = -Z (glowStreak.ts); we lift that mesh's geometry and
// material into one InstancedMesh per faction. The matrix of each instance
// makes the streak longer and heavier for the bigger guns.
//
// Orientation: Object3D.lookAt for non-Camera nodes orients local +Z toward
// the target, so we look at `position - velocity` to put -Z (the nose) along
// the velocity vector. Mirrors the ship-side trick in instancedShip.ts.
//
// What this module does NOT own:
//   - Disposal of the bolt geometry / material — those are owned by the
//     loader cache (`loader.disposeAll()`).
//   - Sim state — read-only consumer of `BattleWorld`.
//   - Determinism — render is excluded from the determinism hash
//     (determinism.md); transcendentals via Object3D.lookAt are fine.

import {
  type Camera,
  DynamicDrawUsage,
  Group as ThreeGroup,
  InstancedMesh,
  Matrix4,
  type Mesh,
  Object3D,
} from 'three';

import { updatePixelSize } from '@assets/procedural/glowStreak';
import type { BattleEntity, BattleWorld } from '@battle/world';
import { weaponFor } from '@core/balance';
import type { FactionId, ShipClassId } from '@core/types';

import { shotClass } from './battleEffects/shotClass';
import { loadShipSync } from './loader';

const DEFAULT_INITIAL_CAPACITY = 64;
const GROWTH_FACTOR = 2;

// How a shot looks, by the class that fired it, in world units: the length of
// its glow and half the width of its hot core. At normal zoom a unit is a bit
// less than a pixel at 1600x900, and the shader never draws a core thinner than
// a pixel and a half. The hit test uses the target's hull radius (battle.md), so
// size is only a matter of looks here.
const SHOT_SIZE: Readonly<Record<ShipClassId, { length: number; width: number }>> = {
  frigate: { length: 20, width: 0.5 },
  cruiser: { length: 27, width: 0.85 },
  destroyer: { length: 42, width: 1.45 },
};

// Mirrors src/assets/procedural/projectiles.ts `projectileAssetId` — duplicated
// here to avoid a render→assets/procedural runtime import (procedural's
// stricter `FactionId = 'charter' | 'marshalate'` narrows the battle FactionId
// across boundaries). The id format is small and stable; both call sites
// change together if faction identifiers are ever renamed.
function projectileAssetIdFor(factionId: string): string {
  return `projectile:bolt:${factionId}`;
}

type Variant = {
  factionId: FactionId;
  instancedMesh: InstancedMesh;
  sourceMesh: Mesh;
  capacity: number;
};

export type InstancedProjectileRenderer = {
  /** Root scene-graph node. Add this to a Three.js Scene. */
  root: ThreeGroup;
  /**
   * Walk the world, write per-instance matrices, set per-variant draw
   * counts. Call once per render frame, AFTER the sim tick has committed
   * positions.
   *
   * `tick` is the battle's tick and `time` the moment to draw, up to a tick or
   * so earlier (battleEffects/displayClock.ts). With them, shots glide between
   * the steps of the simulation and grow out of the gun. Without them, they
   * are drawn where the simulation has them.
   */
  update(camera: Camera, tick?: number, time?: number): void;
  /**
   * Tear down: removes every InstancedMesh from the scene graph and
   * disposes its `instanceMatrix` buffer. Does NOT dispose the source
   * geometry / material — those are owned by the loader cache.
   */
  dispose(): void;
  /** Diagnostic — number of per-faction pools currently allocated. */
  variantCount(): number;
};

function firstMesh(group: ThreeGroup): Mesh | null {
  let found: Mesh | null = null;
  group.traverse((obj) => {
    if (found === null && (obj as Mesh).isMesh === true) {
      found = obj as Mesh;
    }
  });
  return found;
}

export function createInstancedProjectileRenderer(
  world: BattleWorld,
  initialCapacity = DEFAULT_INITIAL_CAPACITY,
): InstancedProjectileRenderer {
  const root = new ThreeGroup();
  root.name = 'InstancedProjectileRoot';
  const variants = new Map<FactionId, Variant>();

  const scratchObj = new Object3D();
  const scratchMatrix = new Matrix4();

  function makeInstancedMesh(
    sourceMesh: Mesh,
    capacity: number,
    factionId: FactionId,
  ): InstancedMesh {
    const inst = new InstancedMesh(sourceMesh.geometry, sourceMesh.material, capacity);
    // Disable per-mesh frustum culling so a stationary bounding sphere on
    // the InstancedMesh does not erase the whole bolt swarm. Bolts are
    // tiny + transient, and v1 entity counts (a few hundred in flight,
    // battle.md) are well within draw-budget without per-instance culling
    // — we just write every projectile's matrix and let the GPU discard
    // sub-pixel triangles.
    inst.frustumCulled = false;
    inst.count = 0;
    inst.instanceMatrix.setUsage(DynamicDrawUsage);
    // Above clouds and flashes, so a fight stays readable through them.
    inst.renderOrder = 5;
    inst.onBeforeRender = updatePixelSize;
    inst.name = `InstancedProjectile:${factionId}`;
    return inst;
  }

  function makeVariant(factionId: FactionId, capacity: number): Variant {
    const sourceGroup = loadShipSync(projectileAssetIdFor(factionId));
    const sourceMesh = firstMesh(sourceGroup);
    if (sourceMesh === null) {
      throw new Error(`instancedProjectile: ${projectileAssetIdFor(factionId)} has no Mesh`);
    }
    const inst = makeInstancedMesh(sourceMesh, capacity, factionId);
    root.add(inst);
    return { factionId, instancedMesh: inst, sourceMesh, capacity };
  }

  function ensureCapacity(variant: Variant, needed: number): void {
    if (needed <= variant.capacity) return;
    let nextCapacity = variant.capacity;
    while (nextCapacity < needed) nextCapacity *= GROWTH_FACTOR;
    variant.instancedMesh.removeFromParent();
    variant.instancedMesh.dispose();
    variant.instancedMesh = makeInstancedMesh(variant.sourceMesh, nextCapacity, variant.factionId);
    root.add(variant.instancedMesh);
    variant.capacity = nextCapacity;
  }

  function update(_camera: Camera, tick?: number, time?: number): void {
    void _camera;
    const late = tick === undefined || time === undefined ? 0 : time - tick;
    const buckets = new Map<FactionId, BattleEntity[]>();
    const projectiles = world.with('position', 'velocity', 'projectile').entities;
    for (const e of projectiles) {
      const factionId = e.projectile!.ownerFaction;
      let bucket = buckets.get(factionId);
      if (bucket === undefined) {
        bucket = [];
        buckets.set(factionId, bucket);
      }
      bucket.push(e);
    }

    // Variants whose faction has no in-flight bolts this frame draw zero
    // instances — without this, the last cohort to expire would render
    // forever at their final positions.
    for (const variant of variants.values()) {
      if (!buckets.has(variant.factionId)) {
        variant.instancedMesh.count = 0;
      }
    }

    for (const [factionId, ents] of buckets) {
      let variant = variants.get(factionId);
      if (!variant) {
        variant = makeVariant(factionId, Math.max(initialCapacity, ents.length));
        variants.set(factionId, variant);
      }
      ensureCapacity(variant, ents.length);
      let i = 0;
      for (const e of ents) {
        const p = e.position!;
        const v = e.velocity!;
        const shipClass = shotClass(e.projectile!);
        const size = SHOT_SIZE[shipClass];
        let length = size.length;
        scratchObj.position.set(p.x + v.x * late, p.y + v.y * late, p.z + v.z * late);
        const speedSq = v.x * v.x + v.y * v.y + v.z * v.z;
        if (speedSq > 0) {
          // Forward = -Z. lookAt(pos - velocity) puts -Z along the velocity
          // vector — same trick instancedShip.ts uses for ship heading. The
          // point has to be relative to where the shot is drawn.
          const d = scratchObj.position;
          scratchObj.lookAt(d.x - v.x, d.y - v.y, d.z - v.z);
          if (tick !== undefined) {
            // The tail never reaches back past the gun. The first step is made in
            // the tick of the shot itself.
            const { projectileLifetimeTicks: fuse } = weaponFor(shipClass);
            const flown = fuse - (e.projectile!.expiresAtTick - tick) + 1 + late;
            length = Math.min(length, Math.max(1, flown * Math.sqrt(speedSq)));
          }
        } else {
          scratchObj.quaternion.identity();
        }
        scratchObj.scale.set(size.width, size.width, length);
        scratchObj.updateMatrix();
        scratchMatrix.copy(scratchObj.matrix);
        variant.instancedMesh.setMatrixAt(i, scratchMatrix);
        i++;
      }
      variant.instancedMesh.count = i;
      variant.instancedMesh.instanceMatrix.needsUpdate = true;
    }
  }

  function dispose(): void {
    for (const variant of variants.values()) {
      variant.instancedMesh.removeFromParent();
      variant.instancedMesh.dispose();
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
