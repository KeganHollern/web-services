import { ACESFilmicToneMapping, SRGBColorSpace, WebGLRenderer } from 'three';
import type { PerspectiveCamera } from 'three';

const DEFAULT_EXPOSURE = 1.0;
// Retina/4K screens otherwise spend up to 9x the fragment work on the map.
const MAX_PIXEL_RATIO = 2;

export function createRenderer(): WebGLRenderer {
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = DEFAULT_EXPOSURE;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
  renderer.setSize(window.innerWidth, window.innerHeight);
  return renderer;
}

export function attachResizeHandler(
  renderer: WebGLRenderer,
  camera: PerspectiveCamera,
  // Fires after the camera + renderer have been resized, with the new
  // aspect ratio. The battle host uses this to re-tighten the camera's
  // zoom-out cap so the background plane keeps covering the frustum
  // (`computeBackgroundFitZoomMax` in main.ts).
  onAspectChange?: (aspect: number) => void,
): () => void {
  const onResize = (): void => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const aspect = w / h;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(w, h);
    onAspectChange?.(aspect);
  };
  window.addEventListener('resize', onResize);
  return () => window.removeEventListener('resize', onResize);
}
