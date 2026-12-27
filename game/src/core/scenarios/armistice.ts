// Scenario factory for the v1 *Armistice* era — produces the fresh
// `GalaxyState` the lobby's `bootstrapSession` hands to a new SP/MP session
// per lobby.md.
//
// Source-of-truth docs:
//   - galaxy.md (the map data, winning) and determinism.md
//   - lobby.md (`bootstrapSession` calls a `core/scenarios/*` factory; signature:
//     `seedArmistice(rngSeed, hostFactionId, guestFactionId)`)
//   - economy.md (`Faction.credits`, `startingCredits`)
//   - fleets.md (`Fleet` / `ShipInstance`, ship classes)
//
// Starting map:
//   The factory reads the authored map in `@content/map`: 40 hand-placed, named
//   worlds. Each faction opens on just TWO worlds joined by a lane, its home
//   world and one neighbour; the other 36 are neutral (a 2 / 2 / 36 split).
//   Positions, names, and ownership are content, not RNG — the only randomness
//   left in the factory is the two long-range lanes below.
//
// Determinism:
//   The authored map is a frozen static table (identical on every peer). The
//   single remaining `RngStream` (forked `layout:long-range`) drives only the
//   two strategic shortcut lanes. No `Math.random`, no transcendentals, no
//   wall-clock reads, no `Map`/`Set` iteration order dependencies. Output
//   collections are `id`-sorted ascending. Same `rngSeed` ⇒ bit-identical
//   `GalaxyState`; the *map* (positions / names / ownership) is identical across
//   all seeds — only the long-range lanes vary with the seed.
//
// Topology choice (lane network):
//   The fixed lanes are seeded first (`ROUTES` in `@content/map/routes`): a few
//   trunk routes plus the two faction home links. Then each planet links to its K = 3
//   nearest neighbors by squared distance; the adjacency is symmetrised; degree
//   is capped at 4 by dropping the longest edge that is NOT fixed until every planet
//   has ≤4 links, with a floor of 2. Two extra long-range lanes are added
//   between random non-adjacent pairs to break the strict locality of the
//   layout. The cap never severs a fixed lane, so the trunk routes and
//   home-pair links are guaranteed; everything else lands in [2, 4] degree.

import { hpForClass, startingCredits } from '../balance';
import { RngStream } from '../rng';
import type {
  BankruptcyState,
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipInstance,
} from '../types';
import { GALAXY_MAP, ROUTES, type GalaxyMapSystem } from '@content/map';
import { SIDES, type SideId } from '@content/text/sides';

// Canonical armistice era faction registry. The lobby hands over these ids;
// the factory validates inputs against the same registry rather than accepting
// arbitrary strings, since names + colors are era content.
const CHARTER_FACTION_ID = 'charter' satisfies SideId;
const MARSHALATE_FACTION_ID = 'marshalate' satisfies SideId;

// Lane network knobs. K_NEAREST is the per-planet seed count; cap at
// MAX_DEGREE after symmetrise; LONG_RANGE_LANES adds 2 strategic shortcuts.
const K_NEAREST = 3;
const MIN_DEGREE = 2;
const MAX_DEGREE = 4;
const LONG_RANGE_LANES = 2;

// Fleet composition: 2 frigates + 1 cruiser per side. `maxHp` is sourced
// from `core/balance.ts` `hpForClass` at fleet-build time (per the
// single-source-of-truth rule, economy.md / battle.md).
const STARTING_FLEET_COMPOSITION: readonly {
  readonly shipClass: ShipInstance['shipClass'];
  readonly count: number;
}[] = [
  { shipClass: 'frigate', count: 2 },
  { shipClass: 'cruiser', count: 1 },
];

const SOLVENT: BankruptcyState = { status: 'solvent', counter: 0 };

/**
 * Scenario factory for the v1 armistice era. Pure: the authored galaxy
 * map fixes positions / names / ownership identically on every peer, and the
 * same `rngSeed` deterministically yields the same long-range lanes (and hence
 * the same `GalaxyState`). See the top-of-file header for the layout,
 * ownership, and lane topology choices and their rationale.
 *
 * @param rngSeed         seed for the deterministic long-range-lane RNG
 *                        (forked from the lobby / session-boot rng).
 * @param hostFactionId   one of `'charter'` | `'marshalate'`.
 * @param guestFactionId  the other; must differ from `hostFactionId`.
 * @throws if either id is unknown or both ids match.
 */
