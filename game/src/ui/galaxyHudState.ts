// Reactive state seam for the productionized Galaxy HUD.
//
// Companion of `./GalaxyHud.ts`. The host (main.ts) constructs a
// `GalaxyHudState` once at boot and pushes a sampled view of
// `GalaxyState` into it from the render-loop callback every frame.
// The component renders signal accessors only — same fine-grained
// reactivity pattern as `./state.ts` (battle HUD) and
// `./BattlesListPanel.ts`.
//
// Scope: this HUD is the **local player's command center**. Every list
// is filtered to the local faction — your systems, your fleets, your
// garrisons, your build queues. Strategic intel on enemy positions
// belongs on the galaxy map itself, not in the HUD.
//
// Why a separate state module (instead of growing `state.ts`):
//   - `state.ts` is the battle HUD's signal seam: tick / fps / per-
//     faction ship-count + credits. The galaxy HUD adds five lists
//     (systems, fleets, garrisons, build queues) on top of that and
//     grows a "rate of change" derivation for credits. Bundling into
//     the same module would force every battle-HUD test to drag in
//     galaxy types it doesn't need.
//   - The battle HUD's `HudState` shape is referenced in tests that
//     pin row-sort behaviour; keeping it untouched avoids re-anchoring
//     those tests against an unrelated change.
//
// Pure helpers (`computeCreditRate`, `deriveSystemRows`,
// `deriveFleetRows`, `deriveGarrisonRows`, `deriveBuildQueueRows`)
// are exported so unit tests can pin the derivation rules without
// touching the DOM (Solid's `solid-js/web` routes through its server
// build under Vitest's default resolver — see PlanetPanel.ts header
// for the canonical write-up of that constraint).
//
// Determinism: render-side. No wall-clock reads, no Math.random. The
// derivation walks `GalaxyState` collections in id-ascending order so
// HUD row order is stable across reloads of the same scenario.

import { createSignal, type Accessor, type Setter } from 'solid-js';

import { CAPTURE } from '@content/text/galaxy';
import {
  buildSecondsFor,
  defenseFloorFor,
  effectiveIncomeForPlanet,
  garrisonUpkeepPerSecond,
  incomeForPlanet,
  maintenancePerSecondFor,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BuildOrderId,
  FactionId,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  PlanetModifierId,
  ShipClassId,
  Vec2,
} from '@core/types';
import {
  buildCapturePowerBySystem,
  classifyCaptureState,
  type CaptureState,
} from '@galaxy/capture';
import { transitDurationTicks } from '@galaxy/tick';

import { sideText } from './sideText';

// Shared empty presence map for systems with no ships present — avoids
// allocating a throwaway Map per planet in `deriveCaptureRows`.
const EMPTY_PRESENCE: ReadonlyMap<FactionId, number> = new Map();

// -----------------------------------------------------------------------------
// Row shapes — derived from GalaxyState by the helpers below. Every list
// is player-only; the row shape carries no ownerId because there's only
// one possible owner (the local faction). Colour for the dot indicator
// comes from `GalaxyHudState.localFactionColor`.
// -----------------------------------------------------------------------------

export type SystemRow = {
  readonly id: PlanetId;
  // Human-readable system name (e.g. "Perpetua"), from `Planet.name`.
  // Falls back to `id` for any planet the scenario left unnamed so the
  // row never renders blank. The view shows this; `id` is still used for
  // the row's test id and selection.
  readonly name: string;
  // Per-second credit income contribution — the system's authored
  // per-world income (`incomeForPlanet`, balance.ts / content/map),
  // falling back to the flat `incomePerSystemPerSecond` baseline for any
  // planet without an explicit value, then reduced by any occupation-
  // resistance penalty (`effectiveIncomeForPlanet`) so a freshly-captured
  // world shows its real net rate — negative while heavily resisted. Carried
  // per-row so the view shows Perpetua's +24/s distinctly from Comfrey's
  // +4/s. Garrison maintenance is
  // *not* deducted here — garrisons are usually transient (the player
  // deploys them out as fleets), and the Resources header already
  // carries the true net rate.
  readonly incomePerSecond: number;
  // Planetary defense rating (`defenseFloorFor`, balance.ts / content/map).
  // 0 = undefended. Surfaces as a small shield glyph in the systems list
  // so the player can see defended worlds at a glance.
  readonly defenseRating: number;
  // True when `captureProgress.progress > 0` — i.e. someone is taking
  // your system. Surfaces as a "contested" badge in the view.
  readonly contested: boolean;
  // Static lore traits on this system (`Planet.modifiers`). Surface as compact
  // glyph badges in the systems list so the player sees which owned worlds
  // carry which benefits at a glance. Empty for worlds with no traits.
  readonly modifiers: readonly PlanetModifierId[];
};

