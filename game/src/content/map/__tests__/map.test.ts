// The map stays whole while many people edit its parts. No test here knows a
// world's name, place or numbers, so changing those never needs a change here.

import { describe, expect, test } from 'vitest';

import { GALAXY_MAP, ROUTES } from '..';
import { WORLD_IDS } from '../ids';
import { joinMap } from '../join';
import { LAYOUT } from '../layout';
import { REGION_CAPTIONS, REGION_IDS } from '../regions';
import { TUTORIAL_MAP } from '../tutorial';
import type { Place, WorldFile } from '../types';
import { clampTargetX, clampTargetZ, DEFAULT_TARGET_BOUNDS } from '@galaxy/cameraController';

const layout: Readonly<Record<string, Place>> = LAYOUT;

/** Today's worlds as one file, optionally without one of them. */
function allWorlds(without?: string): WorldFile {
  return Object.fromEntries(
    GALAXY_MAP.filter((s) => s.systemId !== without).map((s) => [s.systemId, s]),
  );
}

describe('the main map', () => {
  test('has the 40 worlds, in the order of ids.ts', () => {
    expect(WORLD_IDS).toHaveLength(40);
    expect(GALAXY_MAP.map((s) => s.systemId)).toEqual(WORLD_IDS);
    expect(GALAXY_MAP.map((s) => s.index)).toEqual(WORLD_IDS.map((_, i) => i));
    expect([...WORLD_IDS].sort()).toEqual(WORLD_IDS);
  });

  test('is the same however the worlds are divided over files', () => {
    const backwards = Object.fromEntries(Object.entries(allWorlds()).reverse());
    expect(joinMap([backwards], LAYOUT)).toEqual(GALAXY_MAP);
    const two: WorldFile = { 'system-07': GALAXY_MAP[7]!, 'system-02': GALAXY_MAP[2]! };
    const rest = Object.entries(allWorlds()).filter(([id]) => !(id in two));
    expect(joinMap([two, {}, Object.fromEntries(rest)], LAYOUT)).toEqual(GALAXY_MAP);
  });

  test('does not load with a world missing, there twice, unknown, unplaced or in no region', () => {
    expect(() => joinMap([allWorlds('system-05')], LAYOUT)).toThrow('system-05 is in no file');
    expect(() => joinMap([allWorlds(), { 'system-05': GALAXY_MAP[5]! }], LAYOUT)).toThrow(
      'system-05 is there twice',
    );
    const unknown = { ...allWorlds(), 'system-40': GALAXY_MAP[5]! } as WorldFile;
    expect(() => joinMap([unknown], LAYOUT)).toThrow('not listed in ids.ts');

    const unplaced = Object.fromEntries(
      Object.entries(layout).filter(([id]) => id !== 'system-05'),
    );
    expect(() => joinMap([allWorlds()], unplaced)).toThrow('system-05 has no place');
    const lost = { ...layout, 'system-05': { ...layout['system-05'], region: 'x' } as never };
    expect(() => joinMap([allWorlds()], lost)).toThrow('system-05 is in no region');
  });

  test('names and places are unique', () => {
    for (const values of [
      GALAXY_MAP.map((s) => s.name),
      GALAXY_MAP.map((s) => `${s.position.x},${s.position.y}`),
    ]) {
      expect(new Set(values).size).toBe(values.length);
    }
  });

  test('no world has a trait twice', () => {
    for (const { modifiers = [] } of [...GALAXY_MAP, ...TUTORIAL_MAP]) {
      expect(new Set(modifiers).size).toBe(modifiers.length);
    }
  });

  test('every region has a world, and each side one home', () => {
    const used = new Set(Object.values(layout).map((place) => place.region));
    expect([...used].sort()).toEqual([...REGION_IDS].sort());
    for (const side of ['charter', 'marshalate']) {
      expect(GALAXY_MAP.filter((s) => s.home === side).map((s) => s.owner)).toEqual([side]);
    }
  });

  test('fixed lanes join two different worlds, each pair once', () => {
    const pairs = ROUTES.map((pair) => [...pair].sort().join(' '));
    expect(new Set(pairs).size).toBe(pairs.length);
    for (const [a, b] of ROUTES) expect(a).not.toBe(b);
  });

  test('places are whole units, so that distances have no rounding', () => {
    for (const { x, y } of Object.values(layout)) {
      expect([Number.isInteger(x), Number.isInteger(y)]).toEqual([true, true]);
    }
  });

  test('every region has one caption, where the camera can go', () => {
    expect(REGION_CAPTIONS).toHaveLength(REGION_IDS.length);
    expect(new Set(REGION_CAPTIONS.map((c) => c.name)).size).toBe(REGION_IDS.length);
    for (const { labelPos } of REGION_CAPTIONS) {
      expect(clampTargetX(labelPos.x, DEFAULT_TARGET_BOUNDS)).toBe(labelPos.x);
      expect(clampTargetZ(labelPos.z, DEFAULT_TARGET_BOUNDS)).toBe(labelPos.z);
    }
  });
});

test('the tutorial map numbers its worlds like the main map', () => {
  TUTORIAL_MAP.forEach((s, i) => {
    expect(s).toMatchObject({ index: i, systemId: `system-0${i}`, planetId: `planet-0${i}` });
  });
});