export function seedArmistice(
  rngSeed: number,
  hostFactionId: FactionId,
  guestFactionId: FactionId,
): GalaxyState {
  validateFactionIds(hostFactionId, guestFactionId);

  const rng = new RngStream(rngSeed);
  const longRangeRng = rng.fork('layout:long-range');

  const planets = buildPlanets(GALAXY_MAP);
  const slots = GALAXY_MAP.map((s) => ({
    index: s.index,
    systemId: s.systemId,
    position: s.position,
  }));
  const hyperlanes = buildHyperlanes(slots, longRangeRng);

  const homeSystems = resolveHomeSystems();

  const factions: Faction[] = [
    buildFaction(CHARTER_FACTION_ID),
    buildFaction(MARSHALATE_FACTION_ID),
  ];

  const fleets: Fleet[] = [
    buildHomeFleet(CHARTER_FACTION_ID, homeSystems.charter),
    buildHomeFleet(MARSHALATE_FACTION_ID, homeSystems.marshalate),
  ];

  // Sorted iteration is enforced at consumption sites (e.g. seedBattle), but
  // emitting the collections already sorted keeps the canonical state easy
  // to read in tests / replay snapshots.
  return {
    tick: 0,
    rngSeed,
    era: 'armistice',
    factions: [...factions].sort(compareById),
    planets: [...planets].sort(compareById),
    fleets: [...fleets].sort(compareById),
    hyperlanes: [...hyperlanes].sort(compareById),
    encounters: [],
    techState: {
      [CHARTER_FACTION_ID]: {},
      [MARSHALATE_FACTION_ID]: {},
    },
    victoryRule: 'eliminate',
  };
}

function validateFactionIds(host: FactionId, guest: FactionId): void {
  if (host === guest) {
    throw new Error(`seedArmistice: hostFactionId and guestFactionId must differ (got ${host})`);
  }
  for (const id of [host, guest]) {
    if (!(id in SIDES)) {
      throw new Error(
        `seedArmistice: unknown faction id ${id} for era 'armistice'; expected one of ${Object.keys(SIDES).join(', ')}`,
      );
    }
  }
}

// Resolve (and validate) the home system for each faction from the authored
// map. Exactly one entry per faction must carry `home`, and its owner must
// match — a content typo (two homes, missing home, home on a neutral world)
// is a hard error so it surfaces at boot rather than as a silent mis-spawn.
function resolveHomeSystems(): { readonly charter: string; readonly marshalate: string } {
  const homes: Partial<Record<'charter' | 'marshalate', string>> = {};
  for (const s of GALAXY_MAP) {
    if (s.home === undefined) continue;
    if (homes[s.home] !== undefined) {
      throw new Error(`map: faction '${s.home}' has more than one home system`);
    }
    if (s.owner !== s.home) {
      throw new Error(
        `map: home system '${s.name}' must be owned by '${s.home}' (got ${String(s.owner)})`,
      );
    }
    homes[s.home] = s.systemId;
  }
  if (homes.charter === undefined || homes.marshalate === undefined) {
    throw new Error('map: both charter and marshalate must designate exactly one home system');
  }
  return { charter: homes.charter, marshalate: homes.marshalate };
}

type PlanetSlot = {
  readonly index: number;
  readonly systemId: string;
  readonly position: { readonly x: number; readonly y: number };
};

function sqDist(
  a: { readonly x: number; readonly y: number },
  b: { readonly x: number; readonly y: number },
): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function buildPlanets(systems: readonly GalaxyMapSystem[]): Planet[] {
  return systems.map((s) => ({
    id: s.planetId,
    systemId: s.systemId,
    name: s.name,
    income: s.income,
    defenseRating: s.defenseRating,
    ...(s.modifiers !== undefined ? { modifiers: s.modifiers } : {}),
    ownerId: s.owner,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: s.position.x, y: s.position.y },
  }));
}