// One row per in-flight capture the local faction is involved in —
// offensive (our fleets claiming a neutral/enemy world) or defensive (a
// world we own being taken). Drives the left-HUD "Captures" section so
// every capture is visible in parallel, unlike `SystemRow` (owned-only).
// Derived only for planets with `captureProgress.progress > 0` that are
// visible to the local faction (fog-respecting).
export type CaptureRow = {
  readonly planetId: PlanetId;
  // Human-readable system name (`Planet.name`, falling back to id).
  readonly name: string;
  // Resolved display text: "Capturing for <side>", "Driving out <side>",
  // "Under attack" (defensive), "Contested", or "Fleet too small to
  // capture" (offensive below-floor stall). `deriveCaptureRows` resolves
  // it so the view stays a dumb renderer.
  readonly label: string;
  // Capture progress in [0, 1], **quantized to 1% buckets** so the
  // diff-only setter fires at most ~100×/capture instead of every tick
  // (see `deriveCaptureRows` + `captureRowsEqual`). The bar width is
  // rendered from this same value, so pixels and the stored number agree.
  readonly progress: number;
  // Which sim branch this capture is in (mirror of the reducer via
  // `classifyCaptureState`). Drives the bar colour: advancing→the player's
  // side, contested→pale, decaying/below-floor→muted.
  readonly state: CaptureState;
  // True when a world *we own* is being captured (defensive). The view
  // tints these red so "my world is being taken" reads at a glance,
  // overriding the per-state colour.
  readonly defensive: boolean;
};

export type FleetLocationView =
  | { readonly kind: 'docked'; readonly systemId: string }
  | {
      readonly kind: 'transit';
      readonly fromSystemId: string;
      readonly toSystemId: string;
      // Fraction in [0, 1]. Computed from `transitProgress /
      // transitDurationTicks(from, to)`. Infinity / missing endpoints
      // collapse to 0 so the view never displays NaN. The view scales
      // to a percent at render time.
      readonly progressFraction: number;
      // Remaining seconds at 1× speed. `Infinity` → null so the view
      // can render an em-dash for the stuck-fleet case.
      readonly etaSeconds: number | null;
    };

export type FleetRow = {
  readonly id: FleetId;
  // Total ship count across all classes (Σ counts). Kept alongside the
  // breakdown for sort tiebreaks and accessibility — `aria-label`s can
  // reach for a single "N ships" number when a screen reader doesn't
  // want to spell out a per-class breakdown.
  readonly shipCount: number;
  // Per-class breakdown so the row can show "2F · 1C" without
  // re-walking the ship array at render time. Same shape as
  // `GarrisonRow.counts`.
  readonly counts: Readonly<Record<ShipClassId, number>>;
  readonly location: FleetLocationView;
  // True when the fleet is structurally "in the battle" at its
  // system (fleets.md): docked at a system with an active `Encounter`
  // listing the fleet's owner in `participants`. Transit fleets can't
  // be in combat — combat happens at a system, and the tick reducer's
  // encounter-detection only fires on docked participants. The view
  // renders a battle badge when true.
  readonly inCombat: boolean;
};

// One row per player-owned planet with a non-empty garrison. Counts
// are broken down by ship class so a glance at the section tells the
// player "I have 2 frigates parked on Perpetua" without expanding
// the planet panel.
export type GarrisonRow = {
  readonly planetId: PlanetId;
  // Human-readable system name (`Planet.name`, falling back to id).
  readonly name: string;
  // Always non-zero in at least one class — empty garrisons are
  // excluded by `deriveGarrisonRows` so the section reflects "where
  // do I actually have ships parked".
  readonly counts: Readonly<Record<ShipClassId, number>>;
  readonly total: number;
};

export type BuildQueueRow = {
  readonly planetId: PlanetId;
  // Human-readable system name (`Planet.name`, falling back to id).
  readonly name: string;
  readonly orderId: BuildOrderId;
  readonly shipClass: ShipClassId;
  // Seconds until *this* order finishes building — including its own
  // full build duration, not just "time until it starts". See the
  // doc on `deriveBuildQueueRows` for the formula and the
  // deliberate divergence from `PlanetPanel.buildQueueEtaSeconds`.
  readonly etaSeconds: number;
  // True only for the head order on its planet. The view styles the
  // head row as "in progress".
  readonly isHead: boolean;
};

// -----------------------------------------------------------------------------
// Signal seam
// -----------------------------------------------------------------------------

