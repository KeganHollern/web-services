// @vitest-environment node
//
// Fleet panel pure-helper coverage.
//
// Same constraint as PlanetPanel.test.ts: exercising the Solid view from
// Vitest's resolver hits `solid-js/web`'s server stub. `src/ui/**` is
// coverage-exempt; render-coupled behavior is checked by hand, and this
// suite stays inside that boundary by pinning the pure helpers the panel
// re-uses for its render decisions:
//
//   - `countShipsByClass` — per-fleet class-count summary used in the
//     multi-fleet variant rows (galaxy-commands.md).
//   - `multiFleetHeaderText` — header summary text for marquee selection
//     ("N fleets selected · M ships total").
//   - `formatFleetLocation` — single-fleet header location label
//     (fleets.md).
//   - `eligibleMergeTargets` / `eligibleTransferTargets` — picker
//     eligibility filter.
//   - Constants the doc names directly (TESTID, FLASH_MS).
//   - `createFleetPanelState` — host-facing reactive seam.

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';
import type { Faction, Fleet, GalaxyState, ShipInstance } from '@core/types';

import {
  countShipsByClass,
  createFleetPanelState,
  eligibleMergeTargets,
  eligibleTransferTargets,
  FLEET_PANEL_TESTID,
  FLEET_REJECTION_FLASH_MS,
  formatFleetCounts,
  formatFleetLocation,
  multiFleetHeaderText,
  multiMergeGroups,
} from '../FleetPanel';

const CHARTER: Faction = {
  id: 'charter',
  name: SIDES.charter.name,
  color: SIDES.charter.color,
  credits: 1000,
  bankruptcy: { status: 'solvent', counter: 0 },
};
const MARSHALATE: Faction = {
  id: 'marshalate',
  name: SIDES.marshalate.name,
  color: SIDES.marshalate.color,
  credits: 1000,
  bankruptcy: { status: 'solvent', counter: 0 },
};

function ship(
  id: string,
  shipClass: 'frigate' | 'cruiser' | 'destroyer' = 'frigate',
): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function dockedFleet(
  id: string,
  ownerFactionId: string,
  systemId: string,
  ships: readonly ShipInstance[] = [ship(`${id}-s0`)],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

function transitFleet(
  id: string,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  transitProgress = 0,
  ships: readonly ShipInstance[] = [ship(`${id}-s0`)],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'transit', fromSystemId, toSystemId, transitProgress },
    ships,
  };
}

function makeGalaxy(
  opts: {
    fleets?: readonly Fleet[];
    planets?: GalaxyState['planets'];
  } = {},
): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [CHARTER, MARSHALATE],
    planets: opts.planets ?? [
      {
        id: 'planet-A',
        systemId: 'system-A',
        ownerId: 'charter',
        production: { queue: [] },
        garrison: [],
        captureProgress: { factionId: null, progress: 0 },
        position: { x: 0, y: 0 },
      },
      {
        id: 'planet-B',
        systemId: 'system-B',
        ownerId: null,
        production: { queue: [] },
        garrison: [],
        captureProgress: { factionId: null, progress: 0 },
        position: { x: 10, y: 0 },
      },
    ],
    fleets: opts.fleets ?? [],
    hyperlanes: [],
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

describe('FleetPanel — constants', () => {
  test('FLEET_PANEL_TESTID is the stable test-id prefix', () => {
    expect(FLEET_PANEL_TESTID).toBe('fleet-panel');
  });

  test('FLEET_REJECTION_FLASH_MS is 150 ms (galaxy-commands.md)', () => {
    expect(FLEET_REJECTION_FLASH_MS).toBe(150);
  });
});

describe('FleetPanel — countShipsByClass', () => {
  test('counts frigate / cruiser / destroyer separately and totals', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A', [
      ship('s1', 'frigate'),
      ship('s2', 'frigate'),
      ship('s3', 'cruiser'),
      ship('s4', 'destroyer'),
    ]);
    expect(countShipsByClass(fleet)).toEqual({
      frigate: 2,
      cruiser: 1,
      destroyer: 1,
      total: 4,
    });
  });

  test('all-frigate fleet', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A', [
      ship('s1', 'frigate'),
      ship('s2', 'frigate'),
      ship('s3', 'frigate'),
    ]);
    expect(countShipsByClass(fleet)).toEqual({
      frigate: 3,
      cruiser: 0,
      destroyer: 0,
      total: 3,
    });
  });
});

