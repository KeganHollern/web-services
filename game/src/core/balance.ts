// **Single source of truth for every tunable balance number** — economy,
// capture, combat, and AI. No other file may hardcode one of them
// (tests/balance-source-grep.test.ts), so rebalancing is a one-file change.
//
// Layout (top-to-bottom):
//   §1 Combat — per-shipClass kinematics / hp / hull / weapon
//   §2 Audio — `nearMissRadius` (audio.md)
//   §3 Economy — credits / income / costs / maintenance / build seconds /
//                bankruptcy
//   §4 Capture — base rate / clamp / decay
//   §5 Battle defaults — Bounds 1000³ cube, hazards `[]`
//
// DOM-free: this module has no runtime imports from three or any browser-only
// API, per the core/ determinism contract (src/core/README.md). The numbers
// here are pure data; their consumers in battle/ may use Three.js Vector3 for
// the actual ops.

import type { Bounds, Hazard, PlanetModifierId, ShipClassId, SystemContext } from './types';

// =============================================================================
// §1. Combat — per-shipClass kinematics, hp, hull radius, and weapon stats.
// Source: battle.md.
// =============================================================================

// Per-class maximum forward speed, in **units per tick** (`Velocity` is
// units-per-tick — there is no `dt` multiplication in the integration
// step).
const MAX_FORWARD_SPEED: Readonly<Record<ShipClassId, number>> = {
  frigate: 2.7,
  cruiser: 1.7,
  destroyer: 0.83,
};

// Per-class maximum per-tick rotation magnitude, in **radians per tick**.
// Used to clamp `Heading` rotation toward a `Target`. Numbers from
// battle.md.
const MAX_TURN_RATE: Readonly<Record<ShipClassId, number>> = {
  frigate: 0.1,
  cruiser: 0.06,
  destroyer: 0.03,
};

// Per-class HP. Both fields are integers and clamp to [0, max] when applied
// (battle.md). Used by `materializeBattle` and the debug-spawn path in
// battle/spawn.ts to size new ship entities.
const HP_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: 80,
  cruiser: 240,
  destroyer: 800,
};

// Per-class hull radius (sphere radius for hit detection per battle.md).
// Sphere-vs-sphere checks compare squared distance to the squared radius —
// no `Math.sqrt`. v1 deliberately uses a single isotropic sphere.
const HULL_RADIUS: Readonly<Record<ShipClassId, number>> = {
  frigate: 8,
  cruiser: 14,
  destroyer: 24,
};

// Per-class weapon stats per battle.md. `damage` and the integer-typed tick
// fields stay integer (the determinism contract; battle.md). `range` and
// `projectileSpeed` are floats — `range` only enters the squared comparison
// `sqDist <= range²` so it never rounds; `projectileSpeed` is the magnitude
// `Heading * projectileSpeed` writes onto the projectile velocity at fire
// time, also never rounded.
type WeaponStats = {
  readonly damage: number;
  readonly range: number;
  readonly baseCooldownTicks: number;
  readonly projectileSpeed: number;
  readonly projectileLifetimeTicks: number;
  // Area-of-effect blast radius in world units. `0` = single-target (no
  // splash). On impact, ProjectileSystem applies the projectile's stamped
  // damage to every *other* enemy ship whose hull centre is within
  // `splashRadius` of the impact point (`distSq <= splashRadius²`), with
  // each victim's `armor` applied independently. This is the anti-swarm
  // lever: a capital ship's gun clears a clustered frigate ball, the direct
  // counter to spam (battle.md, Shots and damage). Unscaled by
  // `combatSpeedMultiplier` — like `range`/`damage`, it is a tactical-shape
  // value, not a pacing value, and only enters a squared-distance compare so
  // it never rounds.
  readonly splashRadius: number;
};

const WEAPON_FOR_CLASS: Readonly<Record<ShipClassId, WeaponStats>> = {
  frigate: {
    damage: 8,
    range: 200,
    baseCooldownTicks: 15,
    projectileSpeed: 10,
    projectileLifetimeTicks: 60,
    splashRadius: 0,
  },
  cruiser: {
    damage: 30,
    range: 250,
    baseCooldownTicks: 45,
    projectileSpeed: 8.3,
    projectileLifetimeTicks: 90,
    splashRadius: 30,
  },
  destroyer: {
    damage: 80,
    range: 350,
    baseCooldownTicks: 90,
    projectileSpeed: 6.7,
    projectileLifetimeTicks: 120,
    splashRadius: 60,
  },
};

// Global pacing multiplier applied at the balance accessor boundary. 0.5 =
// half-speed combat: ships move and fire half as fast, projectiles travel
// half as fast, cooldowns and projectile lifetimes scale inversely so range
// thresholds and DPS-per-distance ratios stay constant. The base tables
// above are the design values; this multiplier is a polish lever stacked on
// top so combat reads at the camera instead of blurring past.
//
// Determinism: 0.5 is exactly representable in IEEE-754, and so are all
// products against the integer base tables (15 / 0.5 = 30.0 exactly; 2.7 *
// 0.5 = 1.35; etc). `Math.round` of an exact rational keeps the integer
// cooldown / lifetime fields integer across V8 / SpiderMonkey / JSC — a
// future non-integer multiplier would round to the nearest tick but stay
// browser-identical because `Math.round` is IEEE-754-specified for finite
// inputs.
export const combatSpeedMultiplier = 0.5;

export function maxSpeedFor(shipClass: ShipClassId): number {
  return MAX_FORWARD_SPEED[shipClass] * combatSpeedMultiplier;
}

