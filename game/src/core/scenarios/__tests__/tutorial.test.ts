// Coverage for the Tutorial scenario factory (`core/scenarios/tutorial.ts`).
// The tutorial is a tiny, fully-authored, RNG-free onboarding galaxy: a 4-system
// chain the player learns the core loop on. These tests pin its determinism (no RNG ⇒ seed-independent layout) and the
// authored shape the coach overlay + victory rule depend on.

import { describe, expect, test } from 'vitest';

import { hpForClass } from '../../balance';
import { seedTutorial, TUTORIAL_STARTING_CREDITS } from '../tutorial';
import { TUTORIAL_MAP } from '@content/map/tutorial';
import { SIDES } from '@content/text/sides';

describe('seedTutorial — factory contract', () => {
  test('era + tick + rngSeed + victory rule are stamped', () => {
    const state = seedTutorial(1234, 'charter', 'marshalate');
    expect(state.era).toBe('tutorial');
    expect(state.tick).toBe(0);
    expect(state.rngSeed).toBe(1234);
    expect(state.victoryRule).toBe('eliminate');
    expect(state.encounters).toEqual([]);
  });

  test('exactly two factions with starting credits and solvent state', () => {
    const state = seedTutorial(1, 'charter', 'marshalate');
    expect(state.factions.map((f) => f.id)).toEqual(['charter', 'marshalate']);
    for (const f of state.factions) {
      expect(f.credits).toBe(TUTORIAL_STARTING_CREDITS);
      expect(f.bankruptcy).toEqual({ status: 'solvent', counter: 0 });
    }
    expect(state.factions.find((f) => f.id === 'charter')!.name).toBe(SIDES.charter.name);
    expect(state.factions.find((f) => f.id === 'marshalate')!.name).toBe(SIDES.marshalate.name);
  });

  test('4-system chain with the authored ownership: charter / neutral / neutral / marshalate', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    expect(state.planets).toHaveLength(4);
    const bySystem = new Map(state.planets.map((p) => [p.systemId, p]));
    expect(bySystem.get('system-00')!.ownerId).toBe('charter'); // player home
    expect(bySystem.get('system-01')!.ownerId).toBeNull(); // capture target
    expect(bySystem.get('system-02')!.ownerId).toBeNull(); // picket
    expect(bySystem.get('system-03')!.ownerId).toBe('marshalate'); // capture to win
    for (const s of TUTORIAL_MAP) expect(bySystem.get(s.systemId)!.name).toBe(s.name);
  });

  test('marshalate own exactly one world, so capturing it satisfies the eliminate rule', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    const marshalateWorlds = state.planets.filter((p) => p.ownerId === 'marshalate');
    expect(marshalateWorlds).toHaveLength(1);
    expect(marshalateWorlds[0]!.systemId).toBe('system-03');
  });

  test('player starts with nothing deployed: empty home garrison and no charter fleet', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    for (const p of state.planets) expect(p.garrison).toEqual([]);
    expect(state.fleets.filter((f) => f.ownerFactionId === 'charter')).toEqual([]);
  });

  test('a single weak Marshalate picket frigate is docked at the third world', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    const marshalateFleets = state.fleets.filter((f) => f.ownerFactionId === 'marshalate');
    expect(marshalateFleets).toHaveLength(1);
    const picket = marshalateFleets[0]!;
    expect(picket.location).toEqual({ kind: 'docked', systemId: 'system-02' });
    expect(picket.ships).toHaveLength(1);
    expect(picket.ships[0]!.shipClass).toBe('frigate');
    const maxHp = hpForClass('frigate');
    expect(picket.ships[0]!.hp).toEqual({ current: maxHp, max: maxHp });
  });

  test('the defense floor blocks the lone picket from capturing the neutral world under it', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    const picketWorld = state.planets.find((p) => p.systemId === 'system-02')!;
    // safeSqrt(1) = 1; effective = max(0, 1 - defenseRating). A floor >= 1 makes
    // the lone frigate below-floor, so no second Marshalate world ever appears.
    expect(picketWorld.defenseRating).toBeGreaterThanOrEqual(1);
  });

  test('lanes form the linear chain, id-sorted', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    expect(state.hyperlanes.map((h) => h.id)).toEqual(['lane-00-01', 'lane-01-02', 'lane-02-03']);
    for (const lane of state.hyperlanes) {
      expect(lane.endpointASystemId < lane.endpointBSystemId).toBe(true);
    }
  });

  test('output collections are id-sorted ascending (canonical state)', () => {
    const state = seedTutorial(7, 'charter', 'marshalate');
    const sorted = <T extends { id: string }>(xs: readonly T[]): string[] =>
      [...xs].map((x) => x.id).sort();
    expect(state.factions.map((f) => f.id)).toEqual(sorted(state.factions));
    expect(state.planets.map((p) => p.id)).toEqual(sorted(state.planets));
    expect(state.fleets.map((f) => f.id)).toEqual(sorted(state.fleets));
    expect(state.hyperlanes.map((h) => h.id)).toEqual(sorted(state.hyperlanes));
  });

  test('deterministic: identical inputs ⇒ deep-equal state', () => {
    expect(seedTutorial(2026, 'charter', 'marshalate')).toEqual(
      seedTutorial(2026, 'charter', 'marshalate'),
    );
  });

  test('RNG-free: different seeds produce an identical map (seed only stamped)', () => {
    const a = seedTutorial(1, 'charter', 'marshalate');
    const b = seedTutorial(99999, 'charter', 'marshalate');
    expect({ ...a, rngSeed: 0 }).toEqual({ ...b, rngSeed: 0 });
  });

  test('rejects equal or unknown faction ids', () => {
    expect(() => seedTutorial(0, 'charter', 'charter')).toThrow();
    expect(() => seedTutorial(0, 'charter', 'nobody' as unknown as 'marshalate')).toThrow();
  });
});
