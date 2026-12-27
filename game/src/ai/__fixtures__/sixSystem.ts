// Fixture of the AI determinism tests (ai.md).
//
// A pinned 6-system / 2-faction scenario with a predefined lane
// network and two starting fleets per side. Used by:
//   - `state-hash.test.ts` — drives a 600-tick Session and hashes the
//     resulting GalaxyState, asserts equality with a committed golden so any
//     determinism regression flips the gate.
//   - `command-stream.test.ts` — runs the same fixture twice in-process and
//     asserts the AiPeer's outbound byte stream is byte-identical between
//     runs.
//
// Why this is its own fixture (and not `seedArmistice`):
//   - The production scenario is 20 planets + RNG-jittered layout + an
//     edge-cap algorithm; it changes whenever balance or the layout
//     constants do. The CI canary needs a stable, hand-curated scenario
//     so the golden hash survives unrelated scenario tuning. Per ai.md the
//     fixture must be a fixed 6-system / 2-faction / pre-defined lane
//     topology.
//   - Six systems is a compact topology that exercises
//     expansion to neutrals, defense, pressure on
//     adjacent enemies, multi-hop routes, and merges at the home system.
//
// The archived weight constants below remain solely to preserve the recorded
// JSON fixture's input bytes. Commander does not consume them. Scenario and
// golden changes remain deliberate load-bearing fixture decisions under
// docs/determinism.md.
//
// Determinism contract (determinism.md / ai.md):
//   - Every collection emitted from this factory is `id`-sorted ascending.
//   - All positions / counts / ids are integer constants here; no RNG,
//     no wall-clock, no transcendentals.
//   - Lane endpoints are stored as `(a, b)` with `a < b`
//     lexicographically (`Hyperlane` in types.ts).

import { SIDES } from '@content/text/sides';
import { hpForClass } from '@core/balance';
import type {
  BankruptcyState,
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipClassId,
  ShipInstance,
} from '@core/types';

// ───────────────────────────────────────────────────────────────────────
// Identifiers — exported so tests can refer to them without restating
// the string literals (and any rename here surfaces at the call sites).
// ───────────────────────────────────────────────────────────────────────

export const SIX_SYSTEM_FACTIONS = {
  charter: 'charter' as FactionId,
  marshalate: 'marshalate' as FactionId,
};

export const SIX_SYSTEM_PLANET_IDS = [
  'planet-00',
  'planet-01',
  'planet-02',
  'planet-03',
  'planet-04',
  'planet-05',
] as const;

export const SIX_SYSTEM_SYSTEM_IDS = [
  'system-00',
  'system-01',
  'system-02',
  'system-03',
  'system-04',
  'system-05',
] as const;

// Historical metadata retained verbatim to preserve committed replay inputs.
// Commander does not consume these old scorer weights. They describe the
// archived scenario format, not an available decision policy.
export const SIX_SYSTEM_AI_WEIGHTS: Readonly<Record<string, number>> = {
  routeDefense: 200,
  routeExpansion: 80,
  routePressure: 50,
  routeConfidence: 30,
  routeHopPenalty: 5,
  routeSelfDockPenalty: -100,
  routeStickyTargetBonus: 100,
  routeBelowFloorPenalty: -120,
  buildBaseFrigate: 50,
  buildBaseCruiser: 30,
  buildBaseDestroyer: 10,
  buildThreatBonus: 100,
  buildTierUpBonus: 30,
  buildTierSkipPenalty: -50,
  buildHeadroomFloor: 200,
  buildHeadroomPenalty: -20,
  mergePerShip: 10,
  mergeBeatLocalBonus: 50,
  deployGarrisonThreshold: 2,
  mergeShipThreshold: 4,
  topNBudget: 3,
  // Structural levers, pinned to the core/balance.ts defaults so the canary
  // exercises the multi-hop expansion + deeper build queue. Bumping these in
  // lockstep with the recaptured golden is the documented
  // load-bearing-fixture change (docs/determinism.md).
  buildQueueDepth: 2,
  routeTargetsPerFleet: 6,
};