export function maxTurnRateFor(shipClass: ShipClassId): number {
  return MAX_TURN_RATE[shipClass] * combatSpeedMultiplier;
}

export function hpForClass(shipClass: ShipClassId): number {
  return HP_FOR_CLASS[shipClass];
}

export function hullRadiusFor(shipClass: ShipClassId): number {
  return HULL_RADIUS[shipClass];
}

// Per-class **armor** — a flat damage threshold subtracted from every
// incoming hit at impact (DamageSystem: `effective = max(minHitDamage,
// incoming - armor)`). This is the defensive half of the trinity that makes
// a capital ship worth its credits: a destroyer shrugs off frigate
// pea-shooters (8 damage − 8 armor → the `minHitDamage` floor) while a
// cruiser/destroyer's heavier shot still bites through it. Armor is a
// property of the **target**, so it is applied at impact rather than stamped
// onto the projectile at fire time (unlike the bankruptcy multiplier and
// `damage`, which are firer-side — battle.md).
//
// The ladder is **deliberately sublinear** (not the 1×/4×/12× cost ratio the
// capture-weight and DPS ladders use): armor that scaled with cost would make
// frigates do exactly `minHitDamage` against everything and erase their role.
// Holding cruiser/destroyer armor below frigate damage (8) keeps a frigate
// screen meaningfully chipping while still collapsing swarm DPS against a
// capital hull. Integers — the subtraction stays exact across engines.
// Re-tune at playtest.
const ARMOR_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: 0,
  cruiser: 4,
  destroyer: 8,
};

export function armorFor(shipClass: ShipClassId): number {
  return ARMOR_FOR_CLASS[shipClass];
}

// Floor on post-armor damage (DamageSystem). Guarantees armor never grants
// full immunity: every hit lands at least `minHitDamage`, so a large enough
// frigate swarm still chips a destroyer down and frigates retain a
// screening / capture-pressure role rather than becoming dead weight against
// any armored hull. Integer — the `Math.max` floor keeps damage integral.
export const minHitDamage = 1;

// Dogfight right-bank — uniform per-tick rotation of the ship's velocity
// direction away from `heading` toward the ship's right (XZ
// perpendicular, right-hand rule about world +Y: `right = heading × up`).
// Combined with targeting-driven heading rotation toward the moving
// target, two engaging ships pursue along arcs rather than ramming
// head-on; the lag between velocity direction and the line-to-target
// produces a swooping dogfight loop. The blended velocity direction is
// `heading + bias * right`, renormalised to per-class max speed.
//
// A distance-ramped variant (`heading + bias * ramp * right` inside a
// per-pair engagement radius) was tried first; it produced stable
// closed orbits in swarm geometries (8-vs-8 materialize spawn) where
// the bank rate happened to match the per-class turn rate, and battles
// failed to wipe under the determinism caps. The uniform bank breaks
// that resonance because the bank angle is independent of distance, so
// no specific orbit radius can self-stabilise.
//
// `bias = 0.2` ⇒ ~11.3° bank, the largest value that keeps every
// existing determinism scenario inside its tick budget. Higher values
// (0.3+) reintroduce swarm-stalemate behaviour; lower values shrink the
// visual orbit toward jousting.
export const dogfightOrbitBias = 0.2;

export function weaponFor(shipClass: ShipClassId): WeaponStats {
  const base = WEAPON_FOR_CLASS[shipClass];
  // Spatial values (`projectileSpeed`) scale with the multiplier; tick-count
  // values (`baseCooldownTicks`, `projectileLifetimeTicks`) scale inversely
  // so a ship that took N ticks to fire at the base pacing takes N/mult
  // ticks here, and a projectile that travelled distance D at the base
  // pacing still travels D before expiring. `Math.max(1, ...)` is a floor
  // against pathological multipliers (>1) that could otherwise round a
  // small cooldown to 0 ticks and lock the WeaponSystem in a per-tick fire
  // loop. `damage` and `range` are unscaled — DPS-per-distance and the
  // squared-range comparison should not shift with pacing.
  return {
    damage: base.damage,
    range: base.range,
    // `splashRadius` is a spatial extent like `range` — unscaled so the
    // blast footprint at the camera doesn't shrink/grow with the pacing
    // multiplier.
    splashRadius: base.splashRadius,
    projectileSpeed: base.projectileSpeed * combatSpeedMultiplier,
    baseCooldownTicks: Math.max(1, Math.round(base.baseCooldownTicks / combatSpeedMultiplier)),
    projectileLifetimeTicks: Math.max(
      1,
      Math.round(base.projectileLifetimeTicks / combatSpeedMultiplier),
    ),
  };
}

// =============================================================================
// §1b. Combat steering — firing lines and strafing runs (anti-clipping).
//
// The original v1 movement model snapped `velocity = heading * maxSpeed` and
// had no separation, so both fleets collapsed onto the battle origin and ships
// flew through each other. This block holds the tunables for the role-based
// steering model in `src/battle/systems/movement.ts`:
//   - Capitals (cruiser/destroyer) hold a firing line at weapon range and
//     trade volleys; frigates make strafing passes and break off to re-attack.
//   - Every ship keeps clear air via a purely-radial separation nudge.
//   - Velocity is acceleration-limited toward its desired value, so capitals
//     read as ponderous and frigates as agile.
//
// Determinism (battle.md): every consumer is vector math + `Math.sqrt`
// (IEEE-754 correctly-rounded) — no transcendentals, no `Math.random`, no
// wall-clock. The values below are exactly representable in IEEE-754 and every
// product against the integer base tables is exact.
//
// Anti-stalemate rationale (the historical failure these numbers must avoid):
// a distance-ramped *tangential* bank once produced stable closed orbits that
// never resolved (see `dogfightOrbitBias` above). This model never
// reintroduces a distance-ramped tangential term — separation is purely
// *radial* (repulsive), the dogfight bank stays uniform, and capitals hold
// *inside* their own weapon range (`standoffRangeFraction < 1`) so they fire
// every cooldown while holding. Because WeaponSystem fires on in-range with no
// facing check, a holding/strafing ship always drains enemy HP → the battle
// resolves by attrition, never by collision.
// =============================================================================

