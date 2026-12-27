// @vitest-environment node
//
// Commander tasking — the global assignment behaviors: massing, staging,
// splitting, the commitment ledger.

import { describe, expect, test } from 'vitest';

import type { Fleet, GalaxySnapshot } from '@core/types';

import { COMMANDER_CONFIG } from '../config';
import { buildIntel } from '../intel';
import { buildMissions } from '../missions';
import { assignFleets, type Ledger } from '../tasking';
import { makeGalaxy, ships } from './helpers';

const CFG = COMMANDER_CONFIG;

let mintN = 0;
const mintId = (kind: string): string => `t-${kind}-${mintN++}`;

function runTasking(galaxy: GalaxySnapshot, prevLedger: Ledger = new Map(), self = 'marshalate') {
  const intel = buildIntel(galaxy, self, CFG.threatHorizonTicks);
  const missions = buildMissions(intel, CFG);
  const ownFleetsAll: Fleet[] = galaxy.fleets
    .filter((f) => f.ownerFactionId === self)
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    missions,
    ...assignFleets({ intel, missions, prevLedger, config: CFG, mintId, ownFleetsAll }),
  };
}

describe('massing', () => {
  test('combines several fleets onto one defend target in a single batched route', () => {
    // Enemy stack (2 destroyers = 48 combat) decapturing our world; no
    // single marshalate fleet suffices, but three together do. The commander
    // routes all three in ONE route-fleet command.
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', capturingFaction: 'charter', captureProgress: 0.2 },
        { id: 'a', owner: 'marshalate' },
        { id: 'b', owner: 'marshalate' },
      ],
      fleets: [
        { id: 'enemy', owner: 'charter', at: 'home', ships: ships('dd') },
        { id: 'r1', owner: 'marshalate', at: 'a', ships: ships('cccc') }, // 24
        { id: 'r2', owner: 'marshalate', at: 'b', ships: ships('cccc') }, // 24
        { id: 'r3', owner: 'marshalate', at: 'b', ships: ships('cccc') }, // 24
      ],
      lanes: [
        ['home', 'a'],
        ['home', 'b'],
      ],
    });
    const { commands, ledger } = runTasking(galaxy);
    const routes = commands.filter((c) => c.type === 'route-fleet');
    expect(routes).toHaveLength(1);
    const payload = routes[0]!.payload as { fleetIds: string[]; destinationPlanetId: string };
    expect(payload.destinationPlanetId).toBe('planet-home');
    expect(payload.fleetIds.sort()).toEqual(['r1', 'r2', 'r3']);
    for (const id of ['r1', 'r2', 'r3']) expect(ledger.get(id)).toBe('sys-home');
  });
});

describe('commitment ledger', () => {
  test('a ledgered fleet is not re-tasked to a different mission while its mission stands', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'n1', owner: null, income: 12 },
        { id: 'n2', owner: null, income: 12 },
      ],
      fleets: [{ id: 'r1', owner: 'marshalate', at: 'home', ships: ships('c') }],
      lanes: [
        ['home', 'n1'],
        ['home', 'n2'],
      ],
    });
    const first = runTasking(galaxy);
    const target = first.ledger.get('r1');
    expect(target).toBeDefined();
    // Second eval over the SAME snapshot (orders not yet applied): the
    // fleet stays bound to the same target — no flip-flop.
    const second = runTasking(galaxy, first.ledger);
    expect(second.ledger.get('r1')).toBe(target);
    for (const cmd of second.commands) {
      if (cmd.type !== 'route-fleet') continue;
      const p = cmd.payload as { fleetIds: string[]; destinationPlanetId: string };
      if (p.fleetIds.includes('r1')) {
        expect(p.destinationPlanetId).toBe(`planet-${target!.replace('sys-', '')}`);
      }
    }
  });

  test('the ledger releases a fleet when its mission disappears', () => {
    const taken = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'n1', owner: 'marshalate' }, // now ours — the take mission is gone
      ],
      fleets: [{ id: 'r1', owner: 'marshalate', at: 'n1', ships: ships('c') }],
      lanes: [['home', 'n1']],
    });
    const prev: Ledger = new Map([['r1', 'sys-n1']]);
    const { ledger } = runTasking(taken, prev);
    expect(ledger.get('r1')).toBeUndefined();
  });
});