export type GalaxyHudState = {
  // Status strip — mirrors the battle HUD's three signals so the debug
  // readout (tick + sim/render fps) is there on the galaxy view too.
  // Render-side only; not part of the sim.
  readonly tick: Accessor<number>;
  readonly setTick: Setter<number>;
  readonly simFps: Accessor<number>;
  readonly setSimFps: Setter<number>;
  readonly renderFps: Accessor<number>;
  readonly setRenderFps: Setter<number>;

  // Resources — credits + per-second rate of change for the *local*
  // faction only. `creditRate` is computed from `incomePerSystem -
  // Σmaintenance` every frame, so the readout is correct on the 29-
  // of-30 ticks between economy cadence fires (no waiting for the
  // next sample to display +X/s).
  readonly credits: Accessor<number>;
  readonly setCredits: Setter<number>;
  readonly creditRate: Accessor<number>;
  readonly setCreditRate: Setter<number>;
  // Itemized income/upkeep ledger behind the rate — drives the expandable
  // economy breakdown under the Resources block ("why is my net negative").
  readonly economy: Accessor<EconomyBreakdown>;
  readonly setEconomy: Setter<EconomyBreakdown>;
  readonly bankruptcy: Accessor<'solvent' | 'bankrupt'>;
  readonly setBankruptcy: Setter<'solvent' | 'bankrupt'>;

  // Lists — derived per frame; setter is reference-checked by Solid
  // so the `apply...` helpers below diff structurally and skip the
  // write when nothing changed (mirrors BattlesListPanel pattern so
  // the HUD doesn't re-render its body 60×/sec on idle ticks).
  readonly systems: Accessor<readonly SystemRow[]>;
  readonly setSystems: Setter<readonly SystemRow[]>;
  readonly captures: Accessor<readonly CaptureRow[]>;
  readonly setCaptures: Setter<readonly CaptureRow[]>;
  readonly fleets: Accessor<readonly FleetRow[]>;
  readonly setFleets: Setter<readonly FleetRow[]>;
  readonly garrisons: Accessor<readonly GarrisonRow[]>;
  readonly setGarrisons: Setter<readonly GarrisonRow[]>;
  readonly buildQueues: Accessor<readonly BuildQueueRow[]>;
  readonly setBuildQueues: Setter<readonly BuildQueueRow[]>;

  // The local-player's faction id and display name + colour, pinned at
  // mount. It comes from the choice in the lobby.
  readonly localFactionId: FactionId;
  readonly localFactionColor: string;
  readonly localFactionName: string;
};

export type CreateGalaxyHudStateOptions = {
  readonly localFactionId: FactionId;
  readonly localFactionColor: string;
  readonly localFactionName: string;
};

export function createGalaxyHudState(opts: CreateGalaxyHudStateOptions): GalaxyHudState {
  const [tick, setTick] = createSignal(0);
  const [simFps, setSimFps] = createSignal(0);
  const [renderFps, setRenderFps] = createSignal(0);
  const [credits, setCredits] = createSignal(0);
  const [creditRate, setCreditRate] = createSignal(0);
  const [economy, setEconomy] = createSignal<EconomyBreakdown>(EMPTY_ECONOMY_BREAKDOWN);
  const [bankruptcy, setBankruptcy] = createSignal<'solvent' | 'bankrupt'>('solvent');
  const [systems, setSystems] = createSignal<readonly SystemRow[]>([]);
  const [captures, setCaptures] = createSignal<readonly CaptureRow[]>([]);
  const [fleets, setFleets] = createSignal<readonly FleetRow[]>([]);
  const [garrisons, setGarrisons] = createSignal<readonly GarrisonRow[]>([]);
  const [buildQueues, setBuildQueues] = createSignal<readonly BuildQueueRow[]>([]);
  return {
    tick,
    setTick,
    simFps,
    setSimFps,
    renderFps,
    setRenderFps,
    credits,
    setCredits,
    creditRate,
    setCreditRate,
    economy,
    setEconomy,
    bankruptcy,
    setBankruptcy,
    systems,
    setSystems,
    captures,
    setCaptures,
    fleets,
    setFleets,
    garrisons,
    setGarrisons,
    buildQueues,
    setBuildQueues,
    localFactionId: opts.localFactionId,
    localFactionColor: opts.localFactionColor,
    localFactionName: opts.localFactionName,
  };
}

// -----------------------------------------------------------------------------
// Pure derivers — exported for tests.
// -----------------------------------------------------------------------------

/**
 * Compute the *current* per-second credit delta for `factionId` from the
 * present GalaxyState, mirroring the rules in `galaxy/economy.ts`:
 *
 *   income      = Σ effectiveIncomeForPlanet(p) over planets owned by faction
 *                 (authored income minus the occupation-resistance penalty)
 *   maintenance = Σ ship.maintenance over fleets owned by faction
 *               + Σ ship.maintenance over garrisons on planets owned by
 *                 faction
 *   rate        = income - maintenance
 *
 * The economy reducer applies this delta at 1 Hz cadence (every 30
 * ticks), but the HUD reads the *current* state every render frame so
 * the displayed rate is the rate the *next* cadence fire will apply
 * given right-now ownership. No drift; no waiting for the sample.
 */