// ───────────────────────────────────────────────────────────────────────
// Topology — six planets on a straight 6×1 row spaced 100 units apart.
// Lanes form a chain (00-01-02-03-04-05) plus a long one (01-04),
// so the AI has a non-trivial multi-hop option from the start.
// ───────────────────────────────────────────────────────────────────────

type PlanetSpec = {
  readonly id: (typeof SIX_SYSTEM_PLANET_IDS)[number];
  readonly systemId: (typeof SIX_SYSTEM_SYSTEM_IDS)[number];
  readonly ownerId: FactionId | null;
  readonly x: number;
  readonly y: number;
};

// Ownership: each side gets two own planets (one home + one adjacent),
// the middle two are neutral. This guarantees:
//   - Expansion candidates exist on both sides from tick 0 (neutrals at
//     02 and 03 are adjacent to each side's "forward" planet).
//   - Pressure candidates emerge once a side has captured a neutral.
//   - The chain topology forces multi-hop routes for cross-galaxy moves.
const PLANET_SPECS: readonly PlanetSpec[] = [
  { id: 'planet-00', systemId: 'system-00', ownerId: 'charter', x: 0, y: 0 },
  { id: 'planet-01', systemId: 'system-01', ownerId: 'charter', x: 100, y: 0 },
  { id: 'planet-02', systemId: 'system-02', ownerId: null, x: 200, y: 0 },
  { id: 'planet-03', systemId: 'system-03', ownerId: null, x: 300, y: 0 },
  { id: 'planet-04', systemId: 'system-04', ownerId: 'marshalate', x: 400, y: 0 },
  { id: 'planet-05', systemId: 'system-05', ownerId: 'marshalate', x: 500, y: 0 },
];

// Lane network. Endpoints stored as `(a, b)` with `a < b`
// lexicographically (`Hyperlane` in types.ts). Chain + long lane:
//   00↔01, 01↔02, 02↔03, 03↔04, 04↔05, 01↔04
const HYPERLANE_SPECS: readonly { readonly a: string; readonly b: string }[] = [
  { a: 'system-00', b: 'system-01' },
  { a: 'system-01', b: 'system-02' },
  { a: 'system-01', b: 'system-04' }, // long lane
  { a: 'system-02', b: 'system-03' },
  { a: 'system-03', b: 'system-04' },
  { a: 'system-04', b: 'system-05' },
];

// Starting fleets per side. Two fleets each: a frigate+cruiser stack at
// home, plus a lone frigate at the forward planet. Numbers kept small
// so the 600-tick window doesn't drown the canary in econ noise.
const FRIGATE: ShipClassId = 'frigate';
const CRUISER: ShipClassId = 'cruiser';

const FLEET_SPECS: readonly {
  readonly id: string;
  readonly ownerFactionId: FactionId;
  readonly systemId: string;
  readonly ships: readonly { readonly shipClass: ShipClassId; readonly ordinal: number }[];
}[] = [
  {
    id: 'fleet-charter-home',
    ownerFactionId: 'charter',
    systemId: 'system-00',
    ships: [
      { shipClass: FRIGATE, ordinal: 0 },
      { shipClass: CRUISER, ordinal: 0 },
    ],
  },
  {
    id: 'fleet-charter-forward',
    ownerFactionId: 'charter',
    systemId: 'system-01',
    ships: [{ shipClass: FRIGATE, ordinal: 1 }],
  },
  {
    id: 'fleet-marshalate-forward',
    ownerFactionId: 'marshalate',
    systemId: 'system-04',
    ships: [{ shipClass: FRIGATE, ordinal: 1 }],
  },
  {
    id: 'fleet-marshalate-home',
    ownerFactionId: 'marshalate',
    systemId: 'system-05',
    ships: [
      { shipClass: FRIGATE, ordinal: 0 },
      { shipClass: CRUISER, ordinal: 0 },
    ],
  },
];

