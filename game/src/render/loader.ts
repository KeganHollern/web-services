// Centralized asset loader. Wraps the procedural asset registry from
// `src/assets/registry.ts` so consumers retrieve a **shared** Group or
// Texture per id — the registry itself is cache-free and produces a fresh
// instance per call (see src/assets/registry.ts comment), so this loader is
// where the per-id cache lives.
//
// Why a separate cache layer: `instancedShip.ts` needs to extract a single
// canonical geometry+material per (shipClass × faction) and reuse it across N
// InstancedMesh draws. If every InstancedMesh build call invoked the registry
// afresh, we would pay 12 ship-mesh builds per battle scene instantiation and
// leak GPU buffers when the scene tears down. Caching here keeps the
// registry's "fresh per call" contract intact (callers that DO need a private
// Group for one-off use, e.g. the gallery scene, still bypass us and call the
// registry factory directly).
//
// API surface:
//   loadShip(id):  Promise<Group>
//   loadIcon(id):  Promise<Group>     (see "Note on loadIcon" below)
//   disposeAll(): void
//
// Note on loadIcon: fleet icons are procedural Groups (small faction-tinted
// arrowheads — see src/assets/procedural/fleetIcon.ts), so it returns a Group
// and not a Texture.
//
// Async signatures: all loaders return Promises even though procedural
// resolution is synchronous, so call sites stay the same if an asset ever has
// to be awaited.

import type { Group, Texture } from 'three';

import { disposeObject3D, getAssetFactory, type AssetId } from '@assets/index';

export type ShipAssetId = AssetId;
export type IconAssetId = AssetId;

const cache = new Map<AssetId, Group | Texture>();

function isTexture(asset: Group | Texture): asset is Texture {
  return (asset as Texture).isTexture === true;
}

function isGroup(asset: Group | Texture): asset is Group {
  // Three.js Group / Object3D set `isObject3D = true`; checking that is more
  // robust than `instanceof Group` across multiple Three.js bundles.
  return (asset as { isObject3D?: boolean }).isObject3D === true;
}

function loadAssetFromRegistry(id: AssetId): Group | Texture {
  const cached = cache.get(id);
  if (cached !== undefined) return cached;
  const factory = getAssetFactory(id);
  if (!factory) {
    throw new Error(`render/loader: asset id not registered: ${id}`);
  }
  const asset = factory();
  cache.set(id, asset);
  return asset;
}

// Synchronous variant for render-side callers (instancedShip.ts) that need to
// build InstancedMesh resources during scene construction without awaiting.
// The procedural-era assets are sync; if a future GLB pipeline lands, sync
// loaders will throw on cold-cache and callers will have to preload via the
// async variant first.
export function loadShipSync(id: ShipAssetId): Group {
  return loadGroupSync(id);
}

// async so a missing-asset / wrong-type throw surfaces as a Promise rejection
// instead of a synchronous throw at the await site.
export async function loadShip(id: ShipAssetId): Promise<Group> {
  return loadShipSync(id);
}

export async function loadIcon(id: IconAssetId): Promise<Group> {
  const asset = loadAssetFromRegistry(id);
  if (!isGroup(asset)) {
    // v1 fleet icons are procedural Groups. A texture-returning factory would
    // need its own loader entry point — caught here rather than silently
    // returning the wrong type.
    throw new Error(`render/loader: ${id} is not a Group (icon)`);
  }
  return asset;
}

// Generic Group fetcher — neutral over ship / icon / planet / starfield. The
// loader's per-id cache and "is this a Group?" guard are identical across
// asset categories; loadShipSync / loadIcon are kept for call-site clarity
// but both delegate here. GalaxyScene uses this for planet, starfield, and
// fleet-icon templates: the GalaxyScene clones the cached Group per visible
// instance so geometry / material is reused across all ~20 planets and N
// fleet icons.
export function loadGroupSync(id: AssetId): Group {
  const asset = loadAssetFromRegistry(id);
  if (!isGroup(asset)) {
    throw new Error(`render/loader: ${id} is not a Group`);
  }
  return asset;
}

export async function loadGroup(id: AssetId): Promise<Group> {
  return loadGroupSync(id);
}

// Disposal (rendering.md): every cached Group/Texture is freed here.
// Consumers that hold references to these resources (e.g. instancedShip.ts
// borrows the geometry+material of cached ship Groups) must already have
// torn down their own scene-graph references before this is called — we are
// the source of truth for the GPU-side resources.
export function disposeAll(): void {
  for (const asset of cache.values()) {
    if (isTexture(asset)) {
      asset.dispose();
    } else if (isGroup(asset)) {
      disposeObject3D(asset);
    }
  }
  cache.clear();
}

// Test/diagnostic only — never read by production code.
export function getLoaderCacheSize(): number {
  return cache.size;
}

export function hasLoaderCacheEntry(id: AssetId): boolean {
  return cache.has(id);
}