export function computeCreditRate(galaxy: GalaxyState, factionId: FactionId): number {
  return computeEconomyBreakdown(galaxy, factionId).net;
}

/**
 * Itemized ledger behind `computeCreditRate` — the "why is my net negative"
 * answer. Same walk, same rules as the economy reducer, split into the four
 * player-meaningful components plus the counts that make each line
 * actionable ("Fleet upkeep −18/s across 12 ships" tells you what to scuttle).
 *
 * Invariant (tested): `planetIncome - occupationPenalty - fleetUpkeep -
 * garrisonUpkeep === net === computeCreditRate`.
 */
export type EconomyBreakdown = {
  // Σ incomeForPlanet over owned worlds — the PRE-occupation base, so the
  // occupation drag is visible as its own line instead of silently shrinking
  // the income line.
  readonly planetIncome: number;
  readonly planetCount: number;
  // Σ (incomeForPlanet - effectiveIncomeForPlanet) over owned worlds; ≥ 0.
  readonly occupationPenalty: number;
  // Ship maintenance, split by where the ship lives — the distinction the
  // player reasons about ("are my fleets or my garrisons eating the budget?").
  readonly fleetUpkeep: number;
  readonly fleetShipCount: number;
  readonly garrisonUpkeep: number;
  readonly garrisonShipCount: number;
  readonly net: number;
};

export function computeEconomyBreakdown(
  galaxy: GalaxyState,
  factionId: FactionId,
): EconomyBreakdown {
  let planetIncome = 0;
  let planetCount = 0;
  let occupationPenalty = 0;
  for (const p of galaxy.planets) {
    if (p.ownerId !== factionId) continue;
    planetCount += 1;
    const base = incomeForPlanet(p);
    planetIncome += base;
    occupationPenalty += base - effectiveIncomeForPlanet(p);
  }
  let fleetUpkeep = 0;
  let fleetShipCount = 0;
  for (const f of galaxy.fleets) {
    if (f.ownerFactionId !== factionId) continue;
    for (const s of f.ships) {
      fleetUpkeep += maintenancePerSecondFor(s.shipClass);
      fleetShipCount += 1;
    }
  }
  // Garrisons pay the fractional mothballed-reserve rate, floored per
  // planet — `garrisonUpkeepPerSecond` is the same helper the economy
  // reducer charges through, so the ledger line matches the sim exactly.
  let garrisonUpkeep = 0;
  let garrisonShipCount = 0;
  for (const p of galaxy.planets) {
    if (p.ownerId !== factionId) continue;
    garrisonUpkeep += garrisonUpkeepPerSecond(p.garrison);
    garrisonShipCount += p.garrison.length;
  }
  return {
    planetIncome,
    planetCount,
    occupationPenalty,
    fleetUpkeep,
    fleetShipCount,
    garrisonUpkeep,
    garrisonShipCount,
    net: planetIncome - occupationPenalty - fleetUpkeep - garrisonUpkeep,
  };
}

// Structural equality for the diff-only apply in main.ts (the BattlesList
// pattern — skip the signal write when nothing changed so idle ticks don't
// churn Solid effects).
export function sameEconomyBreakdown(a: EconomyBreakdown, b: EconomyBreakdown): boolean {
  return (
    a.planetIncome === b.planetIncome &&
    a.planetCount === b.planetCount &&
    a.occupationPenalty === b.occupationPenalty &&
    a.fleetUpkeep === b.fleetUpkeep &&
    a.fleetShipCount === b.fleetShipCount &&
    a.garrisonUpkeep === b.garrisonUpkeep &&
    a.garrisonShipCount === b.garrisonShipCount &&
    a.net === b.net
  );
}

export const EMPTY_ECONOMY_BREAKDOWN: EconomyBreakdown = {
  planetIncome: 0,
  planetCount: 0,
  occupationPenalty: 0,
  fleetUpkeep: 0,
  fleetShipCount: 0,
  garrisonUpkeep: 0,
  garrisonShipCount: 0,
  net: 0,
};

/**
 * Walk `galaxy.planets` id-ascending and emit one `SystemRow` per
 * planet owned by `factionId`. Enemy / unowned systems are not in
 * scope for the HUD — strategic intel on those belongs on the galaxy
 * map.
 */
