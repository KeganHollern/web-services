export {
  assetRegistry,
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
  listAssetIds,
  registerAsset,
  type AssetFactory,
  type AssetId,
} from './registry';
export { disposeObject3D } from './dispose';
export * from './materials';
export * from './procedural';
export {
  disposeShipModels,
  loadModels,
  modelsReady,
  preloadShipModels,
  registerShipModelFactories,
} from './models/shipModels';

import {
  registerProjectileAssets,
  registerPlanetAssets,
  registerStarfieldAssets,
  registerHyperlaneAssets,
} from './procedural';
import { registerShipModelFactories } from './models/shipModels';

// One-shot bootstrap. Called when the first scene starts (app/stage.ts) so the registry is
// populated before any consumer asks for a ship factory. Idempotency is
// enforced by registerAsset's duplicate-id throw — a second call signals a
// boot bug, not a recoverable condition.
export function registerAllAssets(): void {
  // GLB-backed factories for ships + fleet icons (with procedural fallback).
  // Don't add registerShipAssets() or registerFleetIconAssets() here: that
  // would trip registerAsset's duplicate-id guard. The GLB bytes load later
  // via loadModels(); factories fall back to procedural until then.
  registerShipModelFactories();
  registerProjectileAssets();
  registerPlanetAssets();
  registerStarfieldAssets();
  registerHyperlaneAssets();
}