function systemId(index: number): string {
  return `system-${pad2(index)}`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function buildHyperlanes(slots: readonly PlanetSlot[], rng: RngStream): Hyperlane[] {
  const edgeSet = new Map<
    string,
    { readonly a: number; readonly b: number; readonly sqDist: number }
  >();

  // Step 0 — seed the fixed lanes (trunk routes + home links). Recorded as
  // protected keys so the degree cap below never drops them.
  const protectedKeys = new Set<string>();
  const slotBySystem = new Map(slots.map((slot) => [slot.systemId, slot]));
  for (const [from, to] of ROUTES) {
    // The types only allow worlds of the map here, and the map has them all.
    const a = slotBySystem.get(from)!;
    const b = slotBySystem.get(to)!;
    addEdge(edgeSet, a.index, b.index, sqDist(a.position, b.position));
    protectedKeys.add(canonicalEdgeKey(a.index, b.index));
  }

  // Step 1 — collect K-nearest candidates per planet.
  for (const slot of slots) {
    const others = slots
      .filter((other) => other.index !== slot.index)
      .map((other) => ({
        index: other.index,
        sqDist: sqDist(slot.position, other.position),
      }))
      .sort((a, b) => {
        if (a.sqDist !== b.sqDist) return a.sqDist - b.sqDist;
        return a.index - b.index;
      });
    for (let i = 0; i < K_NEAREST && i < others.length; i++) {
      const neighbor = others[i]!;
      addEdge(edgeSet, slot.index, neighbor.index, neighbor.sqDist);
    }
  }

  // Step 2 — cap degree at MAX_DEGREE by dropping each over-degree planet's
  // longest edges (never a fixed lane). Also enforce MIN_DEGREE
  // (defensive — K_NEAREST=3 already guarantees this for non-degenerate layouts).
  capDegree(edgeSet, protectedKeys);
  ensureMinDegree(edgeSet, slots);

  // Step 3 — long-range lanes. Pick LONG_RANGE_LANES pairs that are not
  // already directly connected; cap attempts so a degenerate case (every
  // pair already linked) cannot loop forever. Adding a long-range edge can
  // push a planet past MAX_DEGREE — so the cap runs again after them, and
  // it drops the longest lanes first. With `DEFAULT_SCENARIO_SEED`, which
  // every game uses, it drops both long lanes again: every game has the
  // same 68 lanes.
  const baselineEdgeCount = edgeSet.size;
  for (let attempt = 0; attempt < LONG_RANGE_LANES * 8; attempt++) {
    if (edgeSet.size - baselineEdgeCount >= LONG_RANGE_LANES) break;
    const a = rng.int(0, slots.length - 1);
    const b = rng.int(0, slots.length - 1);
    if (a === b) continue;
    const key = canonicalEdgeKey(a, b);
    if (edgeSet.has(key)) continue;
    edgeSet.set(key, {
      a: Math.min(a, b),
      b: Math.max(a, b),
      sqDist: sqDist(slots[a]!.position, slots[b]!.position),
    });
  }
  capDegree(edgeSet, protectedKeys);

  // Step 4 — emit canonical Hyperlane records sorted by id.
  const hyperlanes: Hyperlane[] = [];
  for (const edge of edgeSet.values()) {
    const aSys = systemId(edge.a);
    const bSys = systemId(edge.b);
    hyperlanes.push({
      id: hyperlaneId(edge.a, edge.b),
      endpointASystemId: aSys,
      endpointBSystemId: bSys,
    });
  }
  return hyperlanes;
}

function canonicalEdgeKey(a: number, b: number): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `${lo}-${hi}`;
}

function hyperlaneId(a: number, b: number): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `lane-${pad2(lo)}-${pad2(hi)}`;
}

function addEdge(
  edges: Map<string, { readonly a: number; readonly b: number; readonly sqDist: number }>,
  a: number,
  b: number,
  d: number,
): void {
  const key = canonicalEdgeKey(a, b);
  if (edges.has(key)) return;
  edges.set(key, { a: Math.min(a, b), b: Math.max(a, b), sqDist: d });
}

