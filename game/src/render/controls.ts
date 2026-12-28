// Debug-navigation camera controls. Lives outside the sim path: orbit
// state is user input, not deterministic state, so the renderer drives
// `update()` per frame — never the sim callback.

import type { PerspectiveCamera } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export function createOrbitControls(
  camera: PerspectiveCamera,
  domElement: HTMLElement,
): OrbitControls {
  const controls = new OrbitControls(camera, domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  return controls;
}
