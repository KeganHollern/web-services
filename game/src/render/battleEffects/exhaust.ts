// The light behind the engines. It grows with the speed of the ship and shrinks
// to a glimmer when it holds its place, so you can see who is moving.

import {
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  Matrix4,
  Object3D,
  type ShaderMaterial,
} from 'three';
import {
  createStreakGeometry,
  createStreakMaterial,
  updatePixelSize,
} from '@assets/procedural/glowStreak';
import type { BattleWorld } from '@battle/world';
import { EXHAUSTS } from '@content/exhausts';
import { ENGINE_LIGHT } from '@content/sideColors';
import type { SideId } from '@content/text/sides';
import { maxSpeedFor } from '@core/balance';
import type { ShipClassId } from '@core/types';
import { SHIP_RENDER_SCALE } from '../instancedShip';

/** For each side. More than 150 ships of three engines. The rest go without. */
export const MAX_EXHAUSTS = 512;

/** Length of the exhaust at rest and at full speed, in radii of its nozzle. */
const LENGTH_AT_REST = 3;
const LENGTH_AT_SPEED: Readonly<Record<ShipClassId, number>> = {
  frigate: 24,
  cruiser: 20,
  destroyer: 17,
};
/** Half width of the bright part, in radii of the nozzle. */
const WIDTH = 0.42;

export type ExhaustRenderer = {
  readonly root: Group;
  update(time: number): void;
  dispose(): void;
};

export function createExhaustRenderer(world: BattleWorld): ExhaustRenderer {
  const root = new Group();
  root.name = 'BattleExhaust';
  const meshes = new Map<SideId, InstancedMesh>();
  const ship = new Object3D();
  const nozzle = new Matrix4();
  const place = new Matrix4();

  function meshFor(side: SideId): InstancedMesh {
    let mesh = meshes.get(side);
    if (mesh === undefined) {
      const material = createStreakMaterial(ENGINE_LIGHT[side], 'exhaust');
      mesh = new InstancedMesh(createStreakGeometry(), material, MAX_EXHAUSTS);
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.name = `Exhaust:${side}`;
      mesh.frustumCulled = false;
      mesh.renderOrder = 1;
      mesh.onBeforeRender = updatePixelSize;
      root.add(mesh);
      meshes.set(side, mesh);
    }
    return mesh;
  }

  return {
    root,
    update(time) {
      for (const mesh of meshes.values()) mesh.count = 0;
      for (const e of world.with('position', 'heading', 'renderable', 'faction').entities) {
        const shipClass = e.renderable.meshTemplateId;
        const side = e.faction.id as SideId;
        const exhausts = EXHAUSTS[side]?.[shipClass];
        if (exhausts === undefined) continue;
        const { position: p, heading: h, velocity: v } = e;
        const ahead = v === undefined ? 0 : v.x * h.x + v.y * h.y + v.z * h.z;
        const thrust = Math.min(1, Math.max(0, ahead / maxSpeedFor(shipClass)));
        ship.position.set(p.x, p.y, p.z);
        ship.lookAt(p.x - h.x, p.y - h.y, p.z - h.z);
        ship.scale.setScalar(SHIP_RENDER_SCALE);
        ship.updateMatrix();
        const mesh = meshFor(side);
        for (const { at, radius } of exhausts) {
          if (mesh.count >= MAX_EXHAUSTS) break;
          // A slow, uneven burn. The place in the world keeps ships out of step.
          const burn = 1 + 0.06 * Math.sin(time * 0.9 + p.x + at[0]) * Math.sin(time * 0.37 + p.z);
          const length =
            radius *
            (LENGTH_AT_REST + (LENGTH_AT_SPEED[shipClass] - LENGTH_AT_REST) * thrust) *
            burn;
          const width = radius * WIDTH * (0.75 + 0.25 * thrust);
          nozzle.makeScale(width, width, length).setPosition(at[0], at[1], at[2]);
          mesh.setMatrixAt(mesh.count++, place.multiplyMatrices(ship.matrix, nozzle));
        }
        mesh.instanceMatrix.needsUpdate = true;
      }
    },
    dispose() {
      for (const mesh of meshes.values()) {
        mesh.removeFromParent();
        mesh.dispose();
        mesh.geometry.dispose();
        (mesh.material as ShaderMaterial).dispose();
      }
      meshes.clear();
      root.removeFromParent();
    },
  };
}