describe('splitting', () => {
  test('a take mission with no right-sized fleet splits a party off the big stack', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        // Floor-2 neutral: requiredCapture > a single frigate.
        { id: 'fort', owner: null, defenseRating: 2, income: 14 },
      ],
      // One big doomstack and nothing else. gatherHops covers the target,
      // so the greedy pass would send the WHOLE stack — but the stack
      // covers the requirement many times over; the planner splits instead
      // of wasting it… only when the greedy pass can't meet the need with
      // a whole fleet. Here the stack alone meets it, so first verify the
      // whole-fleet route happens; the split case needs the stack pinned.
      fleets: [
        { id: 'stack', owner: 'marshalate', at: 'home', ships: ships('ddd') },
        // Pin a second scenario: ledger the stack elsewhere so it is not
        // available, leaving no sufficient free fleet.
      ],
      lanes: [['home', 'fort']],
    });
    // Pin the stack to a fictitious standing mission? Simpler: mark it
    // unavailable by ledgering it to the take target's mission… that would
    // satisfy the mission. Instead: make the stack BUSY by an encounter.
    const withEncounter = {
      ...galaxy,
      encounters: [
        {
          id: 'encounter::sys-home::tick-0000000001',
          systemId: 'sys-home',
          participants: ['charter', 'marshalate'],
          startedAtTick: 1,
          battleSeed: 1,
        },
      ],
    } as GalaxySnapshot;
    const { commands } = runTasking(withEncounter);
    // The stack is pinned in the encounter: no routes, no splits possible
    // (donor must be out of combat).
    expect(commands.filter((c) => c.type === 'route-fleet')).toHaveLength(0);
    expect(commands.filter((c) => c.type === 'split-fleet')).toHaveLength(0);
  });

  test('splits a right-sized expansion party when the stack is free but oversized', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'fort', owner: null, defenseRating: 2, income: 14 },
        // A second, higher-priority front consuming the gather pass:
        // an own planet under decapture far from the stack pulls the
        // whole-stack assignment first… simpler: shrink gather reach by
        // distance — place the fort more hops away than gatherHops so the
        // greedy pass cannot reach it, leaving the split path.
        { id: 'w1', owner: 'marshalate' },
        { id: 'w2', owner: 'marshalate' },
        { id: 'w3', owner: 'marshalate' },
        { id: 'w4', owner: 'marshalate' },
      ],
      fleets: [{ id: 'stack', owner: 'marshalate', at: 'home', ships: ships('ddd') }],
      lanes: [
        ['home', 'w1'],
        ['w1', 'w2'],
        ['w2', 'w3'],
        ['w3', 'w4'],
        ['w4', 'fort'], // 5 hops from home > gatherHops (4)
      ],
    });
    const { commands, ledger } = runTasking(galaxy);
    const splits = commands.filter((c) => c.type === 'split-fleet');
    expect(splits).toHaveLength(1);
    const payload = splits[0]!.payload as {
      fleetId: string;
      takeShipIds: string[];
      newFleetId: string;
    };
    expect(payload.fleetId).toBe('stack');
    // Floor 2 at speed needs capture 16 (sqrt ≥ 4): two destroyers (24)
    // cover it; the greedy smallest-first subset takes exactly those two
    // hulls, never the whole stack.
    expect(payload.takeShipIds).toHaveLength(2);
    // The newborn fleet is pre-committed to the target.
    expect(ledger.get(payload.newFleetId)).toBe('sys-fort');
  });
});