describe('FleetPanel — formatFleetCounts', () => {
  test('mixed-class fleet renders class summary + total', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A', [
      ship('s1', 'frigate'),
      ship('s2', 'cruiser'),
      ship('s3', 'cruiser'),
      ship('s4', 'destroyer'),
    ]);
    expect(formatFleetCounts(fleet)).toBe('1 F · 2 C · 1 D (4)');
  });

  test('single-class fleet omits empty classes', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A', [
      ship('s1', 'frigate'),
      ship('s2', 'frigate'),
      ship('s3', 'frigate'),
    ]);
    expect(formatFleetCounts(fleet)).toBe('3 F (3)');
  });
});

describe('FleetPanel — multiFleetHeaderText', () => {
  test('returns null when only one fleet is selected (a single fleet has its own header)', () => {
    const galaxy = makeGalaxy({
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
    });
    expect(multiFleetHeaderText(['fleet-1'], galaxy)).toBeNull();
  });

  test('returns null on empty selection', () => {
    expect(multiFleetHeaderText([], makeGalaxy())).toBeNull();
  });

  test('multi-fleet selection: "N fleets selected · M ships total"', () => {
    // Example: "3 fleets selected · 47 ships total"
    const galaxy = makeGalaxy({
      fleets: [
        dockedFleet('fleet-1', 'charter', 'system-A', [ship('s1'), ship('s2'), ship('s3')]),
        dockedFleet('fleet-2', 'charter', 'system-A', [ship('s4'), ship('s5')]),
        dockedFleet('fleet-3', 'charter', 'system-A', [ship('s6')]),
      ],
    });
    expect(multiFleetHeaderText(['fleet-1', 'fleet-2', 'fleet-3'], galaxy)).toBe(
      '3 fleets selected · 6 ships total',
    );
  });

  test('selected fleets that no longer exist in galaxy are dropped from the count', () => {
    // Defensive: if the reconciler hasn't run yet, ids in the selection
    // may reference dead fleets. The header only counts live fleets.
    const galaxy = makeGalaxy({
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A', [ship('s1'), ship('s2')])],
    });
    expect(multiFleetHeaderText(['fleet-1', 'fleet-ghost'], galaxy)).toBe(
      '1 fleets selected · 2 ships total',
    );
  });
});

