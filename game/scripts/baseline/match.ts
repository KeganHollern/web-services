// Runs one computer-against-computer match and writes down what happened.
// Loaded through Vite (it needs the game's import aliases), in Node or a browser.

import { CommanderAiDriver, aiDifficultyPresets } from '@ai/index';
import { RngStream } from '@core/rng';
import type { GalaxySnapshot, GalaxyState, ShipClassId } from '@core/types';
import { hashGalaxyState } from '@galaxy/replay';
import type { AiDriver } from '@session/aiPeer';

import { createBenchmarkGalaxy } from '../../tests/ai/benchmarkGalaxy';
import { runHeadlessMatch } from '../../tests/ai/headlessMatch';
import { CURRENT_SIDES, NEUTRAL_SIDES, renameDeep, type SideIds } from './ids';

export type MapName = 'authored' | 'symmetric';
export const MATCH_TICKS = 36_000; // 20 minutes at 30 ticks a second
export const CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];
const WORLDS_EVERY = 1800; // once a minute

type Pair = [a: number, b: number];
type PerClass = [frigate: number, cruiser: number, destroyer: number];

export type MatchRecord = {
  readonly map: MapName;
  readonly seed: number;
  /** 1 = side a won, 2 = side b won, 0 = nobody within 20 minutes. */
  readonly winner: 0 | 1 | 2;
  readonly ticks: number;
  readonly battles: number;
  /** Summed length of all battles that ended, in ticks. */
  readonly battleTicks: number;
  readonly built: readonly [PerClass, PerClass];
  readonly lost: readonly [PerClass, PerClass];
  /** Ships of `lost` that wore out while capturing a world, not in a battle. */
  readonly lostCapturing: Pair;
  readonly worldsAtEnd: Pair;
  readonly fleetValueAtEnd: Pair;
  /** Worlds held at minute 0, 1, 2 … */
  readonly worlds: readonly Pair[];
};

export type Fingerprint = { readonly raw: string[]; readonly neutral: string[] };

export type MatchOptions = {
  readonly map: MapName;
  readonly seed: number;
  /** Random timing of the AI's decisions, in ticks. The game's Hard level uses 3. */
  readonly jitter: number;
  readonly ticks?: number;
  readonly sides?: SideIds;
  /** Also hash the galaxy every this many ticks. */
  readonly fingerprintEvery?: number;
  readonly onTick?: (galaxy: Readonly<GalaxySnapshot>) => void;
};

/** The state with side ids swapped for placeholders and the era id blanked. */
export function neutralState<T extends Readonly<GalaxySnapshot>>(state: T, sides: SideIds): T {
  return { ...renameDeep(state, sides, NEUTRAL_SIDES), era: 'era' } as unknown as T;
}

type Ship = { readonly side: 0 | 1; readonly cls: number; readonly at: string };
type Battle = { readonly at: string; readonly since: number };

class Ledger {
  readonly built: [PerClass, PerClass] = [
    [0, 0, 0],
    [0, 0, 0],
  ];
  readonly lost: [PerClass, PerClass] = [
    [0, 0, 0],
    [0, 0, 0],
  ];
  readonly lostCapturing: Pair = [0, 0];
  readonly worlds: Pair[] = [];
  battleTicks = 0;
  readonly #sides: SideIds;
  #ships = new Map<string, Ship>();
  #battles = new Map<string, Battle>();
  #first = true;

  constructor(sides: SideIds) {
    this.#sides = sides;
  }

