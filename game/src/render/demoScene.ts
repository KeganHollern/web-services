// Visual proof-of-life for the render harness: a lit, rotating cube.
// Rotation is set absolutely from the sim-tick number, so the cube's
// orientation is a pure function of tick count — preserving the determinism
// contract (determinism.md) even for placeholder render code.

import { AmbientLight, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial } from 'three';

import { SIM_TICK_HZ } from '@core/clock';

const ROT_X_RAD_PER_S = 0.6;
const ROT_Y_RAD_PER_S = 1.0;
const ROT_X_RAD_PER_TICK = ROT_X_RAD_PER_S / SIM_TICK_HZ;
const ROT_Y_RAD_PER_TICK = ROT_Y_RAD_PER_S / SIM_TICK_HZ;

export type DemoCube = {
  mesh: Mesh;
  tick(simTick: number): void;
};

export function createDemoCube(): DemoCube {
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshStandardMaterial({
    color: 0x4a90e2,
    roughness: 0.4,
    metalness: 0.2,
  });
  const mesh = new Mesh(geometry, material);
  return {
    mesh,
    tick(simTick) {
      mesh.rotation.x = simTick * ROT_X_RAD_PER_TICK;
      mesh.rotation.y = simTick * ROT_Y_RAD_PER_TICK;
    },
  };
}

export type DemoLighting = {
  ambient: AmbientLight;
  directional: DirectionalLight;
};

export function createDemoLighting(): DemoLighting {
  const ambient = new AmbientLight(0xffffff, 0.4);
  const directional = new DirectionalLight(0xffffff, 1.0);
  directional.position.set(3, 4, 5);
  return { ambient, directional };
}
