// @vitest-environment node
//
// UX (live fleet HP in galaxy view) — `overlayActiveBattles` builds the
// presentation-only `GalaxyState` the galaxy HUD reads while a battle is
// ongoing: fleets/garrisons in a contested system show their ships' live
// combat HP and destroyed ships disappear, mirroring the eventual
// `applyBattleResult` fold-back without touching sim state.

import { describe, expect, test } from 'vitest';

import type {
  Encounter,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';

import { overlayActiveBattles, type LiveBattleSample } from '../liveBattleOverlay';

function ship(id: string, current = 80, max = 80): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current, max }, xp: 0 };
}

function fleet(overrides: Partial<Fleet> = {}): Fleet {
  return {
    id: overrides.id ?? 'fleet-1',
    ownerFactionId: overrides.ownerFactionId ?? 'charter',
    location: overrides.location ?? { kind: 'docked', systemId: 'sys-a' },
    ships: overrides.ships ?? [ship('s-1')],
  };
}

function planet(overrides: Partial<Planet> = {}): Planet {
  return {
    id: overrides.id ?? 'planet-a',
    systemId: overrides.systemId ?? 'sys-a',
    ownerId: 'ownerId' in overrides ? (overrides.ownerId ?? null) : 'charter',
    production: overrides.production ?? { queue: [] },
    garrison: overrides.garrison ?? [],
    captureProgress: overrides.captureProgress ?? { factionId: null, progress: 0 },
    position: overrides.position ?? { x: 0, y: 0 },
  };
}

function encounter(overrides: Partial<Encounter> = {}): Encounter {
  return {
    id: overrides.id ?? 'enc-1',
    systemId: overrides.systemId ?? 'sys-a',
    participants: overrides.participants ?? ['charter', 'marshalate'],
    startedAtTick: overrides.startedAtTick ?? 0,
    battleSeed: overrides.battleSeed ?? 0xabc,
  };
}

function galaxy(overrides: Partial<GalaxyState> = {}): GalaxyState {
  return {
    tick: overrides.tick ?? 0,
    rngSeed: 0xdeadbeef,
    era: 'armistice',
    factions: [],
    planets: overrides.planets ?? [],
    fleets: overrides.fleets ?? [],
    hyperlanes: [],
    encounters: overrides.encounters ?? [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

function sample(
  ships: ReadonlyArray<[string, number, number]>,
  encounterIds: readonly string[] = ['enc-1'],
): LiveBattleSample {
  const m = new Map<ShipInstanceId, { current: number; max: number }>();
  for (const [id, current, max] of ships) m.set(id, { current, max });
  return { ships: m, encounterIds };
}

describe('overlayActiveBattles', () => {
  test('no active battles → returns the same reference (identity)', () => {
    const g = galaxy({ fleets: [fleet({ ships: [ship('s-1', 40)] })] });
    const out = overlayActiveBattles(g, sample([], []));
    expect(out).toBe(g);
  });

  test('active encounter but no correlated row → identity (spawn race)', () => {
    const g = galaxy({
      fleets: [fleet({ ships: [ship('s-1', 40)] })],
      encounters: [], // row hasn't landed yet
    });
    const out = overlayActiveBattles(g, sample([['s-1', 10, 80]], ['enc-1']));
    expect(out).toBe(g);
  });

  test('overlays live HP onto a contested fleet and removes dead ships', () => {
    const g = galaxy({
      fleets: [fleet({ id: 'f1', ships: [ship('s-1'), ship('s-2'), ship('s-3')] })],
      encounters: [encounter()],
    });
    // s-1 damaged, s-2 unchanged, s-3 absent (destroyed).
    const out = overlayActiveBattles(
      g,
      sample([
        ['s-1', 25, 80],
        ['s-2', 80, 80],
      ]),
    );
    expect(out).not.toBe(g);
    const ships = out.fleets[0]!.ships;
    expect(ships.map((s) => s.id)).toEqual(['s-1', 's-2']);
    expect(ships[0]!.hp).toEqual({ current: 25, max: 80 });
    // Untouched ship keeps its original object reference (no needless alloc).
    expect(ships[1]).toBe(g.fleets[0]!.ships[1]);
  });

  test('a fully-wiped fleet is dropped from the display', () => {
    const g = galaxy({
      fleets: [
        fleet({ id: 'f1', ships: [ship('s-1')] }),
        fleet({ id: 'f2', ownerFactionId: 'marshalate', ships: [ship('s-2')] }),
      ],
      encounters: [encounter()],
    });
    // f1's only ship survives; f2's only ship is gone.
    const out = overlayActiveBattles(g, sample([['s-1', 60, 80]]));
    expect(out.fleets.map((f) => f.id)).toEqual(['f1']);
  });

  test('overlays garrison ships on a contested planet', () => {
    const g = galaxy({
      planets: [planet({ garrison: [ship('g-1'), ship('g-2')] })],
      encounters: [encounter()],
    });
    // g-1 damaged, g-2 destroyed.
    const out = overlayActiveBattles(g, sample([['g-1', 12, 80]]));
    expect(out.planets[0]!.garrison.map((s) => s.id)).toEqual(['g-1']);
    expect(out.planets[0]!.garrison[0]!.hp).toEqual({ current: 12, max: 80 });
  });

  test('fleets/garrisons outside contested systems are untouched (by reference)', () => {
    const other = fleet({
      id: 'far',
      location: { kind: 'docked', systemId: 'sys-z' },
      ships: [ship('z-1', 30)],
    });
    const g = galaxy({
      fleets: [fleet({ id: 'f1', ships: [ship('s-1')] }), other],
      encounters: [encounter()],
    });
    const out = overlayActiveBattles(g, sample([['s-1', 50, 80]]));
    // Same-system fleet changed; far fleet passes through unchanged.
    expect(out.fleets.find((f) => f.id === 'far')).toBe(other);
  });

  test('in-transit fleets are never overlaid', () => {
    const transiting = fleet({
      id: 'mover',
      location: {
        kind: 'transit',
        fromSystemId: 'sys-a',
        toSystemId: 'sys-b',
        transitProgress: 3,
      },
      ships: [ship('s-1', 30)],
    });
    const g = galaxy({ fleets: [transiting], encounters: [encounter()] });
    const out = overlayActiveBattles(g, sample([['s-1', 5, 80]]));
    expect(out).toBe(g);
  });

  test('no real change (HP already matches, nothing dead) → identity', () => {
    const g = galaxy({
      fleets: [fleet({ ships: [ship('s-1', 80), ship('s-2', 80)] })],
      encounters: [encounter()],
    });
    const out = overlayActiveBattles(
      g,
      sample([
        ['s-1', 80, 80],
        ['s-2', 80, 80],
      ]),
    );
    expect(out).toBe(g);
  });

  test('churn memo: same galaxy + same sample signature → stable reference', () => {
    const g = galaxy({
      fleets: [fleet({ ships: [ship('s-1'), ship('s-2')] })],
      encounters: [encounter()],
    });
    const a = overlayActiveBattles(g, sample([['s-1', 25, 80]]));
    // Fresh sample object, identical content → memo returns the same result.
    const b = overlayActiveBattles(g, sample([['s-1', 25, 80]]));
    expect(b).toBe(a);
    // HP changes → new overlaid reference.
    const c = overlayActiveBattles(g, sample([['s-1', 24, 80]]));
    expect(c).not.toBe(a);
  });
});
