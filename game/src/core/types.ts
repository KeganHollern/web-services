// Pure TypeScript domain types for the campaign and battle layers.
//
// Source-of-truth docs:
//   - architecture.md (the state), galaxy.md (captures, winning),
//     determinism.md
//   - fleets.md (Fleet, ShipInstance, FleetLocation; ShipClassId)
//   - economy.md (Faction credits/bankruptcy, BuildOrder, ProductionState)
//   - galaxy-commands.md (deploy-garrison / scuttle-garrison verbs)
//   - lobby.md (GalaxyState.era requirement)
//   - battle.md (Hazard, Bounds, BattleResult outcome union)
//
// All types are pure data — no methods, no class instances. Fields are
// `readonly` where mutation isn't intended; reducers create new instances
// rather than mutating in place.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

// -----------------------------------------------------------------------------
// Identifiers
// -----------------------------------------------------------------------------

export type FactionId = string;
export type PlanetId = string;
export type FleetId = string;
export type ShipInstanceId = string;
export type BuildOrderId = string;
export type EncounterId = string;
export type HyperlaneId = string;

// fleets.md — v1 ship-class union. Per-faction stat tweaks are a v2 lever.
export type ShipClassId = 'frigate' | 'cruiser' | 'destroyer';

// `tutorial` is a self-contained onboarding scenario (its own tiny scenario
// factory `core/scenarios/tutorial.ts`) surfaced as an era tile.
export type EraId = 'armistice' | 'tutorial';

// -----------------------------------------------------------------------------
// Faction (economy.md)
// -----------------------------------------------------------------------------

export type BankruptcyStatus = 'solvent' | 'bankrupt';

export type BankruptcyState = {
  readonly status: BankruptcyStatus;
  readonly counter: number;
};

export type Faction = {
  readonly id: FactionId;
  readonly name: string;
  readonly color: string;
  readonly credits: number;
  readonly bankruptcy: BankruptcyState;
};

// -----------------------------------------------------------------------------
// Production / build queue (economy.md)
// -----------------------------------------------------------------------------

export type BuildOrder = {
  readonly id: BuildOrderId;
  readonly shipClass: ShipClassId;
  readonly creditsPaid: number;
  readonly ticksRemaining: number;
  readonly enqueuedAtTick: number;
};

export type ProductionState = {
  readonly queue: readonly BuildOrder[];
};

// -----------------------------------------------------------------------------
// Ships and fleets (fleets.md)
// -----------------------------------------------------------------------------

export type Hp = {
  readonly current: number;
  readonly max: number;
};

export type ShipInstance = {
  readonly id: ShipInstanceId;
  readonly shipClass: ShipClassId;
  readonly hp: Hp;
  readonly xp: number;
};

// `transitProgress` is integer ticks elapsed, NOT a [0,1] float — see
// fleets.md (keeps every comparison and update integer-only).
export type FleetLocation =
  | { readonly kind: 'docked'; readonly systemId: string }
  | {
      readonly kind: 'transit';
      readonly fromSystemId: string;
      readonly toSystemId: string;
      readonly transitProgress: number;
    };

// Invariant: `ships.length > 0`. Emptied fleets are removed from
// `GalaxyState.fleets` in the same reducer step (fleets.md).
export type Fleet = {
  readonly id: FleetId;
  readonly ownerFactionId: FactionId;
  readonly location: FleetLocation;
  readonly ships: readonly ShipInstance[];
  // Multi-hop routing queue: the ordered list of system ids the fleet still
  // intends to dock at *after* its current movement. The last element is the
  // ultimate destination. Absent / empty = no pending journey (a single-hop
  // route arrives in one leg and never sets this). Persists across the
  // docked/transit boundary because a multi-hop fleet briefly docks at each
  // intermediate waypoint (so capture / encounter logic runs there) before the
  // tick reducer launches the next leg. Hashed in the determinism canary only
  // when non-empty, so existing single-hop fixtures stay byte-stable.
  readonly route?: readonly string[];
};

// -----------------------------------------------------------------------------
// Planets (architecture.md)
// -----------------------------------------------------------------------------

// Meaning depends on the parent Planet.ownerId per galaxy.md:
//   ownerId set + factionId set → decapture in progress (toward Unowned)
//   ownerId null + factionId set → claim in progress (toward Owned)
export type CaptureProgress = {
  readonly factionId: FactionId | null;
  readonly progress: number;
};

