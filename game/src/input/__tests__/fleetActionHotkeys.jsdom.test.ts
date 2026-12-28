// @vitest-environment jsdom
//
// `createFleetActionHotkeys` — coverage for the galaxy fleet-command hotkeys
// (G / D / S / Delete / Backspace / F; galaxy-commands.md). jsdom because the
// module attaches a `keydown` listener to a target (default `window`).
//
// Pinned behaviours:
//   - `G` merges every ≥2-fleet co-located group within the selection.
//   - `D` splits the sub-selected ships out, or 50/50 when none are picked.
//   - `S` always 50/50-splits the single selected fleet.
//   - `Delete` / `Backspace` cancel the in-transit subset of the selection.
//   - `F` deploys the selected owned planet's garrison.
//   - All bindings no-op (and don't preventDefault) on a failed precondition,
//     while a textbox is focused, or while `isInputBlocked()` is true.

import { afterEach, describe, expect, test, vi } from 'vitest';

import type {
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';
import type { Selection } from '@galaxy/selectionStore';

import { createFleetActionHotkeys, type FleetActionHotkeys } from '../fleetActionHotkeys';
import type { GalaxyLocalCommand } from '../galaxyHandlers';

const LOCAL: FactionId = 'marshalate';
const ENEMY: FactionId = 'charter';

function ship(id: string): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function dockedFleet(
  id: FleetId,
  systemId: string,
  shipIds: readonly string[],
  owner: FactionId = LOCAL,
): Fleet {
  return {
    id,
    ownerFactionId: owner,
    location: { kind: 'docked', systemId },
    ships: shipIds.map(ship),
  };
}

function transitFleet(id: FleetId, owner: FactionId = LOCAL): Fleet {
  return {
    id,
    ownerFactionId: owner,
    location: {
      kind: 'transit',
      fromSystemId: 'a',
      toSystemId: 'b',
      transitProgress: 1,
    },
    ships: [ship(`${id}-s0`)],
  };
}

function planet(id: PlanetId, owner: FactionId | null, garrisonShipIds: readonly string[]): Planet {
  return {
    id,
    systemId: `sys-${id}`,
    ownerId: owner,
    production: { queue: [] },
    garrison: garrisonShipIds.map(ship),
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function galaxyOf(fleets: readonly Fleet[]): GalaxyState {
  return { fleets } as unknown as GalaxyState;
}

type Harness = {
  readonly keymap: FleetActionHotkeys;
  readonly submit: ReturnType<typeof vi.fn>;
  readonly mintFleetId: ReturnType<typeof vi.fn>;
  readonly selectFleet: ReturnType<typeof vi.fn>;
};

let active: FleetActionHotkeys | null = null;
afterEach(() => {
  active?.dispose();
  active = null;
});

function setup(opts: {
  selection: Selection;
  fleets?: readonly Fleet[];
  planets?: Record<string, Planet>;
  selectedShipIds?: ReadonlySet<ShipInstanceId>;
  isInputBlocked?: () => boolean;
}): Harness {
  const submit = vi.fn<(cmd: GalaxyLocalCommand) => void>();
  let n = 0;
  const mintFleetId = vi.fn<() => FleetId>(() => `new-fleet-${n++}`);
  const selectFleet = vi.fn<(fleetId: FleetId) => void>();
  const planets = opts.planets ?? {};
  const keymap = createFleetActionHotkeys({
    getSelection: () => opts.selection,
    getGalaxy: () => galaxyOf(opts.fleets ?? []),
    getPlanet: (id) => planets[id],
    getSelectedShipIds: () => opts.selectedShipIds ?? new Set<ShipInstanceId>(),
    localFactionId: LOCAL,
    mintFleetId,
    submit,
    selectFleet,
    ...(opts.isInputBlocked !== undefined ? { isInputBlocked: opts.isInputBlocked } : {}),
  });
  active = keymap;
  return { keymap, submit, mintFleetId, selectFleet };
}

function press(code: string, target: EventTarget = window): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { code, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

// -----------------------------------------------------------------------------
// G — merge
// -----------------------------------------------------------------------------

describe('G — merge', () => {
  test('merges each co-located ≥2 group; one command per group', () => {
    const fleets = [
      dockedFleet('f2', 'sysA', ['a']),
      dockedFleet('f1', 'sysA', ['b']),
      dockedFleet('f3', 'sysB', ['c']),
      dockedFleet('f4', 'sysB', ['d']),
    ];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1', 'f2', 'f3', 'f4'] },
      fleets,
    });
    const e = press('KeyG');
    expect(e.defaultPrevented).toBe(true);
    expect(submit).toHaveBeenCalledTimes(2);
    // Groups in ascending systemId; fleetIds sorted ascending (survivor head).
    expect(submit).toHaveBeenNthCalledWith(1, {
      scope: { kind: 'galaxy' },
      type: 'merge-fleets',
      payload: { fleetIds: ['f1', 'f2'] },
    });
    expect(submit).toHaveBeenNthCalledWith(2, {
      scope: { kind: 'galaxy' },
      type: 'merge-fleets',
      payload: { fleetIds: ['f3', 'f4'] },
    });
  });

  test('no-op when no two selected fleets share a system', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a']), dockedFleet('f2', 'sysB', ['b'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1', 'f2'] },
      fleets,
    });
    const e = press('KeyG');
    expect(submit).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  test('enemy fleets are excluded from merge groups', () => {
    const fleets = [
      dockedFleet('f1', 'sysA', ['a'], LOCAL),
      dockedFleet('f2', 'sysA', ['b'], ENEMY),
    ];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1', 'f2'] },
      fleets,
    });
    press('KeyG');
    expect(submit).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// D / S — split
// -----------------------------------------------------------------------------

describe('D — split selected ships (fallback half)', () => {
  test('splits the sub-selected proper subset', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b', 'c', 'd'])];
    const { submit, mintFleetId } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
      selectedShipIds: new Set(['c', 'a']),
    });
    const e = press('KeyD');
    expect(e.defaultPrevented).toBe(true);
    expect(mintFleetId).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'split-fleet',
      payload: { fleetId: 'f1', takeShipIds: ['a', 'c'], newFleetId: 'new-fleet-0' },
    });
  });

  test('falls back to a 50/50 split when nothing is sub-selected', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b', 'c', 'd'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
    });
    press('KeyD');
    // splitHalfTakeShipIds → lower-id half of 4 = first 2 sorted ids.
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'split-fleet',
      payload: { fleetId: 'f1', takeShipIds: ['a', 'b'], newFleetId: 'new-fleet-0' },
    });
  });

  test('selecting ALL ships falls back to half (would empty the source)', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
      selectedShipIds: new Set(['a', 'b']),
    });
    press('KeyD');
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'split-fleet',
      payload: { fleetId: 'f1', takeShipIds: ['a'], newFleetId: 'new-fleet-0' },
    });
  });

  test('no-op for a single-ship fleet (cannot split)', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
    });
    const e = press('KeyD');
    expect(submit).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  test('no-op when fleet is in transit (reorg disabled)', () => {
    const fleets = [transitFleet('f1')];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
    });
    press('KeyD');
    expect(submit).not.toHaveBeenCalled();
  });

  test('no-op for a multi-fleet selection', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b']), dockedFleet('f2', 'sysA', ['c', 'd'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1', 'f2'] },
      fleets,
    });
    press('KeyD');
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('S — split half', () => {
  test('always 50/50-splits the single selected fleet', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b', 'c', 'd'])];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
      // Sub-selection is IGNORED by S.
      selectedShipIds: new Set(['d']),
    });
    press('KeyS');
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'split-fleet',
      payload: { fleetId: 'f1', takeShipIds: ['a', 'b'], newFleetId: 'new-fleet-0' },
    });
  });

  test('no-op for an enemy fleet', () => {
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b'], ENEMY)];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets,
    });
    press('KeyS');
    expect(submit).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// Delete / Backspace — cancel route