export function deriveSystemRows(galaxy: GalaxyState, factionId: FactionId): readonly SystemRow[] {
  const sorted = [...galaxy.planets].sort(compareById);
  const rows: SystemRow[] = [];
  for (const p of sorted) {
    if (p.ownerId !== factionId) continue;
    rows.push({
      id: p.id,
      name: p.name ?? p.id,
      incomePerSecond: effectiveIncomeForPlanet(p),
      defenseRating: defenseFloorFor(p),
      contested: p.captureProgress.progress > 0,
      modifiers: p.modifiers ?? [],
    });
  }
  return rows;
}

/**
 * Emit one `CaptureRow` per in-flight capture the local faction is
 * involved in, for the left-HUD "Captures" section. Unlike
 * `deriveSystemRows` (owned-only), this surfaces **offensive** captures
 * (our fleets claiming a neutral/enemy world) alongside **defensive**
 * ones (a world we own being taken), so all captures are visible at once.
 *
 * A planet qualifies iff the system is visible to the local faction
 * (`visibleSystems`, fog-of-war — you only see captures you have sensor
 * coverage on) AND one of:
 *   - `captureProgress.progress > 0` and the local faction is involved —
 *     it is the tracked capturer (offensive) OR owns the world being
 *     taken (defensive); or
 *   - the local faction is the lone attacker **stalled below the defense
 *     floor** (a `below-floor` state with progress pinned at 0). This is
 *     the "I parked one frigate over a defense-3 world and nothing
 *     happens" case — surfacing it here tells the player their fleet is
 *     too small rather than showing an empty list.
 *
 * `state` comes from `classifyCaptureState` (a read-only mirror of the
 * capture reducer's branch table) so the colour/label never drift from
 * sim behaviour. `progress` is quantized to 1% buckets — `captureBaseRate`
 * advances progress every tick (~30 Hz), so an un-quantized value would
 * dirty the diff-only setter 30×/s; 1% buckets give ~100 updates over a
 * full ~30 s capture (smooth to the eye, ~100× cheaper). Same diff-only
 * rationale as the `apply…` helpers below / BattlesListPanel.
 *
 * Sorted progress-descending (the capture nearest completion is the most
 * actionable), with a planetId-ascending tiebreak for determinism.
 */
export function deriveCaptureRows(
  galaxy: GalaxyState,
  factionId: FactionId,
  visibleSystems: ReadonlySet<string>,
): readonly CaptureRow[] {
  const presence = buildCapturePowerBySystem(galaxy.planets, galaxy.fleets);
  const rows: CaptureRow[] = [];
  for (const p of galaxy.planets) {
    if (!visibleSystems.has(p.systemId)) continue;
    const cp = p.captureProgress;
    const shipsHere = presence.get(p.systemId) ?? EMPTY_PRESENCE;
    const state = classifyCaptureState(p, shipsHere);

    const defensive = p.ownerId === factionId;
    const offensive = cp.factionId === factionId;
    // A below-floor stall never accrues progress (it stays at 0) and has no
    // tracked capturer (`cp.factionId` is null), so it would otherwise be
    // invisible here — exactly the "I parked a frigate but nothing happens"
    // case. Surface it when *we* are the lone attacker stalled below the
    // defense floor, so the player learns their fleet is too small instead
    // of seeing an empty list.
    const stalledSquat =
      state === 'below-floor' &&
      !defensive &&
      shipsHere.size === 1 &&
      (shipsHere.get(factionId) ?? 0) > 0;

    // Show a row when there is progress in flight, or we're the lone
    // attacker stalled below the floor (progress pinned at 0).
    if (cp.progress <= 0 && !stalledSquat) continue;
    if (!defensive && !offensive && !stalledSquat) continue;

    rows.push({
      planetId: p.id,
      name: p.name ?? p.id,
      label: captureRowLabel(p, factionId, state, defensive),
      progress: Math.round(clamp01(cp.progress) * 100) / 100,
      state,
      defensive,
    });
  }
  // Most-progressed first; planetId-asc tiebreak keeps order deterministic
  // when two captures share the same quantized progress.
  rows.sort((a, b) => {
    if (a.progress !== b.progress) return b.progress - a.progress;
    return a.planetId < b.planetId ? -1 : a.planetId > b.planetId ? 1 : 0;
  });
  return rows;
}

/**
 * Resolve a `CaptureRow.label`. Contested takes precedence (no progress is
 * being made either way). An offensive capture stalled below the planet's
 * defense floor reads "Fleet too small to capture" (no progress will ever
 * come until ships are added). A world we own reads "Under attack". An
 * offensive capture reads "Capturing for <us>" (claiming a neutral) or
 * "Driving out <them>" (flipping an enemy world toward neutral). A "decaying"
 * non-contested capture is suffixed so the player sees progress bleeding
 * away rather than mistaking a stale bar for a stalled-but-held one.
 */
