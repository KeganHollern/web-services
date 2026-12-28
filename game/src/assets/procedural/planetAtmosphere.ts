import {
  AdditiveBlending,
  Color,
  DataTexture,
  DoubleSide,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  RingGeometry,
  SphereGeometry,
} from 'three';
import type { BiomeId } from './biomeTexture';

const ATMOSPHERE: Partial<Record<BiomeId, number>> = {
  desert: 0xefba76,
  ice: 0x87c6ff,
  ocean: 0x51adff,
  forest: 0x66baff,
  'gas-giant': 0xf2cba1,
  city: 0x839bff,
  lava: 0xff6836,
  swamp: 0xa5c77d,
};

/** A Fresnel rim with no postprocessing target or per-frame CPU work. */
export function createPlanetAtmosphere(biome: BiomeId): Mesh | null {
  const color = ATMOSPHERE[biome];
  if (color === undefined) return null;
  const material = new MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.58,
    blending: AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  material.onBeforeCompile = (shader) => {
    const varyings = 'varying vec3 vAtmosphereNormal; varying vec3 vAtmosphereView;\n';
    shader.vertexShader =
      varyings +
      shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>
       vAtmosphereNormal = normalize(normalMatrix * normal);
       vAtmosphereView = -mvPosition.xyz;`,
      );
    shader.fragmentShader =
      varyings +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
       float facing = max(dot(normalize(vAtmosphereNormal), normalize(vAtmosphereView)), 0.0);
       diffuseColor.a *= pow(1.0 - facing, 3.5);`,
      );
  };
  material.customProgramCacheKey = () => 'planet-atmosphere-v1';
  const mesh = new Mesh(new SphereGeometry(1.055, 32, 20), material);
  mesh.name = 'atmosphere';
  // Visual halos should never enlarge a system's clickable surface.
  mesh.raycast = () => {};
  return mesh;
}

/** A thin dusty ring system, with radial gaps and planet depth occlusion. */
export function createPlanetRings(): Mesh {
  const width = 256;
  const pixels = new Uint8Array(width * 4);
  const tint = new Color(0xd8c8a2);
  for (let x = 0; x < width; x++) {
    const t = x / (width - 1);
    const bands = 0.58 + 0.25 * Math.sin(t * 135) + 0.12 * Math.sin(t * 391);
    const edge = Math.min(1, t * 15, (1 - t) * 12);
    const gap = t > 0.53 && t < 0.59 ? 0.08 : 1;
    pixels[x * 4] = tint.r * 255;
    pixels[x * 4 + 1] = tint.g * 255;
    pixels[x * 4 + 2] = tint.b * 255;
    pixels[x * 4 + 3] = bands * edge * gap * 190;
  }
  const map = new DataTexture(pixels, width, 1);
  map.magFilter = LinearFilter;
  map.needsUpdate = true;
  // 80 angular segments keep the outer silhouette smooth (not a sim value).
  const geometry = new RingGeometry(1.24, 1.95, 80, 1);
  const positions = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  for (let i = 0; i < positions.count; i++) {
    const radius = Math.hypot(positions.getX(i), positions.getY(i));
    uv.setXY(i, (radius - 1.24) / (1.95 - 1.24), 0.5);
  }
  const material = new MeshStandardMaterial({
    map,
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
    roughness: 0.95,
  });
  const mesh = new Mesh(geometry, material);
  mesh.rotation.set(-Math.PI / 2 + 0.27, 0.15, 0.12);
  mesh.name = 'dust-rings';
  mesh.raycast = () => {};
  return mesh;
}