describe('FleetPanel — formatFleetLocation', () => {
  test('docked fleet returns the system display name', () => {
    // The name comes from the game being played: here `system-00` is not
    // the main map's world of that id.
    const galaxy = makeGalaxy();
    const [planet] = galaxy.planets;
    const named = makeGalaxy({
      planets: [{ ...planet!, systemId: 'system-00', name: 'Somewhere' }],
    });
    const fleet = dockedFleet('fleet-1', 'charter', 'system-00');
    expect(formatFleetLocation(fleet, named)).toBe('Somewhere');
  });

  test('docked fleet falls back to the raw id for a system without a name', () => {
    // Synthetic test systems have no name; the header degrades
    // to the stable id rather than showing blank.
    const galaxy = makeGalaxy();
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A');
    expect(formatFleetLocation(fleet, galaxy)).toBe('system-A');
  });

  test('in-transit fleet returns "in transit: <from> → <to>, ETA <s>s"', () => {
    const galaxy = makeGalaxy();
    // System-A at (0,0), system-B at (10,0) → squared distance 100,
    // duration = ceil(100 / TRANSIT_TICKS_PER_SQDIST). With progress=0,
    // remaining = duration. We just check the label shape, not the
    // exact number of seconds (that depends on the transit-tuning
    // constant in tick.ts).
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0);
    const label = formatFleetLocation(fleet, galaxy);
    expect(label).toMatch(/^in transit: system-A → system-B, ETA \d+\.\d+s$/);
  });

  test('in-transit ETA decreases as transitProgress increases', () => {
    // Use planets far enough apart that the per-tick advance produces
    // a non-degenerate ETA (the default makeGalaxy() has system-A and
    // system-B 10 units apart, which under TRANSIT_TICKS_PER_SQDIST=100
    // yields a 1-tick transit and an ETA that floor-rounds to "0.0s"
    // for both early and late progress).
    const galaxy = makeGalaxy({
      planets: [
        {
          id: 'planet-A',
          systemId: 'system-A',
          ownerId: null,
          production: { queue: [] },
          garrison: [],
          captureProgress: { factionId: null, progress: 0 },
          position: { x: 0, y: 0 },
        },
        {
          id: 'planet-B',
          systemId: 'system-B',
          ownerId: null,
          production: { queue: [] },
          garrison: [],
          captureProgress: { factionId: null, progress: 0 },
          position: { x: 1000, y: 0 },
        },
      ],
    });
    const early = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0);
    const late = transitFleet('fleet-2', 'charter', 'system-A', 'system-B', 100);
    const earlySeconds = Number(/ETA (\d+\.\d+)s/.exec(formatFleetLocation(early, galaxy))![1]);
    const lateSeconds = Number(/ETA (\d+\.\d+)s/.exec(formatFleetLocation(late, galaxy))![1]);
    expect(lateSeconds).toBeLessThan(earlySeconds);
    expect(lateSeconds).toBeGreaterThanOrEqual(0);
  });

  test('transit with missing endpoint planets: ETA falls back to "—"', () => {
    const galaxy = makeGalaxy({ planets: [] });
    const fleet = transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0);
    expect(formatFleetLocation(fleet, galaxy)).toBe('in transit: system-A → system-B, ETA —');
  });
});

describe('FleetPanel — eligibleMergeTargets / eligibleTransferTargets', () => {
  test('returns empty for an in-transit source fleet', () => {
    const galaxy = makeGalaxy({
      fleets: [
        transitFleet('fleet-1', 'charter', 'system-A', 'system-B'),
        dockedFleet('fleet-2', 'charter', 'system-A'),
      ],
    });
    const source = galaxy.fleets[0]!;
    expect(eligibleMergeTargets(source, galaxy)).toEqual([]);
    expect(eligibleTransferTargets(source, galaxy)).toEqual([]);
  });

  test('lists other docked friendly fleets at the same system, excluding self', () => {
    const galaxy = makeGalaxy({
      fleets: [
        dockedFleet('fleet-1', 'charter', 'system-A'),
        dockedFleet('fleet-2', 'charter', 'system-A'),
        dockedFleet('fleet-3', 'charter', 'system-A'),
        // Different system — not eligible.
        dockedFleet('fleet-4', 'charter', 'system-B'),
        // Different faction — not eligible.
        dockedFleet('fleet-5', 'marshalate', 'system-A'),
        // In transit — not eligible.
        transitFleet('fleet-6', 'charter', 'system-A', 'system-B'),
      ],
    });
    const source = galaxy.fleets.find((f) => f.id === 'fleet-1')!;
    const merge = eligibleMergeTargets(source, galaxy).map((f) => f.id);
    expect(merge).toEqual(['fleet-2', 'fleet-3']);
    const transfer = eligibleTransferTargets(source, galaxy).map((f) => f.id);
    expect(transfer).toEqual(['fleet-2', 'fleet-3']);
  });

  test('returns empty when the source is the only friendly docked fleet at the system', () => {
    const galaxy = makeGalaxy({
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
    });
    expect(eligibleMergeTargets(galaxy.fleets[0]!, galaxy)).toEqual([]);
  });
});

