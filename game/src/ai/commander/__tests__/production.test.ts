// @vitest-environment node
//
// Commander production — the economy guards and composition logic.

import { describe, expect, test } from 'vitest';

import type { GalaxySnapshot } from '@core/types';

import { COMMANDER_CONFIG } from '../config';
import { buildIntel } from '../intel';
import { desiredArmyClasses, planBuilds } from '../production';
import { makeGalaxy, ships } from './helpers';

const CFG = COMMANDER_CONFIG;

let mintN = 0;
const mintId = (kind: string): string => `p-${kind}-${mintN++}`;

function builds(galaxy: GalaxySnapshot, self = 'marshalate') {
  const intel = buildIntel(galaxy, self, CFG.threatHorizonTicks);
  return planBuilds({ intel, config: CFG, mintId, commandsSoFar: 0 });
}

function buildClasses(cmds: ReturnType<typeof builds>): string[] {
  return cmds
    .filter((c) => c.type === 'queue-build')
    .map((c) => (c.payload as { shipTemplateId: string }).shipTemplateId);
}

describe('economy guards', () => {
  test('growth-first: credits convert into hulls while income is positive', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 10 }],
      lanes: [],
      credits: { marshalate: 2000 },
    });
    expect(builds(galaxy).length).toBeGreaterThan(0);
  });

  test('death-spiral brake: army builds pause when occupation drain zeroes income, pacify builds continue', () => {
    // One fully-resisting conquest: effective income = 10 + (10 - 20) = 0.
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', income: 10 },
        { id: 'conq', owner: 'marshalate', income: 10, occupationResistance: 10000 },
      ],
      lanes: [['home', 'conq']],
      credits: { marshalate: 3000 },
    });
    const cmds = builds(galaxy);
    // Every build is a pacification frigate AT the resisting world — no
    // army builds while the economy is underwater.
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) {
      expect((c.payload as { planetId: string }).planetId).toBe('planet-conq');
      expect((c.payload as { shipTemplateId: string }).shipTemplateId).toBe('frigate');
    }
  });

  test('keeps the credit reserve for non-emergency builds', () => {
    // Rich income, but only 200 credits: a 150-frigate would dip below
    // the 150 reserve.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 30 }],
      lanes: [],
      credits: { marshalate: 200 },
    });
    expect(builds(galaxy)).toHaveLength(0);
  });
});

describe('emergency + pacification builds', () => {
  test('a planet under active decapture gets a frigate even past the reserve', () => {
    const galaxy = makeGalaxy({
      planets: [
        {
          id: 'home',
          owner: 'marshalate',
          income: 8,
          capturingFaction: 'charter',
          captureProgress: 0.1,
        },
      ],
      fleets: [{ id: 'foe', owner: 'charter', at: 'home', ships: ships('f') }],
      lanes: [],
      credits: { marshalate: 160 }, // below reserve+cost for a normal build
    });
    const cmds = builds(galaxy);
    expect(cmds.length).toBeGreaterThan(0);
    expect((cmds[0]!.payload as { planetId: string }).planetId).toBe('planet-home');
    expect(buildClasses(cmds)[0]).toBe('frigate');
  });

  test('a resisting conquest with no garrison gets a pacification frigate', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', income: 20 },
        { id: 'conq', owner: 'marshalate', income: 8, occupationResistance: 9000 },
      ],
      lanes: [['home', 'conq']],
      credits: { marshalate: 2000 },
    });
    const cmds = builds(galaxy);
    const atConq = cmds.filter(
      (c) => (c.payload as { planetId: string }).planetId === 'planet-conq',
    );
    expect(atConq.length).toBeGreaterThan(0);
    expect((atConq[0]!.payload as { shipTemplateId: string }).shipTemplateId).toBe('frigate');
  });
});

