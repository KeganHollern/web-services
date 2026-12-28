// The shot of each side: a thin, hot core with a longer glow behind it, in the
// colors of the side's engines. Forward = -Z, matching the ship convention.
//
// One shape serves every class. The battle renderer makes it longer and heavier
// for the bigger guns (`src/render/instancedProjectile.ts`).

import { Group, Mesh } from 'three';
import { ENGINE_LIGHT } from '@content/sideColors';
import { registerAsset } from '../registry';
import { createStreakGeometry, createStreakMaterial } from './glowStreak';
import type { FactionId } from './ships';
import { SHIP_FACTIONS } from './ships';

export function createProjectileBolt(faction: FactionId): Group {
  const group = new Group();
  const mesh = new Mesh(
    createStreakGeometry(),
    createStreakMaterial(ENGINE_LIGHT[faction], 'shot'),
  );
  // For the asset gallery, where it lies next to a ship. Battles bring their own size.
  mesh.scale.set(0.02, 1, 0.9);
  group.add(mesh);
  return group;
}

export function projectileAssetId(faction: FactionId): string {
  return `projectile:bolt:${faction}`;
}

export function registerProjectileAssets(): void {
  for (const faction of SHIP_FACTIONS) {
    registerAsset(projectileAssetId(faction), () => createProjectileBolt(faction));
  }
}
