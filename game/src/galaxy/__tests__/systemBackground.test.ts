// @vitest-environment node
//
// Which picture a battle shows, and that the lists in `content/backdrops/` fit
// together with the files in `public/battle-bg/` and the kinds of the worlds.

import { describe, expect, test } from 'vitest';

import { BACKDROPS, type BackdropPicture } from '@content/backdrops/pictures';
import { TUTORIAL_BACKDROPS, WORLD_BACKDROPS } from '@content/backdrops/worlds';
import { UNKNOWN_ORIGIN } from '@content/music/origin';
import { seedTutorial } from '@core/scenarios';
import { GALAXY_MAP } from '@content/map';

import { pickBackdrop, pickByKind } from '../systemBackground';
import { DEFAULT_BIOME } from '../systemRegistry';

const PICTURES: readonly BackdropPicture[] = BACKDROPS;

describe('the list of pictures', () => {
  test('ids are unique and made of the kind and a number', () => {
    expect(new Set(PICTURES.map((p) => p.id)).size).toBe(PICTURES.length);
    for (const p of PICTURES) {
      expect(p.id.replace(/-\d+$/, '')).toBe(p.kind);
    }
  });

  test('every picture has its file, and every file is in the list', () => {
    // Only the names: nothing is loaded.
    const paths = Object.keys(import.meta.glob('/public/battle-bg/*'));
    const files = paths.map((path) => path.split('/').pop()!).filter((f) => !f.endsWith('.md'));
    expect(PICTURES.map((p) => p.file).sort()).toEqual(files.sort());
  });
});

describe('pickBackdrop', () => {
  test('a listed world shows its own picture, of its own kind', () => {
    for (const system of GALAXY_MAP) {
      const picture = pickBackdrop(system.systemId);
      expect(picture?.kind).toBe(system.biome);
      const listed = WORLD_BACKDROPS[system.systemId];
      if (listed !== undefined) expect(picture?.id).toBe(listed);
    }
  });

  test('the tutorial has a picture for each of its worlds', () => {
    const { planets } = seedTutorial(1, 'charter', 'marshalate');
    for (const { systemId } of planets) {
      expect(TUTORIAL_BACKDROPS[systemId]).toBeDefined();
      expect(pickBackdrop(systemId, 'tutorial')?.id).toBe(TUTORIAL_BACKDROPS[systemId]);
    }
  });

  test('the battle scene without a galaxy has its own entry', () => {
    expect(pickBackdrop('demo-system')?.id).toBe(WORLD_BACKDROPS['demo-system']);
  });

  test('an unlisted world gets a picture of its kind', () => {
    expect(pickBackdrop('system-does-not-exist')?.kind).toBe(DEFAULT_BIOME);
  });
});

describe('pickByKind', () => {
  const pictures: readonly BackdropPicture[] = [
    { id: 'ice-1', kind: 'ice', file: 'ice-1.webp', origin: UNKNOWN_ORIGIN },
    { id: 'desert-1', kind: 'desert', file: 'desert-1.webp', origin: UNKNOWN_ORIGIN },
    { id: 'ice-2', kind: 'ice', file: 'ice-2.webp', origin: UNKNOWN_ORIGIN },
    { id: 'ice-4', kind: 'ice', file: 'ice-4.webp', origin: UNKNOWN_ORIGIN },
  ];
  const ids = Array.from({ length: 40 }, (_, i) => `world-${i}`);

  test('always the same picture for the same id', () => {
    // Written out, so a change to the hash can't go unnoticed.
    const picked = ids.slice(0, 6).map((id) => pickByKind(id, 'ice', pictures)?.id);
    expect(picked).toEqual(['ice-1', 'ice-4', 'ice-4', 'ice-2', 'ice-4', 'ice-2']);
  });

  test('uses every picture of the kind and no other', () => {
    const seen = new Set(ids.map((id) => pickByKind(id, 'ice', pictures)?.id));
    expect([...seen].sort()).toEqual(['ice-1', 'ice-2', 'ice-4']);
  });

  test('no picture of the kind: none, so the drawn planet stays', () => {
    expect(pickByKind('world-1', 'lava', pictures)).toBeNull();
  });
});