export type ShipRole = 'skirmisher' | 'capital';

// Per-class combat role. Skirmishers (frigates) strafe and break off; capitals
// (cruiser/destroyer) hold a standoff firing line. Read by MovementSystem
// (steering branch) and TargetingSystem (skirmisher focus-fire bias).
const SHIP_ROLE: Readonly<Record<ShipClassId, ShipRole>> = {
  frigate: 'skirmisher',
  cruiser: 'capital',
  destroyer: 'capital',
};

export function shipRoleFor(shipClass: ShipClassId): ShipRole {
  return SHIP_ROLE[shipClass];
}

// Capital station-keeping: a capital advances until it is within
// `standoffRangeFraction` of its own weapon range, then holds and trades fire.
// `< 1` guarantees the holding ship sits inside firing range (so it fires
// every cooldown). 0.6 = hold at 60% range: far enough to read as a standoff
// firing line, close enough that capital splash overlaps and focus-fire
// concentrates so even a large capital-heavy engagement resolves in bounded
// time (a wider 0.8 standoff measurably stalls a 50-v-50 destroyer grind — the
// hulls spread too far for splash/focus to bite). Re-tune in `?scene=battle`.
export const standoffRangeFraction = 0.6;

// Width (world units) of the band around the standoff distance over which a
// capital's forward speed ramps advance(+max) → hold(~0) → ease-back(−max). A
// band rather than a hard threshold prevents bang-bang oscillation; the
// capital eases onto its line. Signed linear ramp — exact in IEEE-754.
export const standoffBandDistance = 60;

// Per-class separation influence radius (world units). NOTE: deliberately
// tuned to the *rendered* footprint, not the sim `hullRadius` — GLB ship
// models render at ~0.4× of a real-meter authored scale
// (src/render/instancedShip.ts), much larger than the sim `hullRadius`
// (8/14/24), so spacing keyed off `hullRadius` would still look like overlap
// at the camera. Repulsion ramps linearly from full at d=0 to 0 at this
// radius. Re-tune in `?scene=battle`.
const SEPARATION_RADIUS: Readonly<Record<ShipClassId, number>> = {
  frigate: 30,
  cruiser: 55,
  destroyer: 90,
};

export function separationRadiusFor(shipClass: ShipClassId): number {
  return SEPARATION_RADIUS[shipClass];
}

// Per-class cap on the separation contribution, as a fraction of `maxSpeed`.
// Capitals get a larger budget to spread into a line; skirmishers are capped
// well below 1 so separation can never overpower pursuit (the anti-orbit
// guarantee — a skirmisher always fundamentally flies at its target).
const SEPARATION_MAX_BIAS: Readonly<Record<ShipClassId, number>> = {
  frigate: 0.35,
  cruiser: 0.5,
  destroyer: 0.5,
};

export function separationMaxBiasFor(shipClass: ShipClassId): number {
  return SEPARATION_MAX_BIAS[shipClass];
}

// Per-class steering acceleration cap (world units per tick²) — the maximum
// change in the velocity vector per tick. Gives ships inertia/weight: a
// destroyer (0.05) takes many ticks to redirect (ponderous), a frigate (0.4)
// is snappy. Authored at the same post-`combatSpeedMultiplier` scale as
// `maxSpeedFor`'s output, so the ticks-to-redirect ratio reads directly
// against the effective max speeds (frigate 1.35 / cruiser 0.85 / destroyer
// 0.415). Re-tune in `?scene=battle`.
const MAX_ACCEL: Readonly<Record<ShipClassId, number>> = {
  frigate: 0.4,
  cruiser: 0.12,
  destroyer: 0.05,
};

export function maxAccelFor(shipClass: ShipClassId): number {
  return MAX_ACCEL[shipClass];
}

// Skirmisher focus-fire: when a skirmisher (frigate) chooses a target, an enemy
// *capital*'s squared distance is multiplied by this (`< 1`) so capitals "feel"
// closer and win selection unless a non-capital is much nearer — the
// "concentrate fire on the flagship" beat. Capitals keep pure nearest-enemy
// targeting. Float multiply + compare, deterministic (battle.md).
export const capitalTargetingBias = 0.4;

// Battle-line spawn (`materializeBattle`): per-class lateral spacing (world
// units) between adjacent ships along the firing line, tuned to the rendered
// footprint so the line reads clean at spawn (same footprint rationale as
// `SEPARATION_RADIUS`).
const BATTLE_LINE_SPACING: Readonly<Record<ShipClassId, number>> = {
  frigate: 35,
  cruiser: 70,
  destroyer: 110,
};

export function battleLineSpacingFor(shipClass: ShipClassId): number {
  return BATTLE_LINE_SPACING[shipClass];
}

// Skirmishers spawn this many world units forward (toward the enemy) of their
// faction's capital line, so the frigate screen leads the strafing runs and the
// capitals form the back line.
export const skirmisherScreenOffset = 40;

