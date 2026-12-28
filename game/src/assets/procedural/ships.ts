// The simple ships that stand in when a ship's model can't load. Their shapes
// are in `src/content/ships/`, one folder per ship; this file only builds them.
//
// Vertex budgets (enforced by tests):
//   frigate    < 500
//   cruiser    < 1500
//   destroyer  < 3000
//
// Convention: forward = -Z, up = +Y. A finished ship is exactly two Meshes, the
// hull in its side's color and the engines in a neutral glow, however many
// blocks its shape has. Two draw calls per ship is the right baseline for the
// InstancedMesh path, which wants one geometry+material pair per instance pool.

import { Color, Group, Mesh, MeshStandardMaterial } from 'three';
import type { ShipClassId } from '@core/types';
import { SHIPS } from '@content/ships';
import { ENGINE_LIGHT, SIMPLE_HULL_COLOR } from '@content/sideColors';
import type { SideId } from '@content/text/sides';
import { registerAsset } from '../registry';
import { simpleShape } from './simpleShape';

export type FactionId = SideId;
export type ShipTier = ShipClassId;

export const SHIP_TIERS: readonly ShipTier[] = ['frigate', 'cruiser', 'destroyer'];
export const SHIP_FACTIONS: readonly FactionId[] = ['charter', 'marshalate'];

function createHullMaterial(faction: FactionId): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: new Color(SIMPLE_HULL_COLOR[faction]),
    metalness: 0.55,
    roughness: 0.5,
  });
}

function createEngineMaterial(faction: FactionId): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: new Color(0x111418),
    emissive: new Color(ENGINE_LIGHT[faction].glow),
    emissiveIntensity: 1.4,
    metalness: 0.1,
    roughness: 0.6,
  });
}

export function createSimpleShip(tier: ShipTier, faction: FactionId): Group {
  const { hull, engines, scale } = SHIPS[faction][tier].simple;
  const group = new Group();
  group.add(new Mesh(simpleShape(hull, scale), createHullMaterial(faction)));
  group.add(new Mesh(simpleShape(engines, scale), createEngineMaterial(faction)));
  return group;
}

export function createFrigateShip(faction: FactionId): Group {
  return createSimpleShip('frigate', faction);
}

export function createCruiserShip(faction: FactionId): Group {
  return createSimpleShip('cruiser', faction);
}

export function createDestroyerShip(faction: FactionId): Group {
  return createSimpleShip('destroyer', faction);
}

// ---------- registry wiring ----------

export function shipAssetId(tier: ShipTier, faction: FactionId): string {
  return `ship:${tier}:${faction}`;
}

export function registerShipAssets(): void {
  for (const tier of SHIP_TIERS) {
    for (const faction of SHIP_FACTIONS) {
      registerAsset(shipAssetId(tier, faction), () => createSimpleShip(tier, faction));
    }
  }
}