function captureRowLabel(
  planet: Planet,
  localFactionId: FactionId,
  state: CaptureState,
  defensive: boolean,
): string {
  if (state === 'contested') return CAPTURE.contested;
  // Offensive stall: our fleet is below the planet's defense floor, so no
  // progress can accrue. Say so plainly rather than "Capturing…" (which
  // would imply progress that will never come).
  if (state === 'below-floor' && !defensive) return CAPTURE.fleetTooSmall;
  let base: string;
  if (defensive) {
    base = CAPTURE.underAttack;
  } else if (planet.ownerId === null) {
    base = CAPTURE.capturing({ side: sideText(localFactionId).inText });
  } else {
    base = CAPTURE.decapturing({ owner: sideText(planet.ownerId).inText });
  }
  return state === 'decaying' ? CAPTURE.decaying({ label: base }) : base;
}

/**
 * Walk `galaxy.fleets` and emit one `FleetRow` per fleet owned by
 * `factionId`, sorted by combat weight:
 *
 *   destroyers desc → cruisers desc → frigates desc → fleet id asc
 *
 * (Heaviest-first reads as "show me my big-stick fleets at the top of
 * the list". The id-asc tiebreak keeps the order deterministic when
 * two fleets share the exact same class breakdown.)
 *
 * `inCombat` is computed by joining the fleet's docked system against
 * `galaxy.encounters` — same source-of-truth `route.ts` uses for its
 * "battle-in-progress" guard (fleets.md). Transit fleets always read
 * `inCombat: false`; combat only happens at a system.
 *
 * Transit ETAs collapse to `null` when endpoint positions are missing
 * so the view never shows NaN.
 */
export function deriveFleetRows(galaxy: GalaxyState, factionId: FactionId): readonly FleetRow[] {
  const systemPositions = systemPositionIndex(galaxy.planets);
  const engagedAt = buildEngagedFactionsBySystem(galaxy.encounters);
  const rows: FleetRow[] = [];
  for (const f of galaxy.fleets) {
    if (f.ownerFactionId !== factionId) continue;
    const counts: Record<ShipClassId, number> = {
      frigate: 0,
      cruiser: 0,
      destroyer: 0,
    };
    for (const s of f.ships) counts[s.shipClass]++;
    let location: FleetLocationView;
    let inCombat = false;
    if (f.location.kind === 'docked') {
      location = { kind: 'docked', systemId: f.location.systemId };
      inCombat = engagedAt.get(f.location.systemId)?.has(f.ownerFactionId) === true;
    } else {
      const duration = transitDurationTicks(
        systemPositions.get(f.location.fromSystemId),
        systemPositions.get(f.location.toSystemId),
      );
      const progressFraction = Number.isFinite(duration)
        ? clamp01(f.location.transitProgress / duration)
        : 0;
      const remaining = Number.isFinite(duration)
        ? Math.max(0, duration - f.location.transitProgress) / SIM_TICK_HZ
        : null;
      location = {
        kind: 'transit',
        fromSystemId: f.location.fromSystemId,
        toSystemId: f.location.toSystemId,
        progressFraction,
        etaSeconds: remaining,
      };
    }
    rows.push({
      id: f.id,
      shipCount: f.ships.length,
      counts,
      location,
      inCombat,
    });
  }
  rows.sort(compareFleetByCombatWeight);
  return rows;
}