// =============================================================================
// §2. Audio — projectile near-miss detection band (audio.md).
// =============================================================================

// `projectile.nearMiss` detection band — units of additional radius beyond
// the target ship's `hullRadius` within which a non-intersecting projectile
// fires the near-miss whoosh SFX (audio.md). The detection is `hullRadius² <
// distSq <= (hullRadius + nearMissRadius)²` against the projectile's
// recorded `targetEntityId` (battle.md — the recorded id is kept
// specifically for this use). 16 units is roughly the visual envelope of a
// cruiser's shot at v1 projectile speeds and reads as a clean "they shot, it
// whooshed past me" cue without overlapping the impact band.
export const nearMissRadius = 16;

// =============================================================================
// §3. Economy — credits, income, costs, maintenance, build seconds,
// bankruptcy. Source: economy.md.
//
// All integer except the two bankruptcy multipliers (economy.md — the only
// fractional math in the sim, applied via `Math.floor` at fire time).
// =============================================================================

// Starting credits per faction at session boot. Sized so a faction can
// immediately queue ~5 frigates.
export const startingCredits = 500;

// Baseline per-system, per-second income. Applied at 1 Hz cadence
// (`tick % 30 === 0`) per economy.md.
//
// Per-system income is AUTHORED per world (`content/map` → `Planet.income`):
// Perpetua, the capital, out-earns Muskeg, a bog. This constant is
// the **fallback/baseline**: any planet without an explicit `income`
// (hand-built test literals, replay fixtures) accrues this flat rate via
// `incomeForPlanet`; the determinism canary fixtures depend on it. Low
// enough that production replenishment can't outpace the transit + capture
// rhythm.
export const incomePerSystemPerSecond = 8;

// Resolve a planet's per-second income: its authored `income` if present,
// else the flat `incomePerSystemPerSecond` baseline. Single source of truth
// shared by the economy reducer (`galaxy/economy.ts`) and the HUD credit-rate
// derivers (`ui/galaxyHudState.ts`) so the displayed rate never drifts from
// the rate the next cadence fire actually applies. Structural param (not the
// full `Planet` type) keeps `core/balance` free of a types.ts import cycle.
export function incomeForPlanet(planet: {
  readonly income?: number;
  readonly modifiers?: readonly PlanetModifierId[];
}): number {
  let income = planet.income ?? incomePerSystemPerSecond;
  // Fold in any flat income bonuses from this system's modifiers (e.g.
  // `trade-hub`). Integer add only — no float — so the economy reducer's
  // per-cadence credit math stays exact and engine-independent.
  for (const id of planet.modifiers ?? []) {
    income += modifierEffect(id).incomeBonus ?? 0;
  }
  return income;
}

// Grade a per-second income into a short economic-tier label for display. The
// bands mirror the authored income tiers documented in
// `content/map` (capital ecumenopolis at the top, primitive
// backwaters at the bottom), giving the player an at-a-glance read of a
// system's economic worth alongside the raw rate. Presentation-only — no sim
// code branches on this; the economy reducer reads the numeric income.
export function incomeTierLabel(income: number): string {
  if (income >= 21) return 'Capital';
  if (income >= 17) return 'Major';
  if (income >= 13) return 'Rich';
  if (income >= 9) return 'Prosperous';
  if (income >= 6) return 'Modest';
  return 'Backwater';
}

// Highest defense floor the capture mechanic is allowed to reach. The capture
// rule is `effective = max(0, safeSqrt(power) - defenseFloorFor(planet))` and
// `safeSqrt` clamps its input at `capturePowerClamp` (= 25), so the maximum
// possible `safeSqrt(power)` is `sqrt(25) = 5`. A floor of 5 is therefore
// uncapturable by *any* fleet; 4 is the highest floor a maxed fleet can still
// clear (`effective = 1`). We clamp the *post-modifier* floor here so a
// `fortress` bonus can never lock a system out of capture. The value equals the
// current authored ceiling (Perpetua), so this is a no-op for existing maps
// and the determinism canary is untouched — it only caps modifier-inflated or
// future stacked floors. INVARIANT (asserted in tests): must stay strictly
// below `safeSqrt(capturePowerClamp)`.
export const maxDefenseFloor = 4;

// Resolve a planet's defense floor — the `safeSqrt(shipCount)` threshold an
// attacker must clear before capture progress can accrue. Mirrors the
// `incomeForPlanet` precedent: optional `defenseRating` on `Planet`, default
// 0 means "no defense". Modifier `captureFloorBonus`es (e.g. `fortress`) fold
// in here, then the total is clamped to `maxDefenseFloor` so capture is always
// physically possible. Capture reducer (`galaxy/capture.ts`) and the
// PlanetPanel "Defended (need >N ships)" label both read through this.
export function defenseFloorFor(planet: {
  readonly defenseRating?: number;
  readonly modifiers?: readonly PlanetModifierId[];
}): number {
  let floor = planet.defenseRating ?? 0;
  for (const id of planet.modifiers ?? []) {
    floor += modifierEffect(id).captureFloorBonus ?? 0;
  }
  return Math.min(maxDefenseFloor, floor);
}

