// @vitest-environment node
//
// Coverage for the era registry (src/core/eras.ts). The registry is the data
// the lobby's EraPicker renders and the new-game flow resolves against
// (lobby.md). Pure data + lookups — no DOM, runs Node-side.

import { describe, expect, test } from 'vitest';

import { ERAS } from '@content/text/menus';
import { SIDES } from '@content/text/sides';

import { ERA_REGISTRY, findEra, otherFactionId, type EraDefinition } from '../eras';

describe('ERA_REGISTRY — v1 shape (lobby.md)', () => {
  test('has the entries in order, tutorial last', () => {
    expect(ERA_REGISTRY.map((e) => e.id)).toEqual(['armistice', 'tutorial']);
  });

  test('tutorial era has charter + marshalate factions (mirrors the scenario factory)', () => {
    const tutorial = findEra('tutorial');
    expect(tutorial?.label).toBe(ERAS.tutorial.label);
    expect(tutorial?.factions.map((f) => f.id)).toEqual(['charter', 'marshalate']);
  });

  test('every era carries the 4 registry fields and exactly two factions', () => {
    for (const era of ERA_REGISTRY) {
      expect(typeof era.id).toBe('string');
      expect(typeof era.label).toBe('string');
      expect(typeof era.description).toBe('string');
      expect(era.factions).toHaveLength(2);
      for (const f of era.factions) {
        expect(typeof f.id).toBe('string');
        expect(typeof f.name).toBe('string');
        expect(f.color).toMatch(/^#[0-9a-f]{6}$/i);
      }
      for (const [i, side] of [SIDES.charter, SIDES.marshalate].entries()) {
        expect(era.factions[i]).toMatchObject({ name: side.name, color: side.color });
      }
    }
  });

  test('armistice faction ids match the scenario factory contract', () => {
    // lobby.md: hostFactionId='charter' ⇒ guestFactionId='marshalate'. These ids
    // must agree with core/scenarios/armistice.ts.
    const armistice = findEra('armistice');
    expect(armistice?.factions.map((f) => f.id)).toEqual(['charter', 'marshalate']);
  });
});

describe('findEra', () => {
  test('returns the entry for a known id', () => {
    expect(findEra('armistice')?.label).toBe(ERAS.armistice.label);
  });
});

describe('otherFactionId — guest faction is "the other one" (lobby.md)', () => {
  const armistice = findEra('armistice') as EraDefinition;

  test('returns the opposing faction in a two-faction era', () => {
    expect(otherFactionId(armistice, 'charter')).toBe('marshalate');
    expect(otherFactionId(armistice, 'marshalate')).toBe('charter');
  });

  test('throws when the faction is not in the era', () => {
    expect(() => otherFactionId(armistice, 'unknown')).toThrow();
  });

  test('throws when the era is not exactly two factions (v1 invariant)', () => {
    const threeFaction: EraDefinition = {
      ...armistice,
      factions: [...armistice.factions, { id: 'neutral', name: 'Neutral', color: '#888888' }],
    };
    expect(() => otherFactionId(threeFaction, 'charter')).toThrow();
  });
});
