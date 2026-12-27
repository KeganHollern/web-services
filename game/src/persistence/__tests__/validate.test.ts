// @vitest-environment node
//
// The version check and the `corrupt` shape rejections (persistence.md).

import { describe, expect, test } from 'vitest';

import { seedArmistice } from '@core/scenarios/index';
import type { FactionId, GalaxyState } from '@core/types';

import { CURRENT_SAVE_VERSION } from '../types';
import { saveVersionProblem, validateSavedGame } from '../validate';

const SEED = 0x1234;

// A complete, valid envelope as a plain object.
function validSave(galaxy: GalaxyState, host: FactionId): Record<string, unknown> {
  return {
    version: CURRENT_SAVE_VERSION,
    savedAtTick: galaxy.tick,
    savedAtMs: 1_000,
    payload: galaxy,
    activeBattles: [],
    hostFactionId: host,
  };
}

describe('saveVersionProblem', () => {
  test('only this version loads', () => {
    expect(saveVersionProblem(CURRENT_SAVE_VERSION)).toBeNull();
    expect(saveVersionProblem(CURRENT_SAVE_VERSION - 1)).toBe('version-too-old');
    expect(saveVersionProblem(CURRENT_SAVE_VERSION + 1)).toBe('version-too-new');
  });

  test('a save without a readable version is an old one', () => {
    expect(saveVersionProblem(undefined)).toBe('version-too-old');
    expect(saveVersionProblem('2')).toBe('version-too-old');
  });
});

describe('validateSavedGame — corrupt detection (persistence.md)', () => {
  const galaxy = seedArmistice(SEED, 'charter', 'marshalate');

  test('accepts a well-formed envelope', () => {
    const res = validateSavedGame(validSave(galaxy, 'charter'));
    expect(res.ok).toBe(true);
  });

  test('rejects a non-object envelope', () => {
    expect(validateSavedGame(42).ok).toBe(false);
  });

  test('a missing version makes it too old, not corrupt', () => {
    const save = validSave(galaxy, 'charter');
    delete save.version;
    const res = validateSavedGame(save);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('version-too-old');
  });

  test('rejects savedAtTick that disagrees with payload.tick', () => {
    const save = validSave(galaxy, 'charter');
    save.savedAtTick = galaxy.tick + 7;
    const res = validateSavedGame(save);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('corrupt');
  });

  test('rejects a payload that is not a GalaxyState', () => {
    const save = validSave(galaxy, 'charter');
    save.payload = { tick: 0 }; // missing factions/planets/…
    expect(validateSavedGame(save).ok).toBe(false);
  });

  test('rejects a SavedBattle whose battleSeed does not match its encounter', () => {
    const withEncounter: GalaxyState = {
      ...galaxy,
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-00',
          participants: ['charter', 'marshalate'],
          startedAtTick: 1,
          battleSeed: 7,
        },
      ],
    };
    const save = validSave(withEncounter, 'charter');
    save.activeBattles = [{ encounterId: 'enc-1', battleSeed: 999, currentTick: 3, entities: [] }];
    const res = validateSavedGame(save);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.detail).toMatch(/battleSeed/);
  });

  test('rejects a SavedBattle with no matching encounter', () => {
    const save = validSave(galaxy, 'charter');
    save.activeBattles = [{ encounterId: 'ghost', battleSeed: 1, currentTick: 0, entities: [] }];
    expect(validateSavedGame(save).ok).toBe(false);
  });
});