// =============================================================================
// §3a. Occupation resistance.
//
// A freshly-captured world resists its new owner. `Planet.occupationResistance`
// is a fixed-point integer on a `0..occupationResistanceMax` scale (10000 ≙ 100.00%
// — the UI divides by 100 to read a percent), seeded to `occupationResistanceInitial`
// on the `Unowned → Owned` claim (galaxy/occupation.ts `applyOccupationStep`) and
// decayed toward 0 on the same 1 Hz cadence as income/maintenance. The fine scale
// exists so decay can be slower than 1%/s AND so the rapid-expansion divisor (below)
// can dilute the rate fractionally while staying integer. While resistance is high
// the world's income is penalized — net-negative near full — so conquest carries an
// up-front holding cost; pacifying it restores the full take.
//
// Rapid-expansion penalty: `occupationDecayPerSecond` divides the decay rate by how
// many worlds the owner is *currently* occupying (uniform dilution — garrisoned and
// ungarrisoned alike). The more you grab at once, the slower they ALL pacify, so a
// blitz of captures drains your economy for longer than the grabs benefit it.
//
// Determinism: every value here is an integer, and every formula below is
// `Math.floor`/`Math.min`/`Math.max` over integer inputs — exact and
// engine-identical (economy.md integer rule). Resistance enters the canonical state
// hash (galaxy/replay/canonicalize.ts) since it drives credits.
// =============================================================================

// Resistance scale + the value a world is seeded to at the moment of capture.
// Fixed-point: `10000` reads as `100.00%` (UI shows `value / 100`) and makes the
// penalty math a clean "× R / max". The fine granularity lets decay run slower than
// 1%/s and lets the expansion divisor dilute the rate without rounding to nothing.
export const occupationResistanceMax = 10000;
export const occupationResistanceInitial = 10000;

// Income-penalty strength: at full resistance the penalty is this multiple of the
// world's base income, so `2` makes a just-captured world's *effective* income
// `-base` (a drain equal to its peacetime take), crossing break-even at half
// resistance and climbing to full income at R=0. Integer so `floor(base · factor ·
// R / max)` stays exact. UNCHANGED across the rescale — the formula divides by
// `occupationResistanceMax`, so the income curve is identical in percent terms.
export const occupationIncomePenaltyFactor = 2;

// Decay (resistance points per simulated second, applied on the economy cadence) at
// the 0..occupationResistanceMax scale. `occupationDecayBase` always applies
// (ungarrisoned, single occupation ⇒ ~250 s to pacify). Garrison capture-power adds
// `occupationDecayGarrisonWeight` per point at full weight (a cruiser garrison, power
// 4, ⇒ ~50 s); a merely-docked owner fleet adds the same at quarter weight (the small
// "present military" benefit). `occupationDecayCap` bounds the fastest *pre-dilution*
// pacification at ~20 s so a huge stack can't make occupation costless. After the
// rapid-expansion divisor, `occupationDecayMinPerSecond` floors the rate so a heavily
// over-extended side's worlds still eventually pacify.
export const occupationDecayBase = 40;
export const occupationDecayGarrisonWeight = 40;
export const occupationDecayFleetPowerDivisor = 4;
export const occupationDecayCap = 500;
export const occupationDecayMinPerSecond = 8;

// Rapid-expansion tolerance `K` for the decay divisor `K / (K + (count - 1))`, where
// `count` is the owner's currently-resisting world count. Low `K` = harsh: at K=2 a
// 2nd simultaneous occupation cuts every world's pacify rate to 2/3, a 3rd to 1/2.
export const occupationExpansionTolerance = 2;

// Resolve a planet's occupation resistance — optional field, default 0 ("pacified").
// Mirrors the `incomeForPlanet` / `defenseFloorFor` precedent. Structural param
// (not the full `Planet` type) keeps `core/balance` free of a types.ts import cycle.
export function occupationResistanceFor(planet: {
  readonly occupationResistance?: number;
}): number {
  return planet.occupationResistance ?? 0;
}

// A planet's per-second income AFTER the occupation penalty. The single source of
// truth shared by the economy reducer (`galaxy/economy.ts`) and the HUD credit-rate
// derivers (`ui/galaxyHudState.ts`) so the displayed rate never drifts from the rate
// the next cadence fire applies. Returns the unpenalized `incomeForPlanet` when the
// world has no resistance; otherwise subtracts `floor(base · factor · R / max)`,
// which exceeds `base` near R=max and so yields a NEGATIVE contribution (the drain).
export function effectiveIncomeForPlanet(planet: {
  readonly income?: number;
  readonly occupationResistance?: number;
  // Threaded into `incomeForPlanet` below so income modifiers (e.g. `trade-hub`)
  // are folded into `base` before the occupation penalty applies.
  readonly modifiers?: readonly PlanetModifierId[];
}): number {
  const base = incomeForPlanet(planet);
  const r = occupationResistanceFor(planet);
  if (r <= 0) return base;
  const penalty = Math.floor((base * occupationIncomePenaltyFactor * r) / occupationResistanceMax);
  return base - penalty;
}

// Resistance points removed per simulated second for a planet, given the capture
// power its owner has on-site and how many worlds that owner is currently occupying.
// `garrisonPower` (sum of `captureWeightFor` over the garrison) and `dockedOwnerPower`
// (owner fleets docked at the system, at `1 / occupationDecayFleetPowerDivisor`) each
// add `occupationDecayGarrisonWeight` per point; the sum is capped at
// `occupationDecayCap`. The rapid-expansion divisor `K / (K + (resistingCount - 1))`
// then dilutes the whole rate — more simultaneous occupations ⇒ slower pacification
// everywhere — and `occupationDecayMinPerSecond` floors the result so worlds always
// eventually pacify. Integer-only.
export function occupationDecayPerSecond(
  garrisonPower: number,
  dockedOwnerPower: number,
  resistingCount: number,
): number {
  const raw =
    occupationDecayBase +
    garrisonPower * occupationDecayGarrisonWeight +
    Math.floor(
      (dockedOwnerPower * occupationDecayGarrisonWeight) / occupationDecayFleetPowerDivisor,
    );
  const capped = Math.min(raw, occupationDecayCap);
  const n = Math.max(1, resistingCount);
  const diluted = Math.floor(
    (capped * occupationExpansionTolerance) / (occupationExpansionTolerance + (n - 1)),
  );
  return Math.max(occupationDecayMinPerSecond, diluted);
}

