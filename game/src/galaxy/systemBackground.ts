// Picks the picture behind a battle: the one listed for the world in
// `content/backdrops/worlds.ts`, otherwise one of the world's kind.
//
// Render-side only. The choice depends on nothing but the ids and the lists, so
// both players see the same picture, and it never touches a sim random stream.
//
// Algorithm for unlisted worlds: FNV-1a 32-bit hash mod N. Same shape as
// `core/seedBattle.ts#deriveBattleSeed` so reviewers can audit one hash
// implementation instead of two.

import { BACKDROPS, type BackdropPicture } from '@content/backdrops/pictures';
import { TUTORIAL_BACKDROPS, WORLD_BACKDROPS } from '@content/backdrops/worlds';
import type { EraId } from '@core/types';

import { getBiome } from './systemRegistry';

const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

// `era` matters because the tutorial reuses the main map's system ids. Without
// it the main map's worlds are meant. `null` when no picture fits at all: the
// battle then keeps its drawn planet.
export function pickBackdrop(systemId: string, era?: EraId): BackdropPicture | null {
  const worlds = era === 'tutorial' ? TUTORIAL_BACKDROPS : WORLD_BACKDROPS;
  const listed = BACKDROPS.find((picture) => picture.id === worlds[systemId]);
  return listed ?? pickByKind(systemId, getBiome(systemId, era), BACKDROPS);
}

export function pickByKind(
  systemId: string,
  kind: BackdropPicture['kind'],
  pictures: readonly BackdropPicture[],
): BackdropPicture | null {
  const ofKind = pictures.filter((picture) => picture.kind === kind);
  if (ofKind.length === 0) return null;
  return ofKind[hashId(systemId) % ofKind.length]!;
}

function hashId(systemId: string): number {
  let hash = FNV_OFFSET_BASIS >>> 0;
  for (let i = 0; i < systemId.length; i++) {
    hash ^= systemId.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash;
}
