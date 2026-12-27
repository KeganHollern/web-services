// Scenario factory for the *Tutorial* era — a tiny, fully-authored galaxy that
// teaches the core loop (build → deploy → move → capture → fight → win) without
// the 40-system armistice match's complexity. Selected from the lobby's
// "Tutorial" era tile, which drops the player straight into a single-player
// session as the Charter (the New Game flow's faction/mode/difficulty steps are
// skipped). The UI-layer coach overlay (`src/ui/tutorial/`) walks the player
// through each beat; this factory only produces the starting `GalaxyState`.
//
// Map (`@content/map/tutorial`, a straight 4-system chain so routing/teaching is
// unambiguous):
//
//   system-00 ── system-01 ── system-02 ── system-03
//   (charter)    (neutral)    (neutral)    (marshalate)
//   home,        capture      Marshalate   Marshalate home —
//   no fleet,    target       picket       capture to win
//   no garrison               fleet
//
//   - The player STARTS WITH NOTHING DEPLOYED: the home world has no fleet and an
//     empty garrison, so the tutorial teaches building a fleet from scratch
//     (built ships muster in the planet garrison; the player then deploys them).
//     `TUTORIAL_STARTING_CREDITS` covers exactly the opening 3 frigates; the
//     later Cruiser must be paid for out of income (the player learns to run
//     time at 4× to bank credits), which also stops a rush-buy from skipping
//     the "defense wall" lesson.
//   - system-01 is the unoccupied world the player captures (neutral, undefended).
//   - system-02 hosts a weak Marshalate picket fleet — the "attack an enemy fleet"
//     beat, distinct from the final capture. It is neutral, but its
//     `defenseRating` keeps the LONE picket frigate below the floor, so it cannot
//     quietly capture the world and spawn a second Marshalate one; the player's
//     fleet still triggers a battle on arrival (encounters don't depend on the
//     defense floor).
//   - system-03 is the Marshalate's ONLY world. With `victoryRule: 'eliminate'`,
//     capturing it drops the Marshalate owned-planet count to 0 → `faction-eliminated`
//     → `game-victory` (winner: charter), rendered by the existing GameOverScreen.
//     No new victory logic.
//
// Determinism:
//   Strictly more deterministic than `armistice.ts` — there is NO RNG at
//   all. Every lane is authored, so the lone `RngStream` that file forks for
//   its two long-range lanes is absent here. `rngSeed` is accepted for signature
//   parity with the `seedNewGameGalaxy` dispatch and stamped onto
//   `GalaxyState.rngSeed`, but never read. No `Math.random`, no transcendentals,
//   no wall-clock reads, no `Map`/`Set` iteration-order dependencies. Output
//   collections are `id`-sorted ascending (zero-padded ids make the lexicographic
//   sort coincide with intended order). This factory introduces no replay
//   fixtures and changes none — the determinism canary is unaffected.

import { frigateCost, hpForClass } from '../balance';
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
import { TUTORIAL_MAP } from '@content/map/tutorial';
import type { GalaxyMapSystem } from '@content/map';
import { SIDES, type SideId } from '@content/text/sides';

const CHARTER_FACTION_ID = 'charter' satisfies SideId;
const MARSHALATE_FACTION_ID = 'marshalate' satisfies SideId;

// Exactly enough to build the opening 3-frigate squadron, and no more. This is
// deliberate: a fatter treasury let players rush-buy a Cruiser up front and skip
// the scripted "defense wall" lesson. Starting empty-handed after the frigates
// means the Cruiser for the picket world must be paid for out of income — the player
// learns to let time run (4×) to bank credits, exactly as the coach says
// at that step.
export const TUTORIAL_STARTING_CREDITS = 3 * frigateCost;

const SOLVENT: BankruptcyState = { status: 'solvent', counter: 0 };

// The Marshalate picket: a single weak frigate docked at system-02. It is the
// "attack an enemy fleet" target. Authored small so the player's home-built
// fleet wins the auto-resolved battle decisively and deterministically.
const PICKET_SYSTEM_INDEX = 2;