// Faction display fields kept consistent with `seedArmistice` so
// the era validates the same way. Credits use the ai.md-implied default
// (the canonical 500 from `core/balance.ts`'s `startingCredits`), inlined
// here for the same reason the weights are: the golden must not regress
// when economy.md balance numbers drift.
const STARTING_CREDITS_PINNED = 500;
const SOLVENT: BankruptcyState = { status: 'solvent', counter: 0 };

const ERA_FACTIONS: Readonly<Record<FactionId, { readonly name: string; readonly color: string }>> =
  {
    charter: { name: SIDES.charter.name, color: SIDES.charter.color },
    marshalate: { name: SIDES.marshalate.name, color: SIDES.marshalate.color },
  };

// ───────────────────────────────────────────────────────────────────────
// Factory — pure, parameterless. Returns a fresh `GalaxyState` instance
// every call so tests that mutate downstream state cannot leak across
// runs. (Tests still must not mutate the snapshot — the AI driver's
// contract is `Readonly<GalaxySnapshot>` — but defensive instancing is
// cheap and removes a class of test-isolation footguns.)
// ───────────────────────────────────────────────────────────────────────

export function createSixSystemGalaxy(): GalaxyState {
  const factions: readonly Faction[] = [buildFaction('charter'), buildFaction('marshalate')].sort(
    compareById,
  );

  const planets: readonly Planet[] = PLANET_SPECS.map(buildPlanet).sort(compareById);

  const hyperlanes: readonly Hyperlane[] = HYPERLANE_SPECS.map((h) => ({
    id: hyperlaneId(h.a, h.b),
    endpointASystemId: h.a,
    endpointBSystemId: h.b,
  })).sort(compareById);

  const fleets: readonly Fleet[] = FLEET_SPECS.map(buildFleet).sort(compareById);

  return {
    tick: 0,
    // Distinct from the session seed used by the determinism tests
    // (`0x5EED5` per ai.md) so collisions in derived RNG forks are
    // impossible. Kept here purely for `GalaxyState.rngSeed`'s schema
    // requirement — neither the AI nor the v1 galaxy reducer reads it
    // on the tick path.
    rngSeed: 0x6173ed,
    era: 'armistice',
    factions,
    planets,
    fleets,
    hyperlanes,
    encounters: [],
    techState: {
      charter: {},
      marshalate: {},
    },
    victoryRule: 'eliminate',
  };
}

function buildFaction(id: FactionId): Faction {
  const def = ERA_FACTIONS[id]!;
  return {
    id,
    name: def.name,
    color: def.color,
    credits: STARTING_CREDITS_PINNED,
    bankruptcy: SOLVENT,
  };
}

function buildPlanet(spec: PlanetSpec): Planet {
  return {
    id: spec.id,
    systemId: spec.systemId,
    ownerId: spec.ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: spec.x, y: spec.y },
  };
}

function buildFleet(spec: (typeof FLEET_SPECS)[number]): Fleet {
  const ships: ShipInstance[] = spec.ships.map((s) => {
    const max = hpForClass(s.shipClass);
    return {
      id: `ship-${spec.ownerFactionId}-${s.shipClass}-${s.ordinal}`,
      shipClass: s.shipClass,
      hp: { current: max, max },
      xp: 0,
    };
  });
  return {
    id: spec.id,
    ownerFactionId: spec.ownerFactionId,
    location: { kind: 'docked', systemId: spec.systemId },
    ships: ships.sort(compareById),
  };
}

function hyperlaneId(a: string, b: string): string {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  // Strip the `system-` prefix so the resulting `lane-NN-NN` reads the
  // same as `seedArmistice`'s production ids and the sorted order
  // is intuitive in test diffs.
  const loShort = lo.replace(/^system-/, '');
  const hiShort = hi.replace(/^system-/, '');
  return `lane-${loShort}-${hiShort}`;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