// 2D galaxy-map position (the galaxy is a 2.5D plane; `z` is rendered
// as a constant per the galaxy view, planets only carry `x` / `y`).
// Positions are produced by the scenario factory in `core/scenarios/`
// and consumed by `galaxy/` rendering + transit math.
export type Vec2 = {
  readonly x: number;
  readonly y: number;
};

// Permanent trait, authored or purchased, that an individual system can carry. Each id maps
// to a `ModifierEffect` in `core/balance.ts` (the single source of truth for
// its magnitude) that modulates one gameplay lever:
//   - `shipyard`     → faster ship production (build-time multiplier)
//   - `trade-hub`    → richer economy (flat income bonus)
//   - `fortress`     → harder to take (capture-floor bonus, clamped)
//   - `foundry`      → cheaper ship production (build-cost multiplier)
//   - `sensor-array` → wider fog-of-war reveal (presentation-only)
//   - `repair-yard`  → faster docked/garrison ship HP regen (regen multiplier)
// Authored per-system in `content/map`.
export type PlanetModifierId =
  | 'shipyard'
  | 'trade-hub'
  | 'fortress'
  | 'foundry'
  | 'sensor-array'
  | 'repair-yard';

export type Planet = {
  readonly id: PlanetId;
  readonly systemId: string;
  // Human-readable system name (e.g. "Perpetua"). Set by the scenario
  // factory from the authored galaxy map (`content/map`).
  // Optional so hand-built `Planet` literals in tests / replay fixtures keep
  // compiling and the determinism canary stays untouched; UI falls back to `id`
  // when absent.
  readonly name?: string;
  // Per-second credit income this system contributes to its owner, authored
  // for each world in `content/map` (a shipyard world out-earns a salt flat).
  // Optional for the same reason as `name`: hand-built Planet
  // literals (tests / replay fixtures) keep compiling, and the economy reducer +
  // HUD fall back to the flat `incomePerSystemPerSecond` baseline via
  // `incomeForPlanet` when absent.
  readonly income?: number;
  // Planetary defense rating. When set, capture progress only accrues if
  // the attacker's `safeSqrt(shipCount)` exceeds this value — sub-floor
  // attackers decay any existing in-flight progress via the standard decay
  // branch. Authored per-system in `content/map`, from 0 (open to anyone)
  // to 4 (the capital). Optional for the same reason as `name`/`income`:
  // hand-built Planet literals (tests / replay fixtures)
  // keep compiling, and capture / UI fall back to 0 via
  // `defenseFloorFor` when absent.
  readonly defenseRating?: number;
  // Occupation resistance. Fixed-point integer on a `0..occupationResistanceMax`
  // scale (10000 ≙ 100%, the UI divides by 100) of post-capture unrest: a
  // freshly-claimed world is seeded to the max (maximally hostile) and decays
  // toward 0 (pacified) over time — faster when garrisoned, slower the more worlds
  // its owner is occupying at once (the rapid-expansion penalty). While resistance
  // is high the world's income is penalized (and goes net-negative near the max)
  // via `effectiveIncomeForPlanet`, so conquest carries an up-front holding cost.
  // Optional for the same
  // reason as `name`/`income`/`defenseRating`: hand-built Planet literals
  // (tests / replay fixtures) keep compiling, and
  // economy / UI fall back to 0 via `occupationResistanceFor` when absent.
  // Seeded at capture by `applyOccupationStep` (galaxy/occupation.ts), never
  // at scenario seed — starting-owned home worlds are not "occupied".
  readonly occupationResistance?: number;
  // Permanent authored or purchased traits that modulate this system's economy /
  // production / defense / sensors (see `PlanetModifierId`). Each effect is
  // resolved through a `core/balance.ts` helper, so an absent or empty list is
  // exactly the unmodified baseline. Optional for the same reason as
  // `name`/`income`/`defenseRating`: hand-built Planet literals (tests /
  // replay fixtures) keep compiling and the
  // determinism canary stays untouched. Authored id-sorted ascending so
  // iteration order is stable across peers.
  readonly modifiers?: readonly PlanetModifierId[];
  // null = Unowned (neutral).
  readonly ownerId: FactionId | null;
  readonly production: ProductionState;
  readonly garrison: readonly ShipInstance[];
  readonly captureProgress: CaptureProgress;
  // System position on the 2D galaxy map. Set by the scenario factory at
  // session start; immutable for the lifetime of the GalaxyState.
  readonly position: Vec2;
};