function compareFleetByCombatWeight(a: FleetRow, b: FleetRow): number {
  if (a.counts.destroyer !== b.counts.destroyer) {
    return b.counts.destroyer - a.counts.destroyer;
  }
  if (a.counts.cruiser !== b.counts.cruiser) {
    return b.counts.cruiser - a.counts.cruiser;
  }
  if (a.counts.frigate !== b.counts.frigate) {
    return b.counts.frigate - a.counts.frigate;
  }
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function buildEngagedFactionsBySystem(
  encounters: readonly { readonly systemId: string; readonly participants: readonly FactionId[] }[],
): ReadonlyMap<string, ReadonlySet<FactionId>> {
  const m = new Map<string, Set<FactionId>>();
  for (const enc of encounters) {
    let bucket = m.get(enc.systemId);
    if (bucket === undefined) {
      bucket = new Set<FactionId>();
      m.set(enc.systemId, bucket);
    }
    for (const p of enc.participants) bucket.add(p);
  }
  return m;
}

/**
 * Walk `galaxy.planets` id-ascending and emit one `GarrisonRow` for
 * every planet owned by `factionId` whose garrison is non-empty.
 * Counts are bucketed by ship class so the view can render `2F · 1C`
 * style breakdowns without re-iterating the ship array per row.
 *
 * Empty garrisons are excluded — the section shows "where do I have
 * ships parked", and a row that says "0 ships" is just noise.
 */
export function deriveGarrisonRows(
  galaxy: GalaxyState,
  factionId: FactionId,
): readonly GarrisonRow[] {
  const sorted = [...galaxy.planets].sort(compareById);
  const rows: GarrisonRow[] = [];
  for (const p of sorted) {
    if (p.ownerId !== factionId) continue;
    if (p.garrison.length === 0) continue;
    const counts: Record<ShipClassId, number> = {
      frigate: 0,
      cruiser: 0,
      destroyer: 0,
    };
    for (const s of p.garrison) counts[s.shipClass]++;
    rows.push({
      planetId: p.id,
      name: p.name ?? p.id,
      counts,
      total: p.garrison.length,
    });
  }
  return rows;
}

/**
 * Flatten every build queue across planets owned by `factionId` into a
 * single list of rows, sorted by ascending ETA — i.e. "what finishes
 * next" reads top-to-bottom. Enemy queues are not visible in v1.
 *
 * **`etaSeconds` is time-to-completion** — every row includes its own
 * full build duration. For a row at index i in its planet's queue:
 *
 *   etaSeconds = (queue[0].ticksRemaining
 *                 + Σ ticksFor(queue[j].shipClass) for 1 ≤ j ≤ i)
 *              / SIM_TICK_HZ
 *
 * Same formula PlanetPanel's `buildQueueEtaSeconds` uses, so the HUD
 * and the per-planet build-queue widget show the same number for the
 * same order.
 *
 * Tie-break order on identical ETAs is `planetId` ascending then
 * `orderId` ascending so the list remains deterministic frame-to-frame
 * (relevant when two orders happen to share a completion time —
 * without the tiebreak, `Array.prototype.sort` is unstable on older
 * engines and could flicker the row order).
 */
export function deriveBuildQueueRows(
  galaxy: GalaxyState,
  factionId: FactionId,
): readonly BuildQueueRow[] {
  const sortedPlanets = [...galaxy.planets].sort(compareById);
  const rows: BuildQueueRow[] = [];
  for (const p of sortedPlanets) {
    if (p.ownerId !== factionId) continue;
    const queue = p.production.queue;
    for (let i = 0; i < queue.length; i++) {
      const order = queue[i]!;
      // Head contributes its live `ticksRemaining` (its true time to
      // completion). Every queued order j in (0, i] contributes its
      // *full* `ticksFor(shipClass)` — they all have to build front-
      // to-back, and order i is no exception. The upper bound `j <= i`
      // is what makes this time-to-completion vs. PlanetPanel's
      // time-to-start (which excludes i from the sum).
      let ticks = queue[0]!.ticksRemaining;
      for (let j = 1; j <= i; j++) {
        ticks += buildSecondsFor(queue[j]!.shipClass) * SIM_TICK_HZ;
      }
      rows.push({
        planetId: p.id,
        name: p.name ?? p.id,
        orderId: order.id,
        shipClass: order.shipClass,
        etaSeconds: ticks / SIM_TICK_HZ,
        isHead: i === 0,
      });
    }
  }
  rows.sort(compareBuildQueueByEta);
  return rows;
}

function compareBuildQueueByEta(a: BuildQueueRow, b: BuildQueueRow): number {
  if (a.etaSeconds !== b.etaSeconds) return a.etaSeconds - b.etaSeconds;
  if (a.planetId !== b.planetId) return a.planetId < b.planetId ? -1 : 1;
  if (a.orderId !== b.orderId) return a.orderId < b.orderId ? -1 : 1;
  return 0;
}

// -----------------------------------------------------------------------------
// Diff-only apply helpers. Same pattern as `BattlesListPanel.
// applyBattlesListEntries`: walk the row pair-wise, skip the
// `setSignal` call when nothing changed. Solid's signal equality is
// reference-only, so a fresh array each frame would dirty the whole
// list even when the underlying rows are identical.
// -----------------------------------------------------------------------------

export function applySystemRows(state: GalaxyHudState, next: readonly SystemRow[]): void {
  if (systemRowsEqual(state.systems(), next)) return;
  state.setSystems(next.slice());
}

export function applyCaptureRows(state: GalaxyHudState, next: readonly CaptureRow[]): void {
  if (captureRowsEqual(state.captures(), next)) return;
  state.setCaptures(next.slice());
}

export function applyFleetRows(state: GalaxyHudState, next: readonly FleetRow[]): void {
  if (fleetRowsEqual(state.fleets(), next)) return;
  state.setFleets(next.slice());
}

export function applyGarrisonRows(state: GalaxyHudState, next: readonly GarrisonRow[]): void {
  if (garrisonRowsEqual(state.garrisons(), next)) return;
  state.setGarrisons(next.slice());
}

export function applyBuildQueueRows(state: GalaxyHudState, next: readonly BuildQueueRow[]): void {
  if (buildQueueRowsEqual(state.buildQueues(), next)) return;
  state.setBuildQueues(next.slice());
}

// -----------------------------------------------------------------------------
// Internals
// -----------------------------------------------------------------------------

function clamp01(v: number): number {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function systemPositionIndex(planets: readonly Planet[]): ReadonlyMap<string, Vec2> {
  const m = new Map<string, Vec2>();
  for (const p of planets) m.set(p.systemId, p.position);
  return m;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function systemRowsEqual(prev: readonly SystemRow[], next: readonly SystemRow[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.incomePerSecond !== b.incomePerSecond ||
      a.defenseRating !== b.defenseRating ||
      a.contested !== b.contested
      // `modifiers` is intentionally omitted: it is static authored data that
      // never changes for a given planet over a session, so two rows with the
      // same `id` always carry identical modifiers — comparing them (by value)
      // would only add cost without ever catching a real diff.
    ) {
      return false;
    }
  }
  return true;
}

function captureRowsEqual(prev: readonly CaptureRow[], next: readonly CaptureRow[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.planetId !== b.planetId ||
      a.name !== b.name ||
      a.label !== b.label ||
      // progress is quantized in `deriveCaptureRows`, so this exact
      // compare only trips ~once per 1% of progress, not every tick.
      a.progress !== b.progress ||
      a.state !== b.state ||
      a.defensive !== b.defensive
    ) {
      return false;
    }
  }
  return true;
}

function fleetRowsEqual(prev: readonly FleetRow[], next: readonly FleetRow[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.shipCount !== b.shipCount ||
      a.inCombat !== b.inCombat ||
      a.counts.frigate !== b.counts.frigate ||
      a.counts.cruiser !== b.counts.cruiser ||
      a.counts.destroyer !== b.counts.destroyer
    ) {
      return false;
    }
    if (!fleetLocationViewEqual(a.location, b.location)) return false;
  }
  return true;
}