  see(galaxy: Readonly<GalaxySnapshot>): void {
    const sideOf = (id: string): 0 | 1 => (id === this.#sides.a ? 0 : 1);
    const ships = new Map<string, Ship>();
    for (const fleet of galaxy.fleets) {
      const at = fleet.location.kind === 'docked' ? fleet.location.systemId : '';
      const side = sideOf(fleet.ownerFactionId);
      for (const s of fleet.ships) ships.set(s.id, { side, cls: CLASSES.indexOf(s.shipClass), at });
    }
    for (const planet of galaxy.planets) {
      if (planet.ownerId === null) continue;
      const side = sideOf(planet.ownerId);
      for (const s of planet.garrison) {
        ships.set(s.id, { side, cls: CLASSES.indexOf(s.shipClass), at: planet.systemId });
      }
    }
    if (!this.#first) {
      for (const [id, s] of ships) if (!this.#ships.has(id)) this.built[s.side][s.cls]!++;
    }
    const fightingAt = new Set([...this.#battles.values()].map((b) => b.at));
    for (const [id, s] of this.#ships) {
      if (ships.has(id)) continue;
      this.lost[s.side][s.cls]!++;
      if (!fightingAt.has(s.at)) this.lostCapturing[s.side]++;
    }
    const battles = new Map<string, Battle>();
    for (const e of galaxy.encounters)
      battles.set(e.id, { at: e.systemId, since: e.startedAtTick });
    for (const [id, b] of this.#battles) {
      if (!battles.has(id)) this.battleTicks += galaxy.tick - b.since;
    }
    if (galaxy.tick % WORLDS_EVERY === 0) {
      const held = (id: string): number => galaxy.planets.filter((p) => p.ownerId === id).length;
      this.worlds.push([held(this.#sides.a), held(this.#sides.b)]);
    }
    this.#ships = ships;
    this.#battles = battles;
    this.#first = false;
  }
}

// `runHeadlessMatch` shows its state only to the drivers, once per tick, so the
// observer is a driver wrapped around side a's real one. It never sees the very
// last tick of a match that ends early.
function watched(inner: AiDriver, see: (galaxy: Readonly<GalaxySnapshot>) => void): AiDriver {
  return {
    attach: (ctx) => inner.attach(ctx),
    onTickCommitted(tick, galaxy) {
      see(galaxy);
      inner.onTickCommitted(tick, galaxy);
    },
    onClose: (reason) => inner.onClose(reason),
  };
}

export function playMatch(opts: MatchOptions): { record: MatchRecord; fingerprint: Fingerprint } {
  const sides = opts.sides ?? CURRENT_SIDES;
  // The random stream is named after the side's place, never its id.
  const driver = (factionId: string, place: 'a' | 'b'): CommanderAiDriver =>
    new CommanderAiDriver({
      factionId,
      cadenceK: aiDifficultyPresets.hard.cadenceK,
      cadenceJitterTicks: opts.jitter,
      rng: new RngStream(`baseline:${opts.seed}:${place}`),
      perfectInfo: true,
    });
  const ledger = new Ledger(sides);
  const fingerprint: Fingerprint = { raw: [], neutral: [] };
  const every = opts.fingerprintEvery ?? 0;
  const see = (galaxy: Readonly<GalaxySnapshot>): void => {
    ledger.see(galaxy);
    opts.onTick?.(galaxy);
    if (every > 0 && galaxy.tick % every === 0) {
      fingerprint.raw.push(hashGalaxyState(galaxy.tick, galaxy).hash);
      fingerprint.neutral.push(hashGalaxyState(galaxy.tick, neutralState(galaxy, sides)).hash);
    }
  };
  const drivers = {
    [sides.a]: watched(driver(sides.a, 'a'), see),
    [sides.b]: driver(sides.b, 'b'),
  } as Parameters<typeof runHeadlessMatch>[0]['drivers'];
  const initialGalaxy: GalaxyState | undefined =
    opts.map === 'symmetric' ? createBenchmarkGalaxy(opts.seed) : undefined;
  const ticks = opts.ticks ?? MATCH_TICKS;
  const result = runHeadlessMatch({ seed: opts.seed, ticks, initialGalaxy, drivers });
  const pair = (r: Readonly<Record<string, number>>): Pair => [r[sides.a] ?? 0, r[sides.b] ?? 0];
  return {
    fingerprint,
    record: {
      map: opts.map,
      seed: opts.seed,
      winner: result.eliminated === null ? 0 : result.eliminated === sides.a ? 2 : 1,
      ticks: result.endedAtTick,
      battles: result.battlesStarted,
      battleTicks: ledger.battleTicks,
      built: ledger.built,
      lost: ledger.lost,
      lostCapturing: ledger.lostCapturing,
      worldsAtEnd: pair(result.planets),
      fleetValueAtEnd: pair(result.fleetValue),
      worlds: ledger.worlds,
    },
  };
}
