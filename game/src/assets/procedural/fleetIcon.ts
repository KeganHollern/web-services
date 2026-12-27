// The simple fleet marker for the galaxy map, for when its model can't load. The
// shape comes from the side's destroyer in `src/content/ships/`, pointing
// forward (-Z, matching the ship convention). The galaxy scene scales /
// translates / rotates it as fleets move along lanes.
//
// Vertex budget: < 100. The mesh uses MeshStandardMaterial with a touch of
// emissive so the icon stays readable on the dark starfield even when scene
// lights are dim.

import { Color, Group, Mesh, MeshStandardMaterial } from 'three';
import { SHIPS } from '@content/ships';
import { SIMPLE_MARKER_COLOR } from '@content/sideColors';
import { registerAsset } from '../registry';
import { SHIP_FACTIONS, type FactionId } from './ships';
import { simpleShape } from './simpleShape';

export function createFleetIcon(faction: FactionId): Group {
  const group = new Group();
  const color = new Color(SIMPLE_MARKER_COLOR[faction]);
  const mat = new MeshStandardMaterial({
    color,
    metalness: 0.3,
    roughness: 0.5,
    emissive: color.clone(),
    emissiveIntensity: 0.4,
  });

  group.add(new Mesh(simpleShape(SHIPS[faction].destroyer.marker.simple), mat));
  return group;
}

export function fleetIconAssetId(faction: FactionId): string {
  return `fleetIcon:${faction}`;
}

export function registerFleetIconAssets(): void {
  for (const faction of SHIP_FACTIONS) {
    registerAsset(fleetIconAssetId(faction), () => createFleetIcon(faction));
  }
}
