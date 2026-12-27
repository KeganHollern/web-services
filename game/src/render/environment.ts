// Neutral studio image-based lighting (IBL) for PBR materials.
//
// The GLB ship models use metallic MeshStandardMaterial (metalness ≈ 0.8).
// Metals derive almost all of their shading from reflected surroundings, so
// under only an AmbientLight + DirectionalLight (no environment) they render
// nearly black. Setting `scene.environment` to a prefiltered environment map
// gives them something to reflect and makes them read as lit metal — matching
// how the models look in the artist's renders.
//
// We generate a RoomEnvironment via PMREMGenerator once and cache the
// resulting texture: it's renderer-agnostic data we can share across every
// scene (battle, galaxy, gallery). Determinism: render-only, never touched by
// the sim.

import { PMREMGenerator, type Scene, type Texture, type WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

// Brightness of the image-based lighting. RoomEnvironment is a bright studio,
// and the ship models are metalness ≈ 0.8 (mirror-like), so at full intensity
// they blow out to white under the ACES tonemap. ~0.4 keeps them reading as lit
// metal without clipping. Single tunable — adjust in `?scene=battle`.
const STUDIO_ENV_INTENSITY = 0.4;

let cached: Texture | null = null;

// Prefiltered environment map for a soft neutral studio. Generated lazily from
// the first renderer that asks (PMREMGenerator needs a WebGLRenderer) and
// cached for the lifetime of the page.
export function getStudioEnvironment(renderer: WebGLRenderer): Texture {
  if (cached) return cached;
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  cached = pmrem.fromScene(room, 0.04).texture;
  room.dispose();
  pmrem.dispose();
  return cached;
}

// Assign the shared studio environment to a scene so its PBR materials are lit.
export function applyStudioEnvironment(
  scene: Scene,
  renderer: WebGLRenderer,
  intensity: number = STUDIO_ENV_INTENSITY,
): void {
  scene.environment = getStudioEnvironment(renderer);
  scene.environmentIntensity = intensity;
}