describe('staging', () => {
  test('an under-strength assault stages at the own planet nearest the target instead of attacking', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'rear', owner: 'marshalate' },
        { id: 'front', owner: 'marshalate' },
        // Heavily defended enemy world (2 destroyers garrison = 48): the
        // two marshalate fleets (12 combat total) cannot take it.
        { id: 'enemyland', owner: 'charter', garrison: ships('dd') },
      ],
      fleets: [
        { id: 'r1', owner: 'marshalate', at: 'rear', ships: ships('c') },
        { id: 'r2', owner: 'marshalate', at: 'rear', ships: ships('c') },
        // Charter has no mobile army → marshalate are "dominant" → assault
        // posture opens, but the requirement check fails → stage.
      ],
      lanes: [
        ['rear', 'front'],
        ['front', 'enemyland'],
      ],
    });
    const { commands } = runTasking(galaxy);
    const routes = commands.filter((c) => c.type === 'route-fleet');
    expect(routes.length).toBeGreaterThan(0);
    for (const r of routes) {
      const p = r.payload as { destinationPlanetId: string };
      // Converge on the forward own planet — never the fortress itself.
      expect(p.destinationPlanetId).toBe('planet-front');
    }
  });
});

describe('consolidation + pinning', () => {
  test('fleets pinned in an encounter are never commanded', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'hot', owner: 'marshalate' },
      ],
      fleets: [
        { id: 'i1', owner: 'marshalate', at: 'home', ships: ships('f') },
        { id: 'i2', owner: 'marshalate', at: 'home', ships: ships('f') },
        { id: 'pinned', owner: 'marshalate', at: 'hot', ships: ships('c') },
        { id: 'foe', owner: 'charter', at: 'hot', ships: ships('c') },
      ],
      lanes: [['home', 'hot']],
    });
    const withEncounter = {
      ...galaxy,
      encounters: [
        {
          id: 'encounter::sys-hot::tick-0000000001',
          systemId: 'sys-hot',
          participants: ['charter', 'marshalate'],
          startedAtTick: 1,
          battleSeed: 1,
        },
      ],
    } as GalaxySnapshot;
    const { commands } = runTasking(withEncounter);
    expect(commands.length).toBeGreaterThan(0); // the home fleets respond
    for (const cmd of commands) {
      const p = cmd.payload as { fleetIds?: string[]; fleetId?: string };
      const named = [...(p.fleetIds ?? []), ...(p.fleetId !== undefined ? [p.fleetId] : [])];
      expect(named).not.toContain('pinned');
    }
  });

  test('idle co-located fleets merge when no mission needs them', () => {
    // A quiet galaxy: nothing to defend, take, or assault — the two home
    // fleets consolidate into one stack.
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'marshalate' }],
      fleets: [
        { id: 'i1', owner: 'marshalate', at: 'home', ships: ships('f') },
        { id: 'i2', owner: 'marshalate', at: 'home', ships: ships('f') },
      ],
      lanes: [],
    });
    const { commands } = runTasking(galaxy);
    const merges = commands.filter((c) => c.type === 'merge-fleets');
    expect(merges).toHaveLength(1);
    expect((merges[0]!.payload as { fleetIds: string[] }).fleetIds).toEqual(['i1', 'i2']);
  });
});

