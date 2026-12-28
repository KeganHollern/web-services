import { describe, expect, test } from 'vitest';
import {
  buildCostForPlanet,
  buildTicksForPlanet,
  PLANET_UPGRADES,
  planetUpgradeCost,
} from '@core/balance';
import { seedTutorial } from '@core/scenarios/tutorial';
import type { GalaxyState, PlanetModifierId } from '@core/types';
import { applyCommandsInOrder } from '../../reducerOrder';
import type { GalaxyCommand, IssuedGalaxyCommand } from '../../commands';
import { hashGalaxyState } from '../../replay/canonicalize';
import { buildSavedGame, decodeBlob, encodeStoredRecord } from '@persistence/codec';
import { decodePacket, encodePacket } from '@session/encoding';

function galaxy(): GalaxyState {
  const base = seedTutorial(1, 'charter', 'marshalate');
  return {
    ...base,
    factions: base.factions.map((f) => ({ ...f, credits: 10000 })),
    planets: base.planets.map((p) => ({ ...p, modifiers: [] })),
  };
}
function issue(command: GalaxyCommand, factionId = 'charter'): IssuedGalaxyCommand {
  return { factionId, peerId: factionId, command };
}
function upgrade(modifierId: PlanetModifierId = 'trade-hub'): IssuedGalaxyCommand {
  return issue({ type: 'upgrade-planet', payload: { planetId: 'planet-00', modifierId } });
}
const build = (id: string) =>
  issue({
    type: 'queue-build',
    payload: {
      planetId: 'planet-00',
      shipTemplateId: 'cruiser',
      quantity: 1,
      newOrderIds: [id],
    },
  });

describe('planet infrastructure purchases', () => {
  test('never charges for a fortress on a world already at maximum defense', () => {
    const base = galaxy();
    const state = { ...base, planets: base.planets.map((p) => ({ ...p, defenseRating: 4 })) };
    const result = applyCommandsInOrder(state, [upgrade('fortress')], 1);
    expect(result.trace[0]!.reason).toBe('maximum-defense');
    expect(result.planets).toBe(state.planets);
    expect(result.factions).toBe(state.factions);
  });
  test.each(PLANET_UPGRADES)('buys %s once and charges the exact cost', (id) => {
    const before = galaxy();
    const r = applyCommandsInOrder(before, [upgrade(id), upgrade(id)], 1);
    expect(r.planets[0]!.modifiers).toEqual([id]);
    expect(r.factions.find((f) => f.id === 'charter')!.credits).toBe(10000 - planetUpgradeCost(id));
    expect(r.trace.map((t) => t.outcome)).toEqual(['applied', 'no-op']);
    expect(r.trace[1]!.reason).toBe('already-installed');
    expect(before.planets[0]!.modifiers).toEqual([]);
  });

  test('rejects unaffordable, hostile, missing and malformed purchases without changes', () => {
    const before = galaxy();
    const poor = { ...before, factions: before.factions.map((f) => ({ ...f, credits: 0 })) };
    const cases: [GalaxyState, IssuedGalaxyCommand, string][] = [
      [poor, upgrade(), 'insufficient-credits'],
      [before, { ...upgrade(), factionId: 'marshalate' }, 'not-owner'],
      [
        before,
        issue({ type: 'upgrade-planet', payload: { planetId: 'missing', modifierId: 'foundry' } }),
        'planet-not-found',
      ],
      [before, upgrade('bogus' as PlanetModifierId), 'invalid-payload'],
      [
        before,
        issue({ type: 'upgrade-planet', payload: null } as unknown as GalaxyCommand),
        'invalid-payload',
      ],
    ];
    for (const [state, command, reason] of cases) {
      const r = applyCommandsInOrder(state, [command], 1);
      expect(r.trace[0]!.reason).toBe(reason);
      expect(r.planets).toBe(state.planets);
      expect(r.factions).toBe(state.factions);
    }
  });

  test('blocks upgrades during capture, active battles and hostile arrivals', () => {
    const base = galaxy();
    const captured = {
      ...base,
      planets: base.planets.map((p) =>
        p.id === 'planet-00'
          ? { ...p, captureProgress: { factionId: 'marshalate', progress: 0.1 } }
          : p,
      ),
    };
    const battle = {
      ...base,
      encounters: [
        {
          id: 'battle',
          systemId: 'system-00',
          participants: ['charter', 'marshalate'],
          startedAtTick: 0,
          battleSeed: 1,
        },
      ],
    };
    const arrival = {
      ...base,
      fleets: [
        ...base.fleets,
        {
          id: 'enemy',
          ownerFactionId: 'marshalate',
          location: { kind: 'docked' as const, systemId: 'system-00' },
          ships: [],
        },
      ],
    };
    for (const state of [captured, battle, arrival]) {
      expect(applyCommandsInOrder(state, [upgrade()], 1).trace[0]!.reason).toBe('system-contested');
    }
  });

  test('preserves ordered races with construction and never changes existing orders', () => {
    const r = applyCommandsInOrder(
      galaxy(),
      [build('before'), upgrade('shipyard'), upgrade('foundry'), build('after')],
      1,
    );
    const p = r.planets[0]!;
    expect(p.production.queue[0]!.creditsPaid).toBe(600);
    expect(p.production.queue[0]!.ticksRemaining).toBe(1500);
    expect(p.production.queue[1]!.creditsPaid).toBe(buildCostForPlanet(p, 'cruiser'));
    expect(p.production.queue[1]!.ticksRemaining).toBe(buildTicksForPlanet(p, 'cruiser', 30));
    expect(p.modifiers).toEqual(['foundry', 'shipyard']);
  });

  test('shared treasury cannot overspend on two same-tick purchases', () => {
    const base = galaxy();
    const state = { ...base, factions: base.factions.map((f) => ({ ...f, credits: 1200 })) };
    const r = applyCommandsInOrder(state, [upgrade(), upgrade('shipyard')], 1);
    expect(r.trace.map((t) => t.outcome)).toEqual(['applied', 'no-op']);
    expect(r.factions.find((f) => f.id === 'charter')!.credits).toBe(0);
  });

  test('hashes traits immediately, independently of array order and economic effects', () => {
    const base = galaxy();
    const changed = {
      ...base,
      planets: base.planets.map((p) => ({ ...p, modifiers: ['sensor-array'] as const })),
    };
    expect(hashGalaxyState(0, base).hash).not.toBe(hashGalaxyState(0, changed).hash);
    const withMods = (mods: PlanetModifierId[]) => ({
      ...base,
      planets: base.planets.map((p) => ({ ...p, modifiers: mods })),
    });
    expect(hashGalaxyState(0, withMods(['foundry', 'shipyard'])).hash).toBe(
      hashGalaxyState(0, withMods(['shipyard', 'foundry'])).hash,
    );
  });

  test('purchases survive packet encoding and save/load', () => {
    const command = upgrade('repair-yard').command;
    const packet = {
      tick: 1,
      commands: [
        { ...command, scope: { kind: 'galaxy' as const }, issuedAtTick: 0, targetTick: 1 },
      ],
    };
    expect(decodePacket(encodePacket(packet))).toEqual(packet);
    const base = galaxy();
    const r = applyCommandsInOrder(base, [upgrade('repair-yard')], 1);
    const state = { ...base, planets: r.planets, factions: r.factions };
    const record = encodeStoredRecord(buildSavedGame(state, [], 'charter', 0));
    const loaded = decodeBlob(record.blob);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.save.payload.planets[0]!.modifiers).toEqual(['repair-yard']);
  });
});