// -----------------------------------------------------------------------------

describe('Delete / Backspace — cancel route', () => {
  test('cancels the in-transit owned subset', () => {
    const fleets = [
      transitFleet('f1'),
      dockedFleet('f2', 'sysA', ['x']), // docked → filtered out by helper
    ];
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1', 'f2'] },
      fleets,
    });
    const e = press('Delete');
    expect(e.defaultPrevented).toBe(true);
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'cancel-route',
      payload: { fleetIds: ['f1'] },
    });
  });

  test('Backspace is an alias for Delete', () => {
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [transitFleet('f1')],
    });
    press('Backspace');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  test('no-op when no selected fleet is in transit', () => {
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a'])],
    });
    const e = press('Delete');
    expect(submit).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// F — deploy garrison
// -----------------------------------------------------------------------------

describe('F — deploy garrison', () => {
  test('deploys the selected owned planet garrison', () => {
    const { submit, mintFleetId } = setup({
      selection: { kind: 'planet', planetId: 'p1' },
      planets: { p1: planet('p1', LOCAL, ['g0', 'g1']) },
    });
    const e = press('KeyF');
    expect(e.defaultPrevented).toBe(true);
    expect(mintFleetId).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'deploy-garrison',
      payload: { planetId: 'p1', newFleetId: 'new-fleet-0' },
    });
  });

  test('auto-selects the just-deployed fleet', () => {
    const { selectFleet } = setup({
      selection: { kind: 'planet', planetId: 'p1' },
      planets: { p1: planet('p1', LOCAL, ['g0', 'g1']) },
    });
    press('KeyF');
    expect(selectFleet).toHaveBeenCalledExactlyOnceWith('new-fleet-0');
  });

  test('does not switch selection on a no-op deploy', () => {
    const { selectFleet } = setup({
      selection: { kind: 'planet', planetId: 'p1' },
      planets: { p1: planet('p1', ENEMY, ['g0']) },
    });
    press('KeyF');
    expect(selectFleet).not.toHaveBeenCalled();
  });

  test('no-op for an enemy planet', () => {
    const { submit } = setup({
      selection: { kind: 'planet', planetId: 'p1' },
      planets: { p1: planet('p1', ENEMY, ['g0']) },
    });
    press('KeyF');
    expect(submit).not.toHaveBeenCalled();
  });

  test('no-op when garrison is empty', () => {
    const { submit } = setup({
      selection: { kind: 'planet', planetId: 'p1' },
      planets: { p1: planet('p1', LOCAL, []) },
    });
    press('KeyF');
    expect(submit).not.toHaveBeenCalled();
  });

  test('no-op when a fleet is selected (wrong selection kind)', () => {
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a', 'b'])],
    });
    press('KeyF');
    expect(submit).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// Suppression: editable target, input-blocked, unknown keys, dispose
// -----------------------------------------------------------------------------

describe('suppression', () => {
  test('does not fire while a textbox is focused', () => {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a', 'b'])],
    });
    press('KeyS', input);
    expect(submit).not.toHaveBeenCalled();
    input.remove();
  });

  test('does not fire while isInputBlocked() is true', () => {
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a', 'b'])],
      isInputBlocked: () => true,
    });
    press('KeyS');
    expect(submit).not.toHaveBeenCalled();
  });

  test('ignores unrelated keys', () => {
    const { submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a', 'b'])],
    });
    const e = press('KeyQ');
    expect(submit).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  test('dispose() detaches the listener', () => {
    const { keymap, submit } = setup({
      selection: { kind: 'fleet', fleetIds: ['f1'] },
      fleets: [dockedFleet('f1', 'sysA', ['a', 'b'])],
    });
    keymap.dispose();
    press('KeyS');
    expect(submit).not.toHaveBeenCalled();
  });
});