// Undirected lane between two systems. Iteration order across
// `GalaxyState.hyperlanes` is `id`-sorted ascending per the determinism
// contract. Endpoints are stored as `(a, b)` with `a < b` lexicographically
// so that `{X, Y}` and `{Y, X}` are not modelled as two different lanes.
export type Hyperlane = {
  readonly id: HyperlaneId;
  readonly endpointASystemId: string;
  readonly endpointBSystemId: string;
};

// -----------------------------------------------------------------------------
// Encounters and battles (architecture.md, battle.md)
// -----------------------------------------------------------------------------

export type Encounter = {
  readonly id: EncounterId;
  readonly systemId: string;
  readonly participants: readonly FactionId[];
  readonly startedAtTick: number;
  readonly battleSeed: number;
};

export type Vec3 = {
  readonly x: number;
  readonly y: number;
  readonly z: number;
};

// battle.md — v1 has no hazards. `never` makes every `for (h of hazards)`
// loop a static no-op; v2 can extend to a discriminated union without
// changing any v1 call site.
export type Hazard = never;

export type Bounds = {
  readonly min: Vec3;
  readonly max: Vec3;
};

export type SystemContext = {
  readonly hazards: readonly Hazard[];
  readonly bounds: Bounds;
  // Stable id of the star system this battle takes place in. Optional so
  // existing test fixtures that construct `SystemContext` inline keep
  // compiling; render-side consumers (battle background) treat absence as
  // an `'unknown'` system and pick a default backdrop.
  readonly systemId?: string;
};

export type BattleConfigFaction = {
  readonly id: FactionId;
  readonly ships: readonly ShipInstance[];
};

export type BattleConfig = {
  readonly seed: number;
  readonly factions: readonly BattleConfigFaction[];
  readonly systemContext: SystemContext;
};

// `'retreat'` is in the union but never emitted in v1 (battle.md).
export type BattleOutcome = 'side-wiped' | 'mutual-destruction' | 'retreat';

export type BattleSurvivors = {
  readonly factionId: FactionId;
  readonly ships: readonly ShipInstance[];
};

export type BattleResult = {
  readonly encounterId: EncounterId;
  readonly survivors: readonly BattleSurvivors[];
  readonly outcome: BattleOutcome;
  readonly durationTicks: number;
};

// -----------------------------------------------------------------------------
// Tech (placeholders; tech is v2 — economy.md)
// -----------------------------------------------------------------------------

// Declared so v1 type signatures that reference tech compile (notably
// `GalaxyState.techState`).
export type TechNode = Readonly<Record<string, never>>;
export type TechProgress = Readonly<Record<string, never>>;
export type UnitTemplate = Readonly<Record<string, never>>;

// -----------------------------------------------------------------------------
// Galaxy state (architecture.md, lobby.md)
// -----------------------------------------------------------------------------

// `'core-control'` is reserved for a "control all enemy core systems" rule.
// Nothing uses it.
export type VictoryRule = 'eliminate' | 'core-control';

export type GalaxyState = {
  readonly tick: number;
  readonly rngSeed: number;
  // Pins which faction roster + starting-fleet config seeded this game;
  // immutable for the lifetime of this GalaxyState.
  readonly era: EraId;
  readonly factions: readonly Faction[];
  readonly planets: readonly Planet[];
  readonly fleets: readonly Fleet[];
  readonly hyperlanes: readonly Hyperlane[];
  readonly encounters: readonly Encounter[];
  readonly techState: Readonly<Record<FactionId, TechProgress>>;
  readonly victoryRule: VictoryRule;
};

// Read-only view of the galaxy passed to AI drivers via
// `AiDriver.onTickCommitted` (sessions.md / ai.md). Aliased rather than a
// structurally-narrower type because v1 AI consumers already need every
// GalaxyState field; narrowing would just force casts at the call sites with
// no extra safety. The `Readonly<>` wrapper formalises the "do not mutate"
// contract of ai.md.
export type GalaxySnapshot = Readonly<GalaxyState>;