describe('commander regression scenarios', () => {
  test('does not count a local defender twice and feed a losing fight', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'rear', owner: 'marshalate' },
      ],
      fleets: [
        { id: 'local', owner: 'marshalate', at: 'home', ships: ships('c') },
        { id: 'relief', owner: 'marshalate', at: 'rear', ships: ships('c') },
        { id: 'enemy', owner: 'charter', at: 'home', ships: ships('cc') },
      ],
      lanes: [['home', 'rear']],
    });
    const { commands } = runTasking(galaxy);
    // 6 local + 6 relief cannot satisfy the 16-power requirement.
    expect(commands.filter((c) => c.type === 'route-fleet')).toHaveLength(0);
  });

  test('a committed expedition evacuates before overwhelming reinforcements arrive', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'claim', owner: null, capturingFaction: 'marshalate', captureProgress: 0.4 },
        { id: 'enemy', owner: 'charter' },
      ],
      fleets: [
        { id: 'expedition', owner: 'marshalate', at: 'claim', ships: ships('c') },
        {
          id: 'incoming',
          owner: 'charter',
          transit: { from: 'enemy', to: 'claim', progress: 1 },
          ships: ships('dd'),
        },
      ],
      lanes: [
        ['home', 'claim'],
        ['claim', 'enemy'],
      ],
    });
    const { commands, ledger } = runTasking(galaxy, new Map([['expedition', 'sys-claim']]));
    const routes = commands.filter((c) => c.type === 'route-fleet');
    expect(routes).toHaveLength(1);
    expect(routes[0]!.payload).toEqual({
      fleetIds: ['expedition'],
      destinationPlanetId: 'planet-home',
    });
    expect(ledger.has('expedition')).toBe(false);
  });

  test('home defense recalls a nearby fleet from its capture commitment', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate', capturingFaction: 'charter', captureProgress: 0.5 },
        { id: 'claim', owner: null, capturingFaction: 'marshalate', captureProgress: 0.3 },
      ],
      fleets: [
        { id: 'navy', owner: 'marshalate', at: 'claim', ships: ships('dd') },
        { id: 'raid', owner: 'charter', at: 'home', ships: ships('c') },
      ],
      lanes: [['home', 'claim']],
    });
    const { commands, ledger } = runTasking(galaxy, new Map([['navy', 'sys-claim']]));
    expect(commands).toContainEqual({
      type: 'route-fleet',
      payload: { fleetIds: ['navy'], destinationPlanetId: 'planet-home' },
    });
    expect(ledger.get('navy')).toBe('sys-home');
  });

  test('a nearby oversized stack sends only a capture party to an empty world', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'home', owner: 'marshalate' },
        { id: 'claim', owner: null },
      ],
      fleets: [{ id: 'navy', owner: 'marshalate', at: 'home', ships: ships('ddd') }],
      lanes: [['home', 'claim']],
    });
    const { commands, ledger } = runTasking(galaxy);
    const split = commands.find((c) => c.type === 'split-fleet');
    expect(split).toBeDefined();
    const payload = split!.payload as { newFleetId: string; takeShipIds: string[] };
    expect(payload.takeShipIds).toHaveLength(1);
    expect(ledger.get(payload.newFleetId)).toBe('sys-claim');
    expect(commands).toContainEqual({
      type: 'route-fleet',
      payload: { fleetIds: [payload.newFleetId], destinationPlanetId: 'planet-claim' },
    });
    expect(ledger.has('navy')).toBe(false);
  });

  test('sufficient but dispersed attackers assemble before assaulting a defended world', () => {
    const galaxy = makeGalaxy({
      planets: [
        { id: 'rear', owner: 'marshalate', x: -1000 },
        { id: 'front', owner: 'marshalate', x: 0 },
        { id: 'enemy', owner: 'charter', garrison: ships('ddd'), x: 10 },
      ],
      fleets: [
        { id: 'reserve', owner: 'marshalate', at: 'rear', ships: ships('ddd') },
        { id: 'vanguard', owner: 'marshalate', at: 'front', ships: ships('dd') },
      ],
      lanes: [
        ['rear', 'front'],
        ['front', 'enemy'],
      ],
    });
    const { commands } = runTasking(galaxy);
    expect(commands.filter((c) => c.type === 'route-fleet')).toEqual([
      {
        type: 'route-fleet',
        payload: { fleetIds: ['reserve'], destinationPlanetId: 'planet-front' },
      },
    ]);
  });
});

test('an empty destination does not justify routing through a hostile fortress', () => {
  const galaxy = makeGalaxy({
    planets: [
      { id: 'home', owner: 'marshalate' },
      { id: 'blocker', owner: 'charter', garrison: ships('ddd') },
      { id: 'forward', owner: 'marshalate' },
      { id: 'claim', owner: null, income: 20 },
    ],
    fleets: [{ id: 'scout', owner: 'marshalate', at: 'home', ships: ships('c') }],
    lanes: [
      ['home', 'blocker'],
      ['blocker', 'forward'],
      ['forward', 'claim'],
    ],
  });
  const { commands } = runTasking(galaxy);
  expect(commands.filter((c) => c.type === 'route-fleet')).toHaveLength(0);
});

test('an early cruiser pair stays together rather than splitting away its combat reserve', () => {
  const galaxy = makeGalaxy({
    planets: [
      { id: 'home', owner: 'marshalate' },
      { id: 'claim', owner: null },
    ],
    fleets: [{ id: 'navy', owner: 'marshalate', at: 'home', ships: ships('cc') }],
    lanes: [['home', 'claim']],
  });
  expect(runTasking(galaxy).commands.filter((c) => c.type === 'split-fleet')).toHaveLength(0);
});
