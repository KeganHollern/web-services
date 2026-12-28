// @vitest-environment node
//
// Commander mission generation — the force-requirement math and the
// pacing/posture gates.

import { describe, expect, test } from 'vitest';

import { canClearFloor } from '../../power';
import { COMMANDER_CONFIG } from '../config';
import { buildIntel } from '../intel';
import { buildMissions, captureRequirementFor, minCapturePowerToClear } from '../missions';
import { makeGalaxy, ships } from './helpers';

const CFG = COMMANDER_CONFIG;

function intelOf(galaxy: ReturnType<typeof makeGalaxy>, self = 'marshalate') {
  return buildIntel(galaxy, self, CFG.threatHorizonTicks);
}

describe('minCapturePowerToClear', () => {
  test('exactly inverts the capture reducer accrual gate for every floor', () => {
    for (let floor = 0; floor <= 4; floor++) {
      const min = minCapturePowerToClear(floor);
      expect(Number.isFinite(min)).toBe(true);
      expect(canClearFloor(min, { defenseRating: floor })).toBe(true);
      if (min > 1) {
        expect(canClearFloor(min - 1, { defenseRating: floor })).toBe(false);
      }
    }
  });
});

describe('defend missions', () => {
  test('active decapture raises a priority-0 defend mission', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', capturingFaction: 'charter', captureProgress: 0.4 },
        { id: 'other', owner: 'marshalate' },
      ],
      fleets: [{ id: 'enemy-squat', owner: 'charter', at: 'home', ships: ships('f') }],
      lanes: [['home', 'other']],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions[0]).toMatchObject({
      kind: 'defend',
      targetSystemId: 'sys-home',
      priority: 0,
    });
    expect(missions[0]!.requiredCombat).toBeGreaterThan(0);
  });

  test('inbound enemy transit inside the horizon raises a defend mission BEFORE arrival', () => {
    // The commander reads the transit lanes, so it reacts before any
    // capture progress exists. Enemy destroyer one tick from docking at
    // our undefended world → defend mission now.
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', x: 0 },
        { id: 'enemyland', owner: 'charter', x: 10 },
      ],
      fleets: [
        {
          id: 'raid',
          owner: 'charter',
          transit: { from: 'enemyland', to: 'home', progress: 1 },
          ships: ships('d'),
        },
      ],
      lanes: [['home', 'enemyland']],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    const defend = missions.find((m) => m.kind === 'defend');
    expect(defend).toMatchObject({ targetSystemId: 'sys-home', priority: 1 });
  });

  test('no defend mission when standing defense already outweighs the threat', () => {
    const galaxy = makeGalaxy({
      planets: [
        // Big garrison (2 destroyers = 48 combat) vs one inbound frigate.
        { id: 'home', owner: 'marshalate', garrison: ships('dd'), x: 0 },
        { id: 'enemyland', owner: 'charter', x: 10 },
      ],
      fleets: [
        {
          id: 'raid',
          owner: 'charter',
          transit: { from: 'enemyland', to: 'home', progress: 1 },
          ships: ships('f'),
        },
      ],
      lanes: [['home', 'enemyland']],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions.find((m) => m.kind === 'defend')).toBeUndefined();
  });
});