describe('combat-math composition', () => {
  test('destroyer-first by default — combat value per credit climbs the ladder', () => {
    // One destroyer obliterates its own credit cost in frigates under
    // armor+splash; production must never *prefer* a weaker hull.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      lanes: [],
      credits: { marshalate: 8000 },
    });
    const intel = buildIntel(galaxy, 'marshalate', CFG.threatHorizonTicks);
    expect(desiredArmyClasses(intel)).toEqual(['destroyer', 'cruiser', 'frigate']);
  });

  test('an enemy frigate swarm pulls cruisers first (cheapest splash)', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      fleets: [{ id: 'swarm', owner: 'charter', at: 'home', ships: ships('ffffffff') }],
      lanes: [],
      credits: { marshalate: 5000 },
    });
    const intel = buildIntel(galaxy, 'marshalate', CFG.threatHorizonTicks);
    expect(desiredArmyClasses(intel)[0]).toBe('cruiser');
  });

  test('the starting escort fleet is not mistaken for a frigate swarm', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 30 }],
      fleets: [{ id: 'escorts', owner: 'charter', at: 'home', ships: ships('ffc') }],
      lanes: [],
    });
    const intel = buildIntel(galaxy, 'marshalate', CFG.threatHorizonTicks);
    expect(desiredArmyClasses(intel)[0]).toBe('destroyer');
  });

  test('numerous cheap escorts do not hide the capital fleet they escort', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 30 }],
      fleets: [{ id: 'capitals', owner: 'charter', at: 'home', ships: ships('ffffffffdd') }],
      lanes: [],
    });
    const intel = buildIntel(galaxy, 'marshalate', CFG.threatHorizonTicks);
    expect(desiredArmyClasses(intel)[0]).toBe('destroyer');
  });

  test('an enemy capital wall pulls destroyers first', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      fleets: [{ id: 'wall', owner: 'charter', at: 'home', ships: ships('ddd') }],
      lanes: [],
      credits: { marshalate: 8000 },
    });
    const intel = buildIntel(galaxy, 'marshalate', CFG.threatHorizonTicks);
    expect(desiredArmyClasses(intel)[0]).toBe('destroyer');
  });

  test('rich banks buy capitals, not frigates', () => {
    // 8000 credits, no threats: every army build this eval is a capital
    // hull. Frigates only ever enter via affordability fallback.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      lanes: [],
      credits: { marshalate: 8000 },
    });
    const cmds = builds(galaxy);
    expect(cmds.length).toBeGreaterThan(0);
    for (const cls of buildClasses(cmds)) {
      expect(cls).not.toBe('frigate');
    }
  });

  test('saves for a destroyer instead of leaking the bank into cruisers', () => {
    // The no-destroyers bug: with healthy net income the army pass must
    // BANK toward the preferred hull, not buy a cruiser the moment 750
    // credits exist. Income 40/s, upkeep 0 → 1,950 is ~30s away.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      lanes: [],
      credits: { marshalate: 800 },
    });
    expect(builds(galaxy)).toHaveLength(0); // saving, not cruiser-shopping
  });

  test('falls down the ladder when the capital is genuinely out of reach', () => {
    // Income 3/s: a destroyer is ~6 sim-minutes away — building the
    // affordable cruiser now is correct.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 3 }],
      lanes: [],
      credits: { marshalate: 800 },
    });
    const cmds = builds(galaxy);
    expect(buildClasses(cmds)).toContain('cruiser');
  });

  test('frigate share cap: a frigate-heavy navy stops queueing army frigates even when poor', () => {
    // Navy is 100% frigates (over the 40% cap) and the bank can only
    // afford a frigate — production builds NOTHING for the army rather
    // than deepening the swarm (capitals arrive when the bank allows).
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate', income: 40 }],
      fleets: [{ id: 'navy', owner: 'marshalate', at: 'home', ships: ships('ffffff') }],
      lanes: [],
      credits: { marshalate: 450 }, // frigate affordable, cruiser not
    });
    const cmds = builds(galaxy);
    expect(buildClasses(cmds)).not.toContain('frigate');
  });
});

describe('placement', () => {
  test('army builds prefer the foundry world', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'plain', owner: 'marshalate', income: 20 },
        { id: 'industrial', owner: 'marshalate', income: 20, modifiers: ['foundry', 'shipyard'] },
      ],
      lanes: [['plain', 'industrial']],
      credits: { marshalate: 4000 },
    });
    const cmds = builds(galaxy);
    expect(cmds.length).toBeGreaterThan(0);
    expect((cmds[0]!.payload as { planetId: string }).planetId).toBe('planet-industrial');
  });

  test('threatened industry is avoided as a nursery', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'plain', owner: 'marshalate', income: 20 },
        { id: 'industrial', owner: 'marshalate', income: 20, modifiers: ['foundry'] },
      ],
      fleets: [{ id: 'foe', owner: 'charter', at: 'industrial', ships: ships('dd') }],
      lanes: [['plain', 'industrial']],
      credits: { marshalate: 4000 },
    });
    const cmds = builds(galaxy);
    const armyBuilds = cmds.filter(
      (c) => (c.payload as { planetId: string }).planetId === 'planet-plain',
    );
    expect(armyBuilds.length).toBeGreaterThan(0);
  });
});

