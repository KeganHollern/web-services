import { PerspectiveCamera, Scene } from 'three';

export function createScene(): Scene {
  return new Scene();
}

export function createCamera(aspect: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(60, aspect, 0.1, 1000);
  camera.position.set(0, 0, 5);
  return camera;
}