/**
 * Scenario factory for the Tutorial era. Pure and RNG-free: the authored chain
 * fixes positions / names / ownership identically on every peer, so the same
 * inputs always yield the same `GalaxyState` and — because no RNG is read — the
 * map is identical across all seeds. See the top-of-file header for the layout
 * and determinism rationale.
 *
 * @param rngSeed         accepted for signature parity with `seedArmistice`
 *                        + the `seedNewGameGalaxy` dispatch; stamped onto
 *                        `GalaxyState.rngSeed` but never read for layout.
 * @param hostFactionId   must be `'charter'` (the tutorial is always played as
 *                        the Charter), validated below.
 * @param guestFactionId  must be `'marshalate'`; must differ from `hostFactionId`.
 * @throws if either id is unknown or both ids match.
 */
export function seedTutorial(
  rngSeed: number,
  hostFactionId: FactionId,
  guestFactionId: FactionId,
): GalaxyState {
  validateFactionIds(hostFactionId, guestFactionId);

  const planets = TUTORIAL_MAP.map(buildPlanet);
  const hyperlanes = buildChainHyperlanes(TUTORIAL_MAP);
  const factions: Faction[] = [
    buildFaction(CHARTER_FACTION_ID),
    buildFaction(MARSHALATE_FACTION_ID),
  ];
  const fleets: Fleet[] = [buildPicketFleet()];

  // Emitting the collections already id-sorted keeps the canonical state easy to
  // read in tests / replay snapshots and satisfies the determinism contract's
  // sorted-iteration requirement at consumption sites.
  return {
    tick: 0,
    rngSeed,
    era: 'tutorial',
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
    throw new Error(`seedTutorial: hostFactionId and guestFactionId must differ (got ${host})`);
  }
  for (const id of [host, guest]) {
    if (!(id in SIDES)) {
      throw new Error(
        `seedTutorial: unknown faction id ${id} for era 'tutorial'; expected one of ${Object.keys(SIDES).join(', ')}`,
      );
    }
  }
}

function buildPlanet(s: GalaxyMapSystem): Planet {
  return {
    id: s.planetId,
    systemId: s.systemId,
    name: s.name,
    income: s.income,
    defenseRating: s.defenseRating,
    ownerId: s.owner,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: s.position.x, y: s.position.y },
  };
}

// The chain is the linear sequence of systems by index: 0–1, 1–2, 2–3. Endpoints
// stored with the lower system id first (they already are, by index order) so
// `{X, Y}` and `{Y, X}` are never two lanes (types.ts Hyperlane invariant).
function buildChainHyperlanes(systems: readonly GalaxyMapSystem[]): Hyperlane[] {
  const lanes: Hyperlane[] = [];
  for (let i = 0; i + 1 < systems.length; i++) {
    const a = systems[i]!.index;
    const b = systems[i + 1]!.index;
    lanes.push({
      id: hyperlaneId(a, b),
      endpointASystemId: systemId(a),
      endpointBSystemId: systemId(b),
    });
  }
  return lanes;
}

function buildFaction(id: SideId): Faction {
  const def = SIDES[id];
  return {
    id,
    name: def.name,
    color: def.color,
    credits: TUTORIAL_STARTING_CREDITS,
    bankruptcy: SOLVENT,
  };
}

// One weak Marshalate frigate docked at the picket system. HP is sourced from
// `hpForClass` per the single-source-of-truth rule (economy.md / battle.md).
function buildPicketFleet(): Fleet {
  const maxHp = hpForClass('frigate');
  const ship: ShipInstance = {
    id: shipInstanceId(MARSHALATE_FACTION_ID, 'frigate', 0),
    shipClass: 'frigate',
    hp: { current: maxHp, max: maxHp },
    xp: 0,
  };
  return {
    id: `fleet-${MARSHALATE_FACTION_ID}-picket`,
    ownerFactionId: MARSHALATE_FACTION_ID,
    location: { kind: 'docked', systemId: systemId(PICKET_SYSTEM_INDEX) },
    ships: [ship],
  };
}

function systemId(index: number): string {
  return `system-${pad2(index)}`;
}

function hyperlaneId(a: number, b: number): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `lane-${pad2(lo)}-${pad2(hi)}`;
}

function shipInstanceId(
  factionId: FactionId,
  shipClass: ShipInstance['shipClass'],
  ordinal: number,
): string {
  return `ship-${factionId}-${shipClass}-${ordinal}`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