describe('production planning regressions', () => {
  test('counts frigates in transit when enforcing the army composition cap', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', income: 3 },
        { id: 'other', owner: 'marshalate', income: 3 },
      ],
      fleets: [
        {
          id: 'traveling',
          owner: 'marshalate',
          transit: { from: 'home', to: 'other', progress: 1 },
          ships: ships('ffffff'),
        },
      ],
      lanes: [['home', 'other']],
      credits: { marshalate: 450 },
    });
    expect(buildClasses(builds(galaxy))).not.toContain('frigate');
  });

  test('a queued pacification garrison is not purchased a second time', () => {
    const initial = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', income: 8 },
        { id: 'conq', owner: 'marshalate', income: 6, occupationResistance: 9000 },
      ],
      lanes: [['home', 'conq']],
      credits: { marshalate: 400 },
    });
    const galaxy = {
      ...initial,
      planets: initial.planets.map((planet) =>
        planet.id === 'planet-conq'
          ? {
              ...planet,
              production: {
                queue: [
                  {
                    id: 'pacify',
                    shipClass: 'frigate' as const,
                    creditsPaid: 150,
                    ticksRemaining: 300,
                    enqueuedAtTick: 0,
                  },
                ],
              },
            }
          : planet,
      ),
    };
    expect(
      builds(galaxy).filter((c) => (c.payload as { planetId: string }).planetId === 'planet-conq'),
    ).toHaveLength(0);
  });

  test('does not pay for emergency construction that cannot finish before capture', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', capturingFaction: 'charter', captureProgress: 0.8 },
      ],
      fleets: [{ id: 'invaders', owner: 'charter', at: 'home', ships: ships('d') }],
      lanes: [],
      credits: { marshalate: 2000 },
    });
    expect(builds(galaxy)).toHaveLength(0);
  });

  test('keeps a pending emergency hull instead of filling its queue with doomed frigates', () => {
    const initial = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', capturingFaction: 'charter', captureProgress: 0.1 },
      ],
      fleets: [{ id: 'invaders', owner: 'charter', at: 'home', ships: ships('f') }],
      lanes: [],
      credits: { marshalate: 1000 },
    });
    const galaxy = {
      ...initial,
      planets: initial.planets.map((planet) => ({
        ...planet,
        production: {
          queue: [
            {
              id: 'response',
              shipClass: 'frigate' as const,
              creditsPaid: 150,
              ticksRemaining: 100,
              enqueuedAtTick: 0,
            },
          ],
        },
      })),
    };
    expect(builds(galaxy)).toHaveLength(0);
  });

  test('an idle yard can deliver a capital sooner than a foundry with a long backlog', () => {
    const initial = makeGalaxy({
      planets: [
        { id: 'foundry', owner: 'marshalate', income: 20, modifiers: ['foundry', 'trade-hub'] },
        { id: 'idle', owner: 'marshalate', income: 20, modifiers: ['shipyard', 'trade-hub'] },
      ],
      lanes: [['foundry', 'idle']],
      credits: { marshalate: 4000 },
    });
    const galaxy = {
      ...initial,
      planets: initial.planets.map((planet) =>
        planet.id === 'planet-foundry'
          ? {
              ...planet,
              production: {
                queue: [
                  {
                    id: 'old-capital',
                    shipClass: 'destroyer' as const,
                    creditsPaid: 1440,
                    ticksRemaining: 2500,
                    enqueuedAtTick: 0,
                  },
                ],
              },
            }
          : planet,
      ),
    };
    expect(builds(galaxy)[0]!.payload).toMatchObject({
      planetId: 'planet-idle',
      shipTemplateId: 'destroyer',
    });
  });

  test('invests in one protected trade hub and budgets subsequent hulls from the remainder', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'a', owner: 'marshalate', income: 30, defenseRating: 0 },
        { id: 'b', owner: 'marshalate', income: 30, defenseRating: 3 },
      ],
      lanes: [['a', 'b']],
      credits: { marshalate: 2000 },
    });
    const commands = builds(galaxy);
    expect(commands.filter((c) => c.type === 'upgrade-planet')).toEqual([
      { type: 'upgrade-planet', payload: { planetId: 'planet-b', modifierId: 'trade-hub' } },
    ]);
    // 800 remains, and the healthy income supports saving toward a capital.
    expect(buildClasses(commands)).toHaveLength(0);
  });

  test('military emergencies take priority over infrastructure investment', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'a', owner: 'marshalate', income: 30 },
        { id: 'b', owner: 'marshalate', income: 30 },
      ],
      fleets: [
        {
          id: 'enemy',
          owner: 'charter',
          transit: { from: 'a', to: 'b', progress: 1 },
          ships: ships('d'),
        },
      ],
      lanes: [['a', 'b']],
      credits: { marshalate: 2000 },
    });
    expect(builds(galaxy).filter((c) => c.type === 'upgrade-planet')).toHaveLength(0);
  });
});