describe('FleetPanel — multiMergeGroups', () => {
  test('returns one group per system that has 2+ docked fleets', () => {
    // Example: 3 fleets selected — 2 in system A, 1 in system B. The 2
    // in A become one merge group; B is dropped (no error).
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-A'),
      dockedFleet('fleet-2', 'charter', 'system-A'),
      dockedFleet('fleet-3', 'charter', 'system-B'),
    ];
    expect(multiMergeGroups(fleets)).toEqual([
      { systemId: 'system-A', fleetIds: ['fleet-1', 'fleet-2'] },
    ]);
  });

  test('returns multiple groups when several systems have 2+ fleets', () => {
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-A'),
      dockedFleet('fleet-2', 'charter', 'system-A'),
      dockedFleet('fleet-3', 'charter', 'system-B'),
      dockedFleet('fleet-4', 'charter', 'system-B'),
      dockedFleet('fleet-5', 'charter', 'system-C'),
    ];
    expect(multiMergeGroups(fleets)).toEqual([
      { systemId: 'system-A', fleetIds: ['fleet-1', 'fleet-2'] },
      { systemId: 'system-B', fleetIds: ['fleet-3', 'fleet-4'] },
    ]);
  });

  test('skips in-transit fleets (reducer rejects them per fleets.md)', () => {
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-A'),
      transitFleet('fleet-2', 'charter', 'system-A', 'system-B'),
    ];
    // Only one docked fleet at system-A — no merge.
    expect(multiMergeGroups(fleets)).toEqual([]);
  });

  test('in-transit fleets do not pad a group that already has 2+ docked', () => {
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-A'),
      dockedFleet('fleet-2', 'charter', 'system-A'),
      transitFleet('fleet-3', 'charter', 'system-A', 'system-B'),
    ];
    expect(multiMergeGroups(fleets)).toEqual([
      { systemId: 'system-A', fleetIds: ['fleet-1', 'fleet-2'] },
    ]);
  });

  test('returns [] when no system has 2+ docked fleets', () => {
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-A'),
      dockedFleet('fleet-2', 'charter', 'system-B'),
      dockedFleet('fleet-3', 'charter', 'system-C'),
    ];
    expect(multiMergeGroups(fleets)).toEqual([]);
  });

  test('returns [] for an empty input', () => {
    expect(multiMergeGroups([])).toEqual([]);
  });

  test('each group sorts fleetIds ascending (survivor = min id per fleets.md)', () => {
    const fleets = [
      dockedFleet('fleet-9', 'charter', 'system-A'),
      dockedFleet('fleet-2', 'charter', 'system-A'),
      dockedFleet('fleet-5', 'charter', 'system-A'),
    ];
    expect(multiMergeGroups(fleets)).toEqual([
      { systemId: 'system-A', fleetIds: ['fleet-2', 'fleet-5', 'fleet-9'] },
    ]);
  });

  test('groups themselves are sorted by systemId ascending (determinism)', () => {
    const fleets = [
      dockedFleet('fleet-1', 'charter', 'system-Z'),
      dockedFleet('fleet-2', 'charter', 'system-Z'),
      dockedFleet('fleet-3', 'charter', 'system-A'),
      dockedFleet('fleet-4', 'charter', 'system-A'),
      dockedFleet('fleet-5', 'charter', 'system-M'),
      dockedFleet('fleet-6', 'charter', 'system-M'),
    ];
    const groups = multiMergeGroups(fleets);
    expect(groups.map((g) => g.systemId)).toEqual(['system-A', 'system-M', 'system-Z']);
  });
});