// Per-class credit cost (one-time at enqueue per economy.md). High enough
// that each ship reads as a meaningful commitment rather than a disposable
// token. The ratio is 1× / 4× / 12× — `cruiserCost` and `destroyerCost` still
// scale as strategic investments above the frigate baseline.
export const frigateCost = 150;
export const cruiserCost = 600;
export const destroyerCost = 1800;

// Per-class per-second maintenance — charged on the same 1 Hz cadence as
// income (economy.md). All ships pay (in fleets, in garrison, in battle) —
// there is no "in combat, suspend maintenance" carve-out. At 25 for a
// destroyer (~12.5× frigate, the full cost-ladder ratio) a single capital
// ship would eat most of a mid-game economy; 18 (9×) keeps a destroyer a
// real ongoing commitment without making the class feel unaffordable to
// field.
export const frigateMaintenancePerSecond = 2;
export const cruiserMaintenancePerSecond = 8;
export const destroyerMaintenancePerSecond = 18;

// Per-class build duration in **seconds** (converted to ticks at the read
// site via `seconds * tickHz`). Long enough that production replenishment
// can't outpace the slower transit + capture rhythm — keeps each frigate
// a meaningful commitment and shifts destroyers firmly into the
// "minute-and-a-half investment" regime.
export const frigateBuildSeconds = 22;
export const cruiserBuildSeconds = 50;
export const destroyerBuildSeconds = 90;

// Bankruptcy state-machine timing (economy.md). Both are integer seconds;
// the reducer multiplies by `tickHz` at the read site to convert to ticks.
//   - `bankruptcyOnsetSeconds = 10`: 300 ticks below zero → Bankrupt.
//   - `bankruptcyRecoverySeconds = 20`: 600 ticks above threshold → Solvent.
//     Recovery is deliberately slower than onset.
//   - `bankruptcyRecoverThreshold = 50`: hysteresis floor; recovery requires
//     a positive credits buffer, not bare break-even.
export const bankruptcyOnsetSeconds = 10;
export const bankruptcyRecoverySeconds = 20;
export const bankruptcyRecoverThreshold = 50;

// Bankruptcy multipliers from economy.md / battle.md. Both are referenced by
// `weaponSystem` at fire time: damage gets multiplied by the damage
// multiplier, base cooldown gets multiplied by the cooldown multiplier, both
// passed through `Math.floor` (battle.md single rounding rule). Solvent
// factions skip the multiplication entirely (effectively a `1` multiplier —
// but the system never multiplies by `1` to avoid an IEEE-754 round-trip on
// integer inputs).
export const bankruptcyDamageMultiplier = 0.9;
export const bankruptcyCooldownMultiplier = 1.1;

// Per-class lookup helpers — the build / maintenance / cost reducers read
// costs/maintenance/build-times by `ShipClassId` rather than hardcoding the
// per-class branch.
const COST_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: frigateCost,
  cruiser: cruiserCost,
  destroyer: destroyerCost,
};

const MAINTENANCE_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: frigateMaintenancePerSecond,
  cruiser: cruiserMaintenancePerSecond,
  destroyer: destroyerMaintenancePerSecond,
};

const BUILD_SECONDS_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: frigateBuildSeconds,
  cruiser: cruiserBuildSeconds,
  destroyer: destroyerBuildSeconds,
};

export function costFor(shipClass: ShipClassId): number {
  return COST_FOR_CLASS[shipClass];
}

export function maintenancePerSecondFor(shipClass: ShipClassId): number {
  return MAINTENANCE_FOR_CLASS[shipClass];
}

// Garrison ships are mothballed reserves — skeleton crews, powered-down
// reactors — and pay a FRACTION of fleet upkeep: the planet's full-rate
// garrison sum divided by `garrisonMaintenanceDivisor`, floored once per
// planet (integer determinism; a small garrison can floor to literally 0).
// This is the "build now, store until needed" lever: parking ships in
// garrison is cheap, deploying them to a fleet puts them on full payroll,
// and garrisons still defend their system (encounter detection + capture
// defense read garrison presence regardless of what it costs).
// `garrisonUpkeepPerSecond` is the single source of truth shared by the
// economy reducer, the HUD economy ledger, PlanetPanel, and AI intel.
export const garrisonMaintenanceDivisor = 5;

export function garrisonUpkeepPerSecond(
  garrison: readonly { readonly shipClass: ShipClassId }[],
): number {
  let fullRate = 0;
  for (const ship of garrison) fullRate += maintenancePerSecondFor(ship.shipClass);
  return Math.floor(fullRate / garrisonMaintenanceDivisor);
}

export function buildSecondsFor(shipClass: ShipClassId): number {
  return BUILD_SECONDS_FOR_CLASS[shipClass];
}

// -----------------------------------------------------------------------------
// Planetary modifiers — static, authored per-system traits (see
// `PlanetModifierId` in core/types.ts). This registry is the single source of
// truth for every modifier's magnitude *and* its player-facing label/blurb, so
// adding a new trait is a one-row change here. Multiplier fields apply to an
// integer (ticks / credits) and are immediately `Math.floor`'d at the read
// site (the bankruptcy-multiplier rounding precedent), so float use stays
// determinism-safe; bonus fields are integer adds.
// -----------------------------------------------------------------------------