describe('expansion pacing (occupation resistance)', () => {
  test('no take missions while resisting worlds are at the ceiling', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        // Two fresh conquests still resisting — at the non-dominant cap.
        { id: 'conq1', owner: 'marshalate', occupationResistance: 9000 },
        { id: 'conq2', owner: 'marshalate', occupationResistance: 8000 },
        { id: 'neutral', owner: null },
        { id: 'enemyland', owner: 'charter' },
      ],
      fleets: [
        { id: 'stack', owner: 'marshalate', at: 'home', ships: ships('cc') },
        // A matching enemy army keeps us NON-dominant, so the base
        // ceiling (2) applies and the two resisting worlds exhaust it.
        { id: 'wall', owner: 'charter', at: 'enemyland', ships: ships('dd') },
      ],
      lanes: [
        ['home', 'conq1'],
        ['home', 'conq2'],
        ['home', 'neutral'],
        ['conq2', 'enemyland'],
      ],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions.find((m) => m.kind === 'take')).toBeUndefined();
  });

  test('take missions resume once pacification completes', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'conq1', owner: 'marshalate', occupationResistance: 0 },
        { id: 'conq2', owner: 'marshalate' }, // never occupied
        { id: 'neutral', owner: null, income: 12 },
      ],
      fleets: [{ id: 'stack', owner: 'marshalate', at: 'home', ships: ships('cc') }],
      lanes: [
        ['home', 'conq1'],
        ['home', 'conq2'],
        ['home', 'neutral'],
      ],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    const take = missions.find((m) => m.kind === 'take');
    expect(take).toMatchObject({ targetSystemId: 'sys-neutral' });
    // Floor-0 neutral: the SPEED requirement (effective rate ≥ 2 ⇒ power
    // 4) is requested because the navy (2 cruisers = capture 8) can staff
    // it — a bare-minimum power-1 capture would crawl at 900 ticks/world.
    expect(take!.requiredCapture).toBe(4);
  });

  test('army dominance raises the simultaneous-occupation ceiling', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', income: 30 },
        { id: 'conq1', owner: 'marshalate', occupationResistance: 9000 },
        { id: 'conq2', owner: 'marshalate', occupationResistance: 8000 },
        { id: 'neutral', owner: null },
        { id: 'enemyland', owner: 'charter' },
      ],
      // Massive marshalate army, no charter army → dominant → ceiling rises.
      fleets: [{ id: 'stack', owner: 'marshalate', at: 'home', ships: ships('ddd') }],
      lanes: [
        ['home', 'conq1'],
        ['home', 'conq2'],
        ['home', 'neutral'],
        ['home', 'enemyland'],
      ],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions.find((m) => m.kind === 'take')).toBeDefined();
  });
});

describe('assault posture', () => {
  test('no assault while outgunned and neutrals remain on the frontier', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'neutral', owner: null },
        { id: 'enemyland', owner: 'charter' },
      ],
      fleets: [
        { id: 'mine', owner: 'marshalate', at: 'home', ships: ships('c') },
        { id: 'theirs', owner: 'charter', at: 'enemyland', ships: ships('dd') },
      ],
      lanes: [
        ['home', 'neutral'],
        ['home', 'enemyland'],
      ],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions.find((m) => m.kind === 'assault')).toBeUndefined();
  });

  test('assault requirements price the defenders with margin', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        // Defended enemy world: garrison cruiser (6 combat).
        { id: 'enemyland', owner: 'charter', garrison: ships('c'), defenseRating: 1 },
      ],
      // Dominant marshalate army so the posture gate opens.
      fleets: [{ id: 'stack', owner: 'marshalate', at: 'home', ships: ships('ddd') }],
      lanes: [['home', 'enemyland']],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    const assault = missions.find((m) => m.kind === 'assault');
    expect(assault).toBeDefined();
    // 6 combat defended × 14/10 margin = 8.
    expect(assault!.requiredCombat).toBe(8);
    // Floor 1 at SPEED (effective ≥ 2 ⇒ sqrt(p) ≥ 3 ⇒ p = 9) — the
    // 3-destroyer navy (capture 36) can staff it.
    expect(assault!.requiredCapture).toBe(captureRequirementFor(1));
  });

  test('assault opens regardless of dominance once no frontier neutrals remain', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'enemyland', owner: 'charter' },
      ],
      fleets: [
        { id: 'mine', owner: 'marshalate', at: 'home', ships: ships('c') },
        { id: 'theirs', owner: 'charter', at: 'enemyland', ships: ships('dd') },
      ],
      lanes: [['home', 'enemyland']],
    });
    const missions = buildMissions(intelOf(galaxy), CFG);
    expect(missions.find((m) => m.kind === 'assault')).toBeDefined();
  });
});
