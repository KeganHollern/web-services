// Global asset registry. Factories are pure thunks that produce a fresh
// THREE.Group or THREE.Texture per call — the registry never caches the
// produced asset, so every consumer owns its result and is responsible for
// disposing it (see ./dispose.ts).
//
// `registerAllAssets` (index.ts) fills it at the start of the game with the
// ship, icon, planet, lane and starfield factories; `render/loader.ts` reads
// them.

import type { Group, Texture } from 'three';

export type AssetId = string;
export type AssetFactory = () => Group | Texture;

const factories = new Map<AssetId, AssetFactory>();

export function registerAsset(id: AssetId, factory: AssetFactory): void {
  if (factories.has(id)) {
    throw new Error(`asset id already registered: ${id}`);
  }
  factories.set(id, factory);
}

export function getAssetFactory(id: AssetId): AssetFactory | undefined {
  return factories.get(id);
}

export function hasAsset(id: AssetId): boolean {
  return factories.has(id);
}

// Sorted to keep enumeration deterministic for diagnostics. Asset enumeration
// never affects sim state, but the same discipline applies to anything callers
// might log or iterate.
export function listAssetIds(): AssetId[] {
  return Array.from(factories.keys()).sort();
}

// Test/teardown only — production code never clears the registry.
export function clearAssetRegistry(): void {
  factories.clear();
}

// Direct read-only handle. Mutating callers should go through registerAsset /
// clearAssetRegistry so duplicate-registration guards stay honored.
export const assetRegistry: ReadonlyMap<AssetId, AssetFactory> = factories;