function fleetLocationViewEqual(a: FleetLocationView, b: FleetLocationView): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'docked' && b.kind === 'docked') {
    return a.systemId === b.systemId;
  }
  if (a.kind === 'transit' && b.kind === 'transit') {
    // Compare at the displayed granularity (integer percent + whole-second ETA),
    // NOT the raw floats. transitProgress advances every sim tick, so the raw
    // progress/eta values drift on every frame; comparing them would hand the
    // fleet list a fresh array reference each tick, and the unkeyed `.map()` in
    // GalaxyHud rebuilds every row's DOM — tearing the <button> out from under a
    // mousedown→mouseup and making in-transit fleets unselectable. Quantizing to
    // what the HUD actually renders keeps the rows stable between visible changes.
    // Mirrors the capture-row bucket comparison in captureRowsEqual.
    return (
      a.fromSystemId === b.fromSystemId &&
      a.toSystemId === b.toSystemId &&
      Math.round(a.progressFraction * 100) === Math.round(b.progressFraction * 100) &&
      etaDisplayBucket(a.etaSeconds) === etaDisplayBucket(b.etaSeconds)
    );
  }
  return false;
}

// Quantize an ETA (seconds) to whole seconds so sub-second drift does not thrash
// fleet-row identity. `fmtSeconds` (GalaxyHud) renders the ETA, and because the
// row is only re-applied when this bucket crosses an integer, the value captured
// at each re-application lands on ~a whole second — so the HUD reads as a clean
// once-per-second countdown rather than jittering tenths every tick. Preserves
// null and ±Infinity as distinct buckets.
function etaDisplayBucket(eta: number | null): number | null {
  if (eta == null) return null;
  if (!Number.isFinite(eta)) return eta;
  return Math.ceil(eta);
}

function garrisonRowsEqual(prev: readonly GarrisonRow[], next: readonly GarrisonRow[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.planetId !== b.planetId || a.name !== b.name || a.total !== b.total) return false;
    if (
      a.counts.frigate !== b.counts.frigate ||
      a.counts.cruiser !== b.counts.cruiser ||
      a.counts.destroyer !== b.counts.destroyer
    ) {
      return false;
    }
  }
  return true;
}

function buildQueueRowsEqual(
  prev: readonly BuildQueueRow[],
  next: readonly BuildQueueRow[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.planetId !== b.planetId ||
      a.name !== b.name ||
      a.orderId !== b.orderId ||
      a.shipClass !== b.shipClass ||
      a.etaSeconds !== b.etaSeconds ||
      a.isHead !== b.isHead
    ) {
      return false;
    }
  }
  return true;
}