export type ModifierEffect = {
  // Multiply ship build *ticks* (then floor, min 1). <1 = faster.
  readonly buildTimeMult?: number;
  // Multiply ship build *credit cost* (then floor). <1 = cheaper.
  readonly buildCostMult?: number;
  // Flat integer added to per-second income.
  readonly incomeBonus?: number;
  // Integer added to the capture floor (clamped to `maxDefenseFloor`).
  readonly captureFloorBonus?: number;
  // Extra fog-of-war reveal hops from this system (presentation-only — read by
  // `galaxy/visibility.ts`, never by a sim reducer, so it cannot perturb the
  // determinism canary).
  readonly sensorBonusHops?: number;
  // Multiply docked/garrison ship HP regen (then floor, min 1). >1 = faster
  // repairs (see `regenPerSecondFor`).
  readonly regenMult?: number;
  // Player-facing display (PlanetPanel pill + HUD glyph tooltip).
  readonly label: string;
  readonly blurb: string;
};

const MODIFIER_EFFECTS: Readonly<Record<PlanetModifierId, ModifierEffect>> = {
  shipyard: {
    buildTimeMult: 0.75,
    label: 'Shipyard',
    blurb: 'Ship build time -25%',
  },
  'trade-hub': {
    incomeBonus: 12,
    label: 'Trade Hub',
    blurb: 'Income +12/s',
  },
  fortress: {
    captureFloorBonus: 1,
    label: 'Fortress',
    blurb: 'Defense rating +1',
  },
  foundry: {
    buildCostMult: 0.8,
    label: 'Foundry',
    blurb: 'Ship build cost -20%',
  },
  'sensor-array': {
    sensorBonusHops: 1,
    label: 'Sensor Array',
    blurb: 'Sees one lane further',
  },
  'repair-yard': {
    regenMult: 3,
    label: 'Repair Yard',
    blurb: 'Ship repairs 3x faster',
  },
};

export function modifierEffect(id: PlanetModifierId): ModifierEffect {
  return MODIFIER_EFFECTS[id];
}

// Permanent infrastructure: each trait can be acquired once per world.
// Trade hubs repay their cost in 100 peaceful seconds; industrial upgrades
// reward sustained production rather than replacing the opening fleet budget.
export const PLANET_UPGRADES: readonly PlanetModifierId[] = [
  'trade-hub',
  'shipyard',
  'foundry',
  'fortress',
  'sensor-array',
  'repair-yard',
];

const PLANET_UPGRADE_COST: Readonly<Record<PlanetModifierId, number>> = {
  'trade-hub': 1200,
  shipyard: 900,
  foundry: 1500,
  fortress: 750,
  'sensor-array': 450,
  'repair-yard': 600,
};

export function planetUpgradeCost(id: PlanetModifierId): number {
  return PLANET_UPGRADE_COST[id];
}

// -----------------------------------------------------------------------------
// Ship HP regeneration. Ships parked at a FRIENDLY, PEACEFUL world (docked
// fleets + the garrison; no active encounter in the system, no capture in
// progress on the planet) slowly regain hull HP on the 1 Hz economy cadence
// (`galaxy/regen.ts`).
//
// Rate: `shipRegenPercentPerSecond`% of the class's max HP per second,
// floored, min 1 HP/s — so every class repairs in ~100s baseline (frigate
// 1/s, cruiser 2/s, destroyer 8/s) and a `repair-yard` world (regenMult)
// cuts that to ~33s. Single floor at the read site, integer output — the
// same determinism posture as the build-time multipliers above.
// -----------------------------------------------------------------------------

export const shipRegenPercentPerSecond = 1;

export function regenPerSecondFor(
  shipClass: ShipClassId,
  planet?: { readonly modifiers?: readonly PlanetModifierId[] },
): number {
  let mult = 1;
  for (const id of planet?.modifiers ?? []) {
    mult *= modifierEffect(id).regenMult ?? 1;
  }
  return Math.max(1, Math.floor((hpForClass(shipClass) * shipRegenPercentPerSecond * mult) / 100));
}

// Resolve a planet's ship build duration in **ticks** for a class, folding in
// any `buildTimeMult` modifiers (e.g. `shipyard`). The base `buildSecondsFor *
// tickHz` integer is multiplied by the product of the multipliers, then floored
// (single rounding rule) and clamped to a minimum of 1 tick so a build can
// never complete instantly. `tickHz` is passed in (rather than imported) to
// keep `core/balance` free of a clock import. Read by the build-queue enqueue.
export function buildTicksForPlanet(
  planet: { readonly modifiers?: readonly PlanetModifierId[] },
  shipClass: ShipClassId,
  tickHz: number,
): number {
  let mult = 1;
  for (const id of planet.modifiers ?? []) {
    mult *= modifierEffect(id).buildTimeMult ?? 1;
  }
  return Math.max(1, Math.floor(buildSecondsFor(shipClass) * tickHz * mult));
}

// Resolve a planet's per-ship build *credit cost* for a class, folding in any
// `buildCostMult` modifiers (e.g. `foundry`). Floored once (single rounding
// rule). Read by the build-queue enqueue; the resulting cost is stored on the
// `BuildOrder.creditsPaid` so cancel-refund returns the discounted amount.
export function buildCostForPlanet(
  planet: { readonly modifiers?: readonly PlanetModifierId[] },
  shipClass: ShipClassId,
): number {
  let mult = 1;
  for (const id of planet.modifiers ?? []) {
    mult *= modifierEffect(id).buildCostMult ?? 1;
  }
  return Math.floor(costFor(shipClass) * mult);
}

