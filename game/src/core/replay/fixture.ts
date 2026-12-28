// Fixture schema of the battle replay canary (docs/determinism.md, The
// replay tests).
//
// A fixture pins:
//   - The starting RNG seed and era so spawn / RNG-derived state is
//     reproducible.
//   - The battle composition (explicit ship list OR
//     `materializeBattle`-driven arc spawn from a `BattleConfig`-shaped
//     factions list).
//   - The scripted command stream — empty, because a BattleScene takes no
//     commands.
//   - The tick count. The runner drives exactly this many committed
//     ticks; the canary's hash list has exactly this many entries.
//
// The schema is intentionally minimal: it covers one battle without a
// galaxy. There are two recordings:
// `tests/fixtures/replay/v0-battle-only.json` uses this schema, and
// `tests/fixtures/replays/v1-mp-galaxy-ai.json` the one in
// `src/galaxy/replay/fixture.ts`.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type {
  BattleConfigFaction,
  EraId,
  FactionId,
  ShipClassId,
  ShipInstanceId,
} from '@core/types';

// Fixture schema version. Bumped when the JSON shape changes in a way
// that older runners can't read. The runner asserts this matches and
// fails fast otherwise — a divergent fixture format silently producing
// wrong hashes would defeat the canary's purpose.
export const FIXTURE_SCHEMA_VERSION = 1 as const;

// Plain Vec3 (no readonly here — JSON-loaded objects are mutable shaped).
// Mirrors `@battle/types.Vec3` shape; kept local so the fixture types
// don't pull battle/ into core/'s import graph.
export type FixtureVec3 = { x: number; y: number; z: number };

export type FixtureHp = { current: number; max: number };

// Explicit ship spawn — the runner injects each ship at the given
// position via `addShipEntity`, bypassing the spawn-arc materialise path.
// Mirrors `tests/battle-determinism.test.ts`'s `injectShip` pattern, so a
// fixture can start with ships that are close enough to fight.
export type FixtureExplicitShip = {
  readonly factionId: FactionId;
  readonly shipInstanceId: ShipInstanceId;
  readonly shipClass: ShipClassId;
  readonly position: FixtureVec3;
  readonly heading: FixtureVec3;
  // Defaults to (0, 0, 0) when omitted.
  readonly velocity?: FixtureVec3;
  readonly hp: FixtureHp;
  // Defaults to 0 when omitted (ship opens able to fire). The canonical
  // arc-spawn path uses `hash(shipInstanceId) % baseCooldownTicks` to
  // stagger; the explicit path lets fixtures pin specific staggers.
  readonly initialCooldownTicks?: number;
  readonly shipInstanceXp?: number;
};

// Fixture battle section. Two spawn shapes.
export type FixtureBattleSpawn =
  | {
      readonly kind: 'explicit';
      readonly ships: readonly FixtureExplicitShip[];
    }
  | {
      readonly kind: 'materialize';
      // Same shape `BattleConfig.factions` carries; the runner builds a
      // BattleConfig from these and lets `materializeBattle` arc-spawn.
      readonly factions: readonly BattleConfigFaction[];
    };

export type FixtureBattle = {
  readonly encounterId: string;
  // Distinct seed from the fixture's outer `rngSeed` — this is what
  // `BattleConfig.seed` carries (it decides where reinforcements
  // appear, battle/spawn.ts).
  readonly battleSeed: number;
  // Both factions in the battle. Required even when `spawn.kind === 'explicit'`
  // because BattleScene's end-condition machinery derives
  // `participantFactionIds` from `BattleConfig.factions[].id`.
  readonly participants: readonly FactionId[];
  readonly spawn: FixtureBattleSpawn;
};

// One scripted command entry. `peerId` lets multi-peer fixtures
// schedule remote-side commands. A battle has only the BattleScene's
// local self-loop peer ('battle-local'), and its stream is empty.
export type FixtureCommand = {
  readonly tick: number;
  readonly peerId: string;
  readonly command: {
    readonly scope:
      | { readonly kind: 'galaxy' }
      | { readonly kind: 'battle'; readonly encounterId: string };
    readonly type: string;
    readonly payload: unknown;
  };
};

export type ReplayFixture = {
  readonly schemaVersion: typeof FIXTURE_SCHEMA_VERSION;
  readonly name: string;
  // Galaxy-side seed. The BattleScene's stub galaxy snapshot doesn't
  // read it.
  readonly rngSeed: number;
  readonly era: EraId;
  readonly battle: FixtureBattle;
  readonly commandStream: readonly FixtureCommand[];
  readonly ticks: number;
};