describe('FleetPanel — createFleetPanelState', () => {
  test('defaults selection to { kind: "none" } and seeds galaxy', () => {
    createRoot((dispose) => {
      const galaxy = makeGalaxy();
      const state = createFleetPanelState({ initialGalaxy: galaxy });
      expect(state.galaxy()).toBe(galaxy);
      expect(state.selection()).toEqual({ kind: 'none' });
      dispose();
    });
  });

  test('initialSelection seeds the signal', () => {
    createRoot((dispose) => {
      const state = createFleetPanelState({
        initialGalaxy: makeGalaxy(),
        initialSelection: {
          kind: 'fleet',
          fleetIds: ['fleet-1', 'fleet-2'],
        },
      });
      expect(state.selection()).toEqual({
        kind: 'fleet',
        fleetIds: ['fleet-1', 'fleet-2'],
      });
      dispose();
    });
  });

  test('setGalaxy / setSelection update the signals', () => {
    createRoot((dispose) => {
      const state = createFleetPanelState({ initialGalaxy: makeGalaxy() });
      const next = makeGalaxy({
        fleets: [dockedFleet('fleet-X', 'charter', 'system-A')],
      });
      state.setGalaxy(next);
      expect(state.galaxy().fleets.length).toBe(1);

      state.setSelection({ kind: 'fleet', fleetIds: ['fleet-X'] });
      expect(state.selection()).toEqual({
        kind: 'fleet',
        fleetIds: ['fleet-X'],
      });

      dispose();
    });
  });

  test('ship multi-select / picker signals seed empty and survive setGalaxy bumps', () => {
    // Regression for the "Split / Transfer buttons stay disabled after
    // the user clicks ships" bug: hoisting these signals onto the
    // factory means a sim tick (which only mutates `galaxy`) cannot
    // reset the player's multi-select pick. If a future refactor moves
    // these back into the component body they'd appear identical at
    // the type level, but a galaxy bump that re-runs a parent reactive
    // scope would re-seed them — the ship rows would also tear down,
    // dropping the user's click between mousedown and mouseup. This
    // test pins the persistent shape; the DOM-stability half of the
    // fix (boolean / structural gating memos) is checked by hand, since
    // `src/ui/**` is coverage-exempt and `solid-js/web` routes through
    // its server stub under Vitest's default node resolver.
    createRoot((dispose) => {
      const galaxy = makeGalaxy({
        fleets: [
          dockedFleet('fleet-1', 'charter', 'system-A', [ship('s1'), ship('s2')]),
          dockedFleet('fleet-A', 'charter', 'system-A'),
          dockedFleet('fleet-B', 'charter', 'system-A'),
        ],
      });
      const state = createFleetPanelState({ initialGalaxy: galaxy });
      expect(state.selectedShipIds()).toEqual(new Set());
      expect(state.pickerMode()).toBe('none');
      expect(state.mergeTargets()).toEqual(new Set());
      expect(state.transferTarget()).toBeNull();
      expect(state.flashingButtonId()).toBeNull();

      state.setSelectedShipIds(new Set(['s1', 's2']));
      state.setPickerMode('transfer');
      state.setMergeTargets(new Set(['fleet-A']));
      state.setTransferTarget('fleet-B');
      state.setFlashingButtonId('split');

      // 30 consecutive `setGalaxy` bumps — the user's picks must
      // outlive every one of them.
      for (let tick = 1; tick <= 30; tick++) {
        state.setGalaxy({ ...galaxy, tick });
      }
      expect(state.selectedShipIds()).toEqual(new Set(['s1', 's2']));
      expect(state.pickerMode()).toBe('transfer');
      expect(state.mergeTargets()).toEqual(new Set(['fleet-A']));
      expect(state.transferTarget()).toBe('fleet-B');
      expect(state.flashingButtonId()).toBe('split');

      dispose();
    });
  });

  test('hoisted setters update their corresponding signals', () => {
    createRoot((dispose) => {
      const state = createFleetPanelState({ initialGalaxy: makeGalaxy() });

      state.setSelectedShipIds(new Set(['ship-X']));
      expect(state.selectedShipIds()).toEqual(new Set(['ship-X']));

      state.setPickerMode('merge');
      expect(state.pickerMode()).toBe('merge');

      state.setMergeTargets(new Set(['fleet-A', 'fleet-B']));
      expect(state.mergeTargets()).toEqual(new Set(['fleet-A', 'fleet-B']));

      state.setTransferTarget('fleet-C');
      expect(state.transferTarget()).toBe('fleet-C');
      state.setTransferTarget(null);
      expect(state.transferTarget()).toBeNull();

      state.setFlashingButtonId('transfer');
      expect(state.flashingButtonId()).toBe('transfer');
      state.setFlashingButtonId(null);
      expect(state.flashingButtonId()).toBeNull();

      dispose();
    });
  });
});