// Per-class **capture weight** — how much conquest pressure one hull projects
// onto a contested planet (galaxy.md, Captures). Capture doesn't count hulls
// 1:1; the per-tick rule sums these weights over the faction's ships present
// and feeds the total (the planet's "capture power") into `safeSqrt`. A
// destroyer therefore advances a capture — and clears a `defenseRating` floor
// — far faster than a frigate.
//
// The ladder is **deliberately the cost ratio** (1× / 4× / 12×, matching
// `frigateCost` / `cruiserCost` / `destroyerCost` above): a ship's conquest
// weight equals its credit investment, so paying for a capital ship buys
// proportional siege power. Integer weights are load-bearing for determinism —
// summed power stays an integer in `[0, capturePowerClamp]`, so the
// `safeSqrt` lookup table (src/core/safeSqrt.ts) remains exact across engines.
const CAPTURE_WEIGHT_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: 1,
  cruiser: 4,
  destroyer: 12,
};

export function captureWeightFor(shipClass: ShipClassId): number {
  return CAPTURE_WEIGHT_FOR_CLASS[shipClass];
}

// Per-class **combat weight** — the singleplayer AI's heuristic estimate of a
// hull's *battle* value under the armor+splash trinity (battle.md). It is the
// combat analogue of `captureWeightFor`: where capture weight measures conquest
// pressure, combat weight measures "who wins the fight".
//
// The ladder is **deliberately superlinear** — steeper than the 1× / 4× / 12×
// cost/capture ratio — because armor + splash make a capital beat *far* more
// frigates than its credit ratio implies: a frigate's 8 damage is floored to
// `minHitDamage` (1) against destroyer armor (8), while the destroyer's
// 60-radius splash clears a clustered frigate ball in a single volley. Pricing
// a destroyer at only 12 frigates (its capture/cost weight) would let the AI
// keep mistaking a frigate swarm for a winning fleet — the exact frigate-spam
// misjudgement this lever corrects. Re-tune at playtest.
//
// IMPORTANT — AI-only: this is read **exclusively** by `src/ai/` (route
// CONFIDENCE and merge "beat local" comparisons). The sim reducers
// (`galaxy/`, `battle/`) never read it, so changing these numbers cannot
// perturb the determinism canary's per-tick hashes. Integers keep the AI's
// power sums exact and order-independent (the determinism contract, ai.md).
const COMBAT_WEIGHT_FOR_CLASS: Readonly<Record<ShipClassId, number>> = {
  frigate: 1,
  cruiser: 6,
  destroyer: 24,
};

export function combatWeightFor(shipClass: ShipClassId): number {
  return COMBAT_WEIGHT_FOR_CLASS[shipClass];
}

// =============================================================================
// §4. Capture — system-capture lever defaults (galaxy.md).
// =============================================================================

// Capture mechanic (galaxy.md). The galaxy tick reducer advances
// `Planet.captureProgress.progress` by `captureBaseRate *
// safeSqrt(capturePower)` per tick when one faction is the uncontested
// capturer, where `capturePower` is the sum of `captureWeightFor` over the
// faction's ships present (a frigate contributes 1, a destroyer 12). Power is
// clamped at `capturePowerClamp` before the sqrt; in-flight progress decays
// linearly to 0 over `captureDecayTicks` once the capturer leaves or the
// system goes contested.
//
// Defaults at 30 Hz: claiming a neutral with 1 frigate (power 1) ≈ 30 s; with
// 1 destroyer (power 12) ≈ 9 s; with a maximum stack (power 25) ≈ 6 s; full
// decay back to 0 ≈ 10 s. Slow enough that solo-frigate snipes feel like a
// real commitment.
export const captureBaseRate = 1 / 900;
export const capturePowerClamp = 25;
export const captureDecayTicks = 300;

// Capture attrition. Every `captureAttritionTickInterval` ticks during which
// the capturer is actively accruing progress, one ship in the capturer's force
// at the contested system loses `captureAttritionDamagePerTick` HP —
// round-robin by ship id for determinism. A solo-frigate 30-s claim at 30 Hz
// takes 60 pulses (60 of a frigate's 80 HP; a single scout survives). Stacking
// ships dilutes the cost across the rotation. Re-tune at playtest.
export const captureAttritionDamagePerTick = 1;
export const captureAttritionTickInterval = 15;

// =============================================================================
// §5. Battle defaults — Bounds + Hazards (battle.md).
//
// `Bounds` is a 1000³ cube centered on `(0, 0, 0)`. `Hazards` is the empty list
// in v1 since `Hazard = never`.
// =============================================================================

const BATTLE_BOUNDS_HALF_EXTENT = 500;

export const defaultBattleBounds: Bounds = {
  min: {
    x: -BATTLE_BOUNDS_HALF_EXTENT,
    y: -BATTLE_BOUNDS_HALF_EXTENT,
    z: -BATTLE_BOUNDS_HALF_EXTENT,
  },
  max: {
    x: BATTLE_BOUNDS_HALF_EXTENT,
    y: BATTLE_BOUNDS_HALF_EXTENT,
    z: BATTLE_BOUNDS_HALF_EXTENT,
  },
};

export const defaultBattleHazards: readonly Hazard[] = [];

export const defaultBattleSystemContext: SystemContext = {
  hazards: defaultBattleHazards,
  bounds: defaultBattleBounds,
  systemId: 'demo-system',
};