function capDegree(
  edges: Map<string, { readonly a: number; readonly b: number; readonly sqDist: number }>,
  protectedKeys: ReadonlySet<string> = new Set(),
): void {
  // Repeatedly: find the highest-degree planet; if > MAX_DEGREE, drop its
  // longest edge whose OTHER endpoint would still satisfy MIN_DEGREE
  // afterward and that is NOT a fixed lane. Loop until every
  // planet has ≤ MAX_DEGREE, or no further safe drop is possible (in which case
  // the over-degree planet is left alone — preferable to violating the floor or
  // severing a fixed lane).
  while (true) {
    const degree = degreeMap(edges);
    let worst: { readonly index: number; readonly degree: number } | null = null;
    // Sorted iteration over degree map keys to keep behaviour deterministic.
    for (const index of [...degree.keys()].sort((a, b) => a - b)) {
      const d = degree.get(index)!;
      if (d > MAX_DEGREE && (worst === null || d > worst.degree)) {
        worst = { index, degree: d };
      }
    }
    if (worst === null) return;
    const incident = [...edges.values()]
      .filter((e) => e.a === worst!.index || e.b === worst!.index)
      .sort((x, y) => {
        if (x.sqDist !== y.sqDist) return y.sqDist - x.sqDist; // longest first
        // Deterministic tiebreaker on canonical key.
        const kx = canonicalEdgeKey(x.a, x.b);
        const ky = canonicalEdgeKey(y.a, y.b);
        return kx < ky ? -1 : kx > ky ? 1 : 0;
      });
    let dropped = false;
    for (const candidate of incident) {
      const key = canonicalEdgeKey(candidate.a, candidate.b);
      if (protectedKeys.has(key)) continue; // never sever a fixed lane
      const otherIdx = candidate.a === worst.index ? candidate.b : candidate.a;
      const otherDegree = degree.get(otherIdx) ?? 0;
      if (otherDegree - 1 < MIN_DEGREE) continue; // would violate the floor
      edges.delete(key);
      dropped = true;
      break;
    }
    if (!dropped) return; // no safe drop available; accept the over-degree
  }
}

function ensureMinDegree(
  edges: Map<string, { readonly a: number; readonly b: number; readonly sqDist: number }>,
  slots: readonly PlanetSlot[],
): void {
  const degree = degreeMap(edges);
  for (const slot of slots) {
    const have = degree.get(slot.index) ?? 0;
    if (have >= MIN_DEGREE) continue;
    // Add nearest neighbors until degree reaches MIN_DEGREE.
    const others = slots
      .filter((other) => other.index !== slot.index)
      .map((other) => ({
        index: other.index,
        sqDist: sqDist(slot.position, other.position),
      }))
      .sort((a, b) => {
        if (a.sqDist !== b.sqDist) return a.sqDist - b.sqDist;
        return a.index - b.index;
      });
    let added = have;
    for (const cand of others) {
      if (added >= MIN_DEGREE) break;
      const key = canonicalEdgeKey(slot.index, cand.index);
      if (edges.has(key)) continue;
      addEdge(edges, slot.index, cand.index, cand.sqDist);
      added++;
    }
  }
}

function degreeMap(
  edges: Map<string, { readonly a: number; readonly b: number; readonly sqDist: number }>,
): Map<number, number> {
  const degree = new Map<number, number>();
  for (const edge of edges.values()) {
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1);
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1);
  }
  return degree;
}

function buildFaction(id: SideId): Faction {
  const def = SIDES[id];
  return {
    id,
    name: def.name,
    color: def.color,
    credits: startingCredits,
    bankruptcy: SOLVENT,
  };
}

function buildHomeFleet(factionId: FactionId, homeSystemId: string): Fleet {
  const ships: ShipInstance[] = [];
  for (const tier of STARTING_FLEET_COMPOSITION) {
    const maxHp = hpForClass(tier.shipClass);
    for (let i = 0; i < tier.count; i++) {
      ships.push({
        id: shipInstanceId(factionId, tier.shipClass, i),
        shipClass: tier.shipClass,
        hp: { current: maxHp, max: maxHp },
        xp: 0,
      });
    }
  }
  return {
    id: `fleet-${factionId}-home`,
    ownerFactionId: factionId,
    location: { kind: 'docked', systemId: homeSystemId },
    ships: [...ships].sort(compareById),
  };
}

function shipInstanceId(
  factionId: FactionId,
  shipClass: ShipInstance['shipClass'],
  ordinal: number,
): string {
  return `ship-${factionId}-${shipClass}-${ordinal}`;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
