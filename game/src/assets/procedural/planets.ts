// Procedural planet factories for the GalaxyScene. A planet is a banded
// sphere (existing helper) tinted by owner faction at instance time. The
// banded silhouette gives "gas giant / ringed body" surface variation
// without any texture work — the rings are merged geometry, not shaded
// stripes.
//
// The owner palette covers the two factions plus the neutral "unowned"
// state (galaxy.md: planets traverse Charter ↔ Unowned ↔ Marshalate).
// Three pre-registered factories — one per owner — keep the asset id
// pattern symmetric with ships (`ship:<tier>:<faction>`).
//
// Vertex budget: < 1000 (enforced by tests). Defaults below land at
// ~644 verts.

import { Color, Group, Mesh, MeshStandardMaterial, SphereGeometry } from 'three';
import { PLANET_COLOR } from '@content/sideColors';
import { registerAsset } from '../registry';
import { createPlanetSurfaceMaterial } from '../materials';
import { bandedSphere } from './bandedSphere';
import { createBiomeMaps, type BiomeId } from './biomeTexture';
import type { FactionId } from './ships';
import { createPlanetAtmosphere, createPlanetRings } from './planetAtmosphere';

export type PlanetOwnerId = FactionId | 'unowned';

export const PLANET_OWNERS: readonly PlanetOwnerId[] = ['charter', 'marshalate', 'unowned'];

export function createPlanet(owner: PlanetOwnerId): Group {
  const group = new Group();
  const geo = bandedSphere({
    radius: 1,
    widthSegments: 20,
    heightSegments: 14,
    bandCount: 2,
    bandThickness: 0.04,
  });
  const mat = createPlanetSurfaceMaterial(PLANET_COLOR[owner]);
  // Re-set color via Color() so the test's getHex() comparison is unambiguous
  // even if createPlanetSurfaceMaterial's defaulting ever changes.
  mat.color = new Color(PLANET_COLOR[owner]);
  group.add(new Mesh(geo, mat));
  return group;
}

// Biome planet for the authored galaxy map (`content/map`).
// Unlike `createPlanet` (one shared owner-tinted template per faction), every
// named system gets its OWN geometry + material carrying a procedural biome
// albedo map (`biomeTexture.ts`), so the galaxy reads as distinct worlds rather
// than three colored blobs. Ownership is shown separately by a ring drawn in
// `galaxy/scene.ts`, not by tinting this sphere — so a capture never disturbs
// the planet's look. `seed` is the system id, making the texture deterministic
// per system.
//
// Each instance owns its geometry+material (not loader-cached), so the caller
// must dispose them and their textures on teardown (the GalaxyScene does).
// Surface relief, roughness, clouds and atmosphere distinguish the biomes;
// gas giants carry a separate dusty ring system with radial gaps.
export function createBiomePlanet(biome: BiomeId, seed: string): Group {
  const group = new Group();
  const geo = new SphereGeometry(1, 40, 24);
  const maps = createBiomeMaps(biome, seed);
  const mat = createPlanetSurfaceMaterial(0xffffff);
  mat.map = maps.albedo;
  mat.bumpMap = maps.surface;
  mat.bumpScale = biome === 'gas-giant' ? 0 : biome === 'barren' ? 0.065 : 0.028;
  mat.roughnessMap = maps.surface;
  mat.roughness = 1;
  mat.metalness = 0;
  if (maps.emission) {
    mat.emissiveMap = maps.emission;
    mat.emissive.setHex(0xffffff);
    mat.emissiveIntensity = biome === 'lava' ? 1.25 : 0.8;
  }
  const surface = new Mesh(geo, mat);
  surface.name = 'surface';
  group.add(surface);
  if (maps.clouds) {
    const cloudMaterial = new MeshStandardMaterial({
      map: maps.clouds,
      transparent: true,
      depthWrite: false,
      roughness: 1,
      opacity: 0.8,
    });
    const clouds = new Mesh(new SphereGeometry(1.014, 32, 20), cloudMaterial);
    clouds.rotation.y = 0.3;
    clouds.name = 'clouds';
    clouds.raycast = () => {};
    group.add(clouds);
  }
  const atmosphere = createPlanetAtmosphere(biome);
  if (atmosphere) group.add(atmosphere);
  if (biome === 'gas-giant') group.add(createPlanetRings());
  // A stable longitude keeps each world's features distinct without animating
  // map markers or adding a render-clock dependency.
  let longitude = 0;
  for (const char of seed) longitude = (longitude * 31 + char.charCodeAt(0)) >>> 0;
  group.rotation.y = (longitude % 6283) / 1000;
  return group;
}

export function planetAssetId(owner: PlanetOwnerId): string {
  return `planet:default:${owner}`;
}

export function registerPlanetAssets(): void {
  for (const owner of PLANET_OWNERS) {
    registerAsset(planetAssetId(owner), () => createPlanet(owner));
  }
}
