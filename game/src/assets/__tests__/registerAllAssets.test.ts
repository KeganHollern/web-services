import { afterEach, describe, expect, test } from 'vitest';
import { Group } from 'three';
import { registerAllAssets } from '../index';
import {
  clearAssetRegistry,
  getAssetFactory,
  hasAsset,
  listAssetIds,
} from '../registry';
import { projectileAssetId } from '../procedural/projectiles';
import { SHIP_FACTIONS, SHIP_TIERS, shipAssetId } from '../procedural/ships';
import { PLANET_OWNERS, planetAssetId } from '../procedural/planets';
import { STARFIELD_ASSET_ID } from '../procedural/starfield';
import { fleetIconAssetId } from '../procedural/fleetIcon';
import { HYPERLANE_ASSET_ID } from '../procedural/hyperlane';

afterEach(() => {
  clearAssetRegistry();
});

describe('registerAllAssets', () => {
  test('populates the registry with every ship and projectile id', () => {
    registerAllAssets();
    for (const tier of SHIP_TIERS) {
      for (const faction of SHIP_FACTIONS) {
        expect(hasAsset(shipAssetId(tier, faction))).toBe(true);
      }
    }
    for (const faction of SHIP_FACTIONS) {
      expect(hasAsset(projectileAssetId(faction))).toBe(true);
    }
  });

  test('populates the registry with every galaxy-scene asset id', () => {
    registerAllAssets();
    for (const owner of PLANET_OWNERS) {
      expect(hasAsset(planetAssetId(owner))).toBe(true);
    }
    for (const faction of SHIP_FACTIONS) {
      expect(hasAsset(fleetIconAssetId(faction))).toBe(true);
    }
    expect(hasAsset(STARFIELD_ASSET_ID)).toBe(true);
    expect(hasAsset(HYPERLANE_ASSET_ID)).toBe(true);
  });

  test('every registered factory produces a Group on call', () => {
    registerAllAssets();
    for (const id of listAssetIds()) {
      const factory = getAssetFactory(id);
      expect(factory).toBeDefined();
      expect(factory!()).toBeInstanceOf(Group);
    }
  });
});
