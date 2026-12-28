// Which model file fills which asset slot, read from `src/content/ships/`.
// The models are authored at the correct scale, facing -Z (ship-forward) and
// centered at origin, so there is NO per-model orient / recenter / scale config
// here — the pipeline only flattens/bakes the mesh hierarchy for the
// InstancedMesh path (see ./normalize.ts).

import type { Group } from 'three';
import { SHIPS } from '@content/ships';
import { createFleetIcon, fleetIconAssetId } from '../procedural/fleetIcon';
import {
  createSimpleShip,
  SHIP_FACTIONS,
  SHIP_TIERS,
  shipAssetId,
  type FactionId,
} from '../procedural/ships';

/** When a model is needed: the fleet markers on the map, or the ships in a battle. */
export type ModelSet = 'markers' | 'ships';

export type ShipModelConfig = {
  set: ModelSet;
  /** Asset-registry id this model backs (`ship:<tier>:<faction>` or `fleetIcon:<faction>`). */
  assetId: string;
  faction: FactionId;
  /** Address of the GLB. A ship and its side's fleet marker may share one. */
  file: string;
  /** Builds the simple shape that stands in when the model can't load. */
  fallback: () => Group;
};

function configsFor(faction: FactionId): ShipModelConfig[] {
  const ships = SHIPS[faction];
  return [
    ...SHIP_TIERS.map((tier) => ({
      set: 'ships' as const,
      assetId: shipAssetId(tier, faction),
      faction,
      file: ships[tier].model,
      fallback: () => createSimpleShip(tier, faction),
    })),
    {
      set: 'markers',
      assetId: fleetIconAssetId(faction),
      faction,
      file: ships.destroyer.marker.model,
      fallback: () => createFleetIcon(faction),
    },
  ];
}

export const SHIP_MODEL_CONFIGS: readonly ShipModelConfig[] = SHIP_FACTIONS.flatMap(configsFor);
