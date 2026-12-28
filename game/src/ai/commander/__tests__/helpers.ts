// Hand-stamped mini-galaxy builders for the commander unit tests. Every
// collection is emitted id-sorted; positions default to a unit-spaced row so
// transit durations are small and predictable.

import { hpForClass } from '@core/balance';
import type {
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Hyperlane,
  Planet,
  PlanetModifierId,
  ShipClassId,
  ShipInstance,
} from '@core/types';

let shipCounter = 0;

export function ship(shipClass: ShipClassId, id?: string): ShipInstance {
  const max = hpForClass(shipClass);
  return {
    id: id ?? `ship-${String(shipCounter++).padStart(4, '0')}`,
    shipClass,
    hp: { current: max, max },
    xp: 0,
  };
}

/** 'f'/'c'/'d' per hull: ships('ffc') = 2 frigates + 1 cruiser. */
export function ships(spec: string): ShipInstance[] {
  const out: ShipInstance[] = [];
  for (const ch of spec) {
    out.push(ship(ch === 'f' ? 'frigate' : ch === 'c' ? 'cruiser' : 'destroyer'));
  }
  return out;
}

export type PlanetSpec = {
  readonly id: string;
  readonly owner?: FactionId | null;
  readonly income?: number;
  readonly defenseRating?: number;
  readonly garrison?: ShipInstance[];
  readonly occupationResistance?: number;
  readonly modifiers?: readonly PlanetModifierId[];
  readonly capturingFaction?: FactionId;
  readonly captureProgress?: number;
  readonly x?: number;
  readonly y?: number;
};

export type FleetSpec = {
  readonly id: string;
  readonly owner: FactionId;
  readonly at?: string; // docked system id
  readonly transit?: { from: string; to: string; progress: number };
  readonly ships: ShipInstance[];
};

export function makeGalaxy(opts: {
  readonly planets: readonly PlanetSpec[];
  readonly fleets?: readonly FleetSpec[];
  readonly lanes: ReadonlyArray<readonly [string, string]>;
  readonly credits?: Partial<Record<string, number>>;
  readonly tick?: number;
}): GalaxyState {
  const factions: Faction[] = ['charter', 'marshalate'].map((id) => ({
    id,
    name: id,
    color: '#fff',
    credits: opts.credits?.[id] ?? 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  }));

  const planets: Planet[] = opts.planets
    .map((p, i) => ({
      id: `planet-${p.id}`,
      systemId: `sys-${p.id}`,
      income: p.income ?? 8,
      defenseRating: p.defenseRating,
      occupationResistance: p.occupationResistance,
      modifiers: p.modifiers,
      ownerId: p.owner === undefined ? null : p.owner,
      production: { queue: [] },
      garrison: p.garrison ?? [],
      captureProgress: {
        factionId: p.capturingFaction ?? null,
        progress: p.captureProgress ?? 0,
      },
      position: { x: p.x ?? i * 10, y: p.y ?? 0 },
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  const fleets: Fleet[] = (opts.fleets ?? [])
    .map((f) => ({
      id: f.id,
      ownerFactionId: f.owner,
      location:
        f.transit !== undefined
          ? {
              kind: 'transit' as const,
              fromSystemId: `sys-${f.transit.from}`,
              toSystemId: `sys-${f.transit.to}`,
              transitProgress: f.transit.progress,
            }
          : { kind: 'docked' as const, systemId: `sys-${f.at!}` },
      ships: f.ships,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  const hyperlanes: Hyperlane[] = opts.lanes
    .map(([a, b]) => {
      const sa = `sys-${a}`;
      const sb = `sys-${b}`;
      const [lo, hi] = sa < sb ? [sa, sb] : [sb, sa];
      return { id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi };
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  return {
    tick: opts.tick ?? 0,
    rngSeed: 0xc0ffee,
    era: 'armistice',
    factions,
    planets,
    fleets,
    hyperlanes,
    encounters: [],
    techState: { charter: { researched: [] }, marshalate: { researched: [] } },
    victoryRule: 'eliminate',
  } as unknown as GalaxyState;
}
