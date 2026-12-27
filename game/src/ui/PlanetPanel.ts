// Player-facing planet panel (docs/galaxy-commands.md, Panels).
//
// Right-side overlay that mirrors `GalaxyState` for the currently selected
// planet (UI-local selection store, see `@galaxy/selectionStore`). Every
// action button calls `Session.submit` via the `submit` prop — the panel
// never mutates `GalaxyState` locally.
//
// Why `.ts` (not `.tsx`):
//   Codebase convention — vite-plugin-solid is not installed and tsconfig
//   has no `jsx` setting. HUD.ts and timeControlBar.ts both render Solid
//   components via `solid-js/html` for the same reason ("adding a JSX
//   pipeline costs a Vite plugin + a tsconfig `jsx` flag for one HUD",
//   HUD.ts header). The reactive primitives are identical.
//
// Sections:
//   1. Header — planet name + owner faction badge + ownership state.
//   2. Capture progress bar — shown when `captureProgress.progress > 0`.
//      Label: "Capturing for <faction>" or "Decapturing".
//   3. Garrison list — one row per ship in `Planet.garrison` sorted by
//      `id`. Class icon + hp bar + xp value. Header shows ship count.
//      Read-only rows; per-ship actions are reached by deploying first.
//   4. Garrison actions — Deploy + Scuttle garrison buttons.
//      Deploy promotes the whole garrison to a docked fleet at the
//      planet's system; the new fleet routes via standard RMB-on-planet.
//      Scuttle deletes the whole garrison (bankruptcy-recovery path).
//      Both hidden if not owner; both disabled if garrison empty.
//   5. Build queue widget — one row per `BuildOrder`. Head row visually
//      "in progress"; cancel disabled on head per economy.md. ETA is
//      time-to-completion (each row includes its own build duration):
//      `(queue[0].ticksRemaining + Σ ticksFor(queue[j].shipClass) for 1 ≤
//      j ≤ i) / 30` seconds.
//   6. Build-new control — one button per ship class (frigate / cruiser /
//      destroyer, faction-flavored). Each click enqueues one ship;
//      spam-click to queue many. Rendered ABOVE the build queue (so a
//      growing queue never shifts the buttons) with the garrison list
//      BELOW it (so a growing garrison never shifts them either). Disabled
//      when not owner. So the order on the screen is build-new, queue,
//      garrison, and not the order of this list.
//
// Spectator mode (enemy-owned / Unowned planet): build-new + garrison
// actions hidden; header + capture bar + garrison list visible.
//
// **Optimistic rejection**: every button that would no-op at the reducer
// is disabled with a tooltip. A 150 ms red flash on an
// enabled-but-rejected click fires from the panel's local pre-submit check
// (which mirrors the reducer preconditions). Toast notifications are
// explicitly out of scope.
//
// Determinism: this module is render-side. It reads no wall-clock for any
// sim-affecting decision. The only timer is the rejection flash, which is
// a UI animation and does not feed `Session.submit`.

import type { Accessor, JSX, Setter } from 'solid-js';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { ACCENT, FONT_DISPLAY, headerChrome, HEADER_GLOW, panelChrome } from './theme';
import { shipClassName, shipClassShortName } from './shipNaming';
import { PlanetUpgrades } from './PlanetUpgrades';
import { shipSilhouette } from './shipSilhouette';
import { sideText } from './sideText';
import { audioBus } from '@audio/bus';
import { CAPTURE, OCCUPATION, PANEL } from '@content/text/galaxy';
import {
  buildCostForPlanet,
  buildTicksForPlanet,
  capturePowerClamp,
  captureWeightFor,
  defenseFloorFor,
  effectiveIncomeForPlanet,
  garrisonMaintenanceDivisor,
  garrisonUpkeepPerSecond,
  hpForClass,
  incomeForPlanet,
  incomeTierLabel,
  maintenancePerSecondFor,
  modifierEffect,
  occupationDecayPerSecond,
  occupationResistanceFor,
  occupationResistanceMax,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BuildOrder,
  BuildOrderId,
  Faction,
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  PlanetModifierId,
  ShipClassId,
  ShipInstance,
} from '@core/types';
import {
  isCancelBuildButtonDisabled,
  isGarrisonActionDisabled,
  isQueueBuildButtonDisabled,
  submitCancelBuild,
  submitDeployGarrison,
  submitQueueBuild,
  submitScuttleGarrison,
  type GalaxyLocalCommand,
} from '@input/galaxyHandlers';
import type { Selection } from '@galaxy/selectionStore';
import { buildSystemAdjacency } from '@galaxy/adjacency';
import { computeVisibleSystems } from '@galaxy/visibility';

// galaxy-commands.md build-new control: ship class picker is the three
// v1 classes from economy.md in display order (cheapest first matches
// the build cost ladder in the doc).
export const BUILD_SHIP_CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];

// galaxy-commands.md build-new control: quantity selector values.
export const BUILD_QUANTITIES: readonly number[] = [1, 5, 10];

// galaxy-commands.md — visual cue duration for an enabled-but-rejected
// click. Pinned as a constant so the test harness can pin against the
// same number the panel uses.
export const REJECTION_FLASH_MS = 150;

// Prefix every test-id under this panel for jsdom queries. Matches the
// `data-testid="time-control-bar"` shape from timeControlBar.ts.
export const PLANET_PANEL_TESTID = 'planet-panel';

// -----------------------------------------------------------------------------
// Pure helpers — exported for unit tests.
//
// `src/ui/**` is coverage-exempt (docs/deployment.md), and
// Solid's `solid-js/web` package routes through its server build under
// Vitest's default resolver — so render-side tests fail with
// "Client-only API called on the server side" the same way
// `timeControlBar.test.ts` documents. Following that suite's pattern, the
// panel keeps render-coupled behaviour in the Solid tree and exports the
// pure shape-of-the-world helpers (ETA derivation, label selection,
// disable-reason text) so a Node-mode test can pin the determinism-
// relevant pieces without touching the DOM.
// -----------------------------------------------------------------------------

/** Time-to-completion using durations committed at enqueue. Waiting orders
 * retain their original build time even if a shipyard is purchased later. */
export function buildQueueEtaSeconds(queue: readonly BuildOrder[], index: number): number {
  if (queue.length === 0 || index < 0 || index >= queue.length) return 0;
  let ticks = queue[0]!.ticksRemaining;
  for (let j = 1; j <= index; j++) {
    ticks += queue[j]!.ticksRemaining;
  }
  return ticks / SIM_TICK_HZ;
}

/**
 * Capture-bar label per galaxy-commands.md + types.ts comment on
 * `CaptureProgress`:
 *   - ownerId !== null + factionId !== null → "Driving out <owner>" (toward
 *     Unowned).
 *   - ownerId === null + factionId !== null → "Capturing for <side>"
 *     (claim toward ownership).
 *   - factionId === null → empty (caller hides the bar at progress 0).
 */
export function captureLabelFor(planet: Planet): string {
  const cp = planet.captureProgress;
  if (cp.factionId === null) return '';
  return planet.ownerId === null
    ? CAPTURE.capturing({ side: sideText(cp.factionId).inText })
    : CAPTURE.decapturing({ owner: sideText(planet.ownerId).inText });
}

/**
 * Tooltip / disabled-reason text for the Build button in the build-new
 * control. Returns an empty string when the button would be enabled.
 */
export function buildButtonReasonFor(args: {
  readonly planet: Planet | null;
  readonly localFaction: Faction | null;
  readonly localFactionId: FactionId;
  readonly shipClass: ShipClassId;
  readonly quantity: number;
}): string {
  const { planet, localFaction, localFactionId, shipClass, quantity } = args;
  if (planet === null) return 'No world selected';
  if (planet.ownerId !== localFactionId) return 'You don’t hold this world';
  if (localFaction === null) return 'Unknown faction';
  const cost = buildCostForPlanet(planet, shipClass) * quantity;
  if (localFaction.credits < cost) {
    return `Insufficient credits (${localFaction.credits}/${cost})`;
  }
  return '';
}

/**
 * Reason tooltip for the Deploy / Scuttle garrison buttons.
 * Distinguishes "no world" / "not your world" / "empty garrison" so a
 * user clicking a disabled button sees the specific cause. Both verbs
 * share preconditions (owner + non-empty garrison) so one helper covers
 * both buttons.
 */
export function garrisonActionReasonFor(planet: Planet | null, localFactionId: FactionId): string {
  if (planet === null) return '';
  if (planet.ownerId !== localFactionId) return 'You don’t hold this world';
  if (planet.garrison.length === 0) return 'Garrison is empty';
  return '';
}

/**
 * The smallest *capture power* whose `safeSqrt` clears a given defense rating.
 * defenseRating=N needs sqrt(power) > N, i.e. power > N². ceil(N² + 1) is the
 * smallest such integer, capped at `capturePowerClamp` since safeSqrt clamps
 * above that. (Capture power is the summed per-class capture weight of the
 * attacking force — `captureWeightFor`, balance.ts §4 — not a hull count.)
 */
export function capturePowerNeededAgainst(rating: number): number {
  if (rating <= 0) return 0;
  return Math.min(capturePowerClamp, Math.ceil(rating * rating + 1));
}

/**
 * "Needs N capture power. You have M." advisory string, or null
 * when it doesn't apply. Surfaces the case where the local faction has a force
 * at a capturable world but its *capture power* is below the defense floor, so
 * capture progress cannot accrue — without this the player sees a parked fleet
 * and a 0% bar (or no bar at all) with no explanation. Returned independently
 * of `captureProgress.progress` precisely so it shows at 0%, where a
 * below-floor squat sits forever. Because power is class-weighted, the label
 * nudges the player toward heavier hulls (a destroyer is worth 12), not just
 * more of them.
 *
 * Non-null only when ALL hold:
 *   - a planet is selected and it is not fogged (you can see the world);
 *   - it is not the local faction's own world (you can't "capture" it);
 *   - it has a defense floor (rating > 0);
 *   - the local faction actually has a force here (`localPower > 0`);
 *   - that force is below the floor (`localPower < capturePowerNeededAgainst`).
 */
export function defendedAdvisoryFor(args: {
  readonly planet: Planet | null;
  readonly localFactionId: FactionId;
  readonly localPower: number;
  readonly fogged: boolean;
}): string | null {
  const { planet, localFactionId, localPower, fogged } = args;
  if (planet === null || fogged) return null;
  if (planet.ownerId === localFactionId) return null;
  const rating = defenseFloorFor(planet);
  if (rating <= 0) return null;
  if (localPower <= 0) return null;
  const needed = capturePowerNeededAgainst(rating);
  if (localPower >= needed) return null;
  return CAPTURE.defended({ needed, have: localPower });
}

/**
 * Occupation-resistance panel read for a planet, or null when the world has no
 * resistance (nothing to show). Pure mirror of the sim's occupation model
 * (`galaxy/occupation.ts` + the `core/balance` formulas) so the panel reports the
 * exact effective income and pacification rate the next economy cadence applies —
 * no drift. Computes the owner's on-site capture power the same way the reducer
 * does: garrison at full weight, owner fleets docked here at quarter weight, and
 * the owner's currently-occupied world count (for the rapid-expansion divisor) via
 * `occupationDecayPerSecond`. `resistancePct` / `decayPctPerSec` are in display
 * percent (the field is stored fixed-point at `occupationResistanceMax`).
 * `effectiveIncome` is net of the resistance penalty and is negative while heavily
 * resisted.
 */
export function occupationPanelInfoFor(
  planet: Planet | null,
  fleets: readonly Fleet[],
  planets: readonly Planet[],
): {
  readonly resistancePct: number;
  readonly baseIncome: number;
  readonly effectiveIncome: number;
  readonly decayPctPerSec: number;
  readonly garrisoned: boolean;
} | null {
  if (planet === null) return null;
  if (planet.ownerId === null) return null;
  const resistance = occupationResistanceFor(planet);
  if (resistance <= 0) return null;

  let garrisonPower = 0;
  for (const ship of planet.garrison) garrisonPower += captureWeightFor(ship.shipClass);

  let dockedOwnerPower = 0;
  for (const f of fleets) {
    if (f.ownerFactionId !== planet.ownerId) continue;
    if (f.location.kind !== 'docked') continue;
    if (f.location.systemId !== planet.systemId) continue;
    for (const ship of f.ships) dockedOwnerPower += captureWeightFor(ship.shipClass);
  }

  // Owner's currently-occupied world count — the rapid-expansion divisor input.
  // Mirrors the reducer's tally (owned + resisting); `planet` itself is resisting,
  // so this is always ≥ 1.
  let resistingCount = 0;
  for (const p of planets) {
    if (p.ownerId !== planet.ownerId) continue;
    if (occupationResistanceFor(p) <= 0) continue;
    resistingCount += 1;
  }

  const decay = occupationDecayPerSecond(garrisonPower, dockedOwnerPower, resistingCount);
  return {
    resistancePct: (resistance * 100) / occupationResistanceMax,
    baseIncome: incomeForPlanet(planet),
    effectiveIncome: effectiveIncomeForPlanet(planet),
    decayPctPerSec: (decay * 100) / occupationResistanceMax,
    garrisoned: planet.garrison.length > 0,
  };
}

// -----------------------------------------------------------------------------
// Reactive state
// -----------------------------------------------------------------------------

// galaxy-commands.md: the panel reads a selected `Planet` out of
// `GalaxyState`. The host pushes both reactive inputs through these
// signals (`setGalaxy` after each committed tick; `setSelection` from the
// `selectionStore.subscribe` callback). This mirrors the HUD's signal
// seam (`createHudState` + `applyFactionCounts`) — the panel never
// imports zustand directly so it stays Solid-only and unit-testable.
//
// Build-form picker state (`buildShipClass`, `buildQuantity`) and the
// rejection-flash state live on this factory rather than inside
// `PlanetPanelView` so they outlive any reactive re-execution of the
// body. Sim ticks bump `galaxy` once per 30 Hz; when the body's
// reactive subtree is invalidated the locals would be re-seeded at
// their defaults — the native `<select>` open state is dropped along
// with the freshly-defaulted value, so the player can never finish a
// pick while a build is running. Hoisting the signals out preserves
// the user's selection across every tick.
export type PlanetPanelState = {
  readonly galaxy: Accessor<GalaxyState>;
  readonly setGalaxy: Setter<GalaxyState>;
  readonly selection: Accessor<Selection>;
  readonly setSelection: Setter<Selection>;
  readonly buildShipClass: Accessor<ShipClassId>;
  readonly setBuildShipClass: Setter<ShipClassId>;
  readonly buildQuantity: Accessor<number>;
  readonly setBuildQuantity: Setter<number>;
  readonly flashingButtonId: Accessor<string | null>;
  readonly setFlashingButtonId: Setter<string | null>;
};

export type CreatePlanetPanelStateOptions = {
  readonly initialGalaxy: GalaxyState;
  readonly initialSelection?: Selection;
};

// Defaults match the cheapest-first build picker (frigate × 1) — same
// values the body used inline before the hoist.
const DEFAULT_BUILD_SHIP_CLASS: ShipClassId = 'frigate';
const DEFAULT_BUILD_QUANTITY = 1;

export function createPlanetPanelState(opts: CreatePlanetPanelStateOptions): PlanetPanelState {
  const [galaxy, setGalaxy] = createSignal<GalaxyState>(opts.initialGalaxy);
  const [selection, setSelection] = createSignal<Selection>(
    opts.initialSelection ?? { kind: 'none' },
  );
  const [buildShipClass, setBuildShipClass] = createSignal<ShipClassId>(DEFAULT_BUILD_SHIP_CLASS);
  const [buildQuantity, setBuildQuantity] = createSignal<number>(DEFAULT_BUILD_QUANTITY);
  const [flashingButtonId, setFlashingButtonId] = createSignal<string | null>(null);
  return {
    galaxy,
    setGalaxy,
    selection,
    setSelection,
    buildShipClass,
    setBuildShipClass,
    buildQuantity,
    setBuildQuantity,
    flashingButtonId,
    setFlashingButtonId,
  };
}

// -----------------------------------------------------------------------------
// Props
// -----------------------------------------------------------------------------

// Stable callback bag that the host wires once at mount. Same shape /
// indirection as `TimeControlBarProps` so the SP host can wire SP-only
// behaviour and the future MP host can swap in a faction binding without
// touching the component.
export type PlanetPanelProps = {
  readonly state: PlanetPanelState;
  readonly localFactionId: FactionId;
  readonly onClose?: () => void;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
  readonly mintOrderId: () => BuildOrderId;
  // Deploy button mints a fresh FleetId at submit time so the new
  // fleet's id is stable across peers (mirror of `split-fleet`'s
  // `newFleetId` allocation pattern). The host wires the same
  // generator used by FleetPanel's split flow so a single per-peer
  // counter namespace covers both fleet-creation paths.
  readonly mintFleetId: () => FleetId;
  // After Deploy successfully fires, the panel switches the UI-local
  // selection from the source planet to the newly-formed fleet so the
  // player can immediately RMB-route it. Optional: tests can omit and
  // assert via the submit spy.
  readonly selectFleet?: (fleetId: FleetId) => void;
  // Test seams. jsdom can swap in synchronous timer fakes so the
  // 150 ms rejection-flash animation completes inside a test tick
  // without blocking on real wall-clock. Defaults to globalThis
  // setTimeout / clearTimeout when omitted.
  readonly setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutFn?: (handle: unknown) => void;
};

// -----------------------------------------------------------------------------
// Styling — inline, parity with HUD.ts and timeControlBar.ts.
// -----------------------------------------------------------------------------

// Right-side overlay so it doesn't fight the time-control bar (top-center)
// or the HUD (top-left). Width pins to 320 px — wide enough for the
// build-queue ETA labels to read on one line.
const PANEL_STYLE = [
  'position: absolute',
  'top: 60px',
  'right: 12px',
  'width: min(350px, calc(100vw / var(--ui-scale, 1) - 24px))',
  'box-sizing: border-box',
  // /var(--ui-scale): viewport units are scaled by the HUD's `zoom` (see
  // ui/uiScale.ts), so divide the cap back out to keep it screen-true.
  'max-height: calc(100vh / var(--ui-scale, 1) - 80px)',
  'overflow-y: auto',
  'overscroll-behavior: contain',
  'scrollbar-gutter: stable',
  'padding: 12px 14px',
  'pointer-events: auto',
  'user-select: none',
  ...panelChrome(),
  'font-size: 12px',
  'line-height: 1.5',
  'font-variant-numeric: tabular-nums',
].join('; ');

const SECTION_STYLE = 'margin-top: 10px;';
const SECTION_HEADER_STYLE = ['margin: 0 0 4px 0', 'font-size: 11px', ...headerChrome()].join('; ');

const TITLE_STYLE = [
  'margin: 0 0 4px 0',
  'font-size: 15px',
  `font-family: ${FONT_DISPLAY}`,
  `color: ${ACCENT}`,
  `text-shadow: ${HEADER_GLOW}`,
  'letter-spacing: 0.06em',
].join('; ');

const SUBTITLE_ROW_STYLE = [
  'display: flex',
  'align-items: center',
  'gap: 8px',
  'font-size: 12px',
  'color: rgba(200, 220, 255, 0.85)',
].join('; ');

const FACTION_BADGE_STYLE_BASE = [
  'display: inline-block',
  'width: 10px',
  'height: 10px',
  'border-radius: 50%',
  'border: 1px solid rgba(255,255,255,0.4)',
].join('; ');

const ROW_STYLE = ['display: flex', 'align-items: center', 'gap: 8px', 'padding: 3px 0'].join('; ');

// Row of planetary-modifier pills (mirrors GalaxyHud's contested-tag styling).
// `position: relative` so the hover tooltip can anchor to the row's left edge
// (rather than each pill) — keeps the tooltip from overflowing the panel's
// right side regardless of which pill is hovered.
const MODIFIER_ROW_STYLE = [
  'position: relative',
  'display: flex',
  'flex-wrap: wrap',
  'gap: 4px',
  'margin-top: 4px',
].join('; ');

const MODIFIER_TAG_STYLE = [
  'display: inline-block',
  'padding: 1px 5px',
  'font-size: 9px',
  'letter-spacing: 0.06em',
  'text-transform: uppercase',
  'color: #c3d2ea',
  'border: 1px solid rgba(160, 185, 225, 0.5)',
  'border-radius: 2px',
  'cursor: help',
].join('; ');

// Styled, instant hover tooltip for a modifier pill — anchored just below the
// modifier row. Resets the pills' uppercase/letter-spacing so the blurb reads
// as normal prose.
const MODIFIER_TIP_STYLE = [
  'position: absolute',
  'top: calc(100% + 4px)',
  'left: 0',
  'z-index: 20',
  'max-width: 260px',
  'padding: 6px 8px',
  'background: rgba(8, 14, 26, 0.97)',
  'border: 1px solid rgba(160, 185, 225, 0.5)',
  'border-radius: 3px',
  'box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5)',
  'font-size: 11px',
  'line-height: 1.4',
  'color: rgba(220, 232, 255, 0.92)',
  'text-transform: none',
  'letter-spacing: normal',
  'pointer-events: none',
].join('; ');

const MODIFIER_TIP_LABEL_STYLE = [
  'display: block',
  'margin-bottom: 2px',
  'font-weight: 600',
  'color: #c3d2ea',
].join('; ');

const HP_BAR_OUTER_STYLE = [
  'flex: 1',
  'height: 6px',
  'background: rgba(40, 50, 70, 0.7)',
  'border-radius: 3px',
  'overflow: hidden',
].join('; ');

const CAPTURE_BAR_OUTER_STYLE = [
  'width: 100%',
  'height: 8px',
  'background: rgba(40, 50, 70, 0.7)',
  'border-radius: 4px',
  'overflow: hidden',
  'margin-top: 2px',
].join('; ');

const BUTTON_BASE = [
  'padding: 4px 10px',
  'font-size: 12px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.85)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 4px',
  'cursor: pointer',
];

const BUTTON_DISABLED_EXTRA = ['opacity: 0.5', 'cursor: not-allowed'];

// galaxy-commands.md — 150 ms red flash on an enabled-but-rejected
// click. The flashing button gets these style overrides until the timer
// clears them.
const BUTTON_FLASH_EXTRA = [
  'background: rgba(180, 60, 60, 0.65)',
  'border-color: rgba(220, 120, 120, 0.9)',
  'color: #ffffff',
];

function buttonStyle(disabled: boolean, flashing: boolean): string {
  const parts = [...BUTTON_BASE];
  if (disabled) parts.push(...BUTTON_DISABLED_EXTRA);
  if (flashing) parts.push(...BUTTON_FLASH_EXTRA);
  return parts.join('; ');
}

// Build-new control — a row of equal-width "build one of this class"
// buttons (galaxy-commands.md). Each button stacks the compact faction
// code over the unit cost so three fit across the 320 px panel.
const BUILD_CLASS_ROW_STYLE = ['display: flex', 'gap: 6px', 'padding: 3px 0'].join('; ');

const BUILD_CLASS_COST_STYLE = ['font-size: 10px', 'opacity: 0.7'].join('; ');

// Like `buttonStyle` but flex:1 + column layout so the three class buttons
// share the row evenly and the cost sits under the name. Later declarations
// (flex / padding) override the `BUTTON_BASE` defaults in the joined string.
function buildClassButtonStyle(disabled: boolean, flashing: boolean): string {
  const parts = [
    ...BUTTON_BASE,
    'flex: 1',
    'min-width: 0',
    'display: flex',
    'flex-direction: column',
    'align-items: center',
    'gap: 1px',
    'padding: 5px 4px',
  ];
  if (disabled) parts.push(...BUTTON_DISABLED_EXTRA);
  if (flashing) parts.push(...BUTTON_FLASH_EXTRA);
  return parts.join('; ');
}

// -----------------------------------------------------------------------------
// View
// -----------------------------------------------------------------------------

function PlanetPanelView(props: PlanetPanelProps): JSX.Element {
  const { state } = props;

  // Which planetary-modifier pill the cursor is over (drives the styled
  // hover tooltip below the modifier row). View-local presentation only —
  // native `title` is too easy to miss (slow to appear, unstyled), so the
  // panel renders its own instant tooltip.
  const [hoveredModifier, setHoveredModifier] = createSignal<PlanetModifierId | null>(null);

  // Reactive derived values. `createMemo` caches the lookup so each
  // dependent text-node only re-runs the lookup when its inputs change
  // (Selection or GalaxyState).
  const selectedPlanet = createMemo<Planet | null>(() => {
    const sel = state.selection();
    if (sel.kind !== 'planet') return null;
    const planet = state.galaxy().planets.find((p) => p.id === sel.planetId);
    return planet ?? null;
  });

  const ownerFaction = createMemo<Faction | null>(() => {
    const planet = selectedPlanet();
    if (planet === null || planet.ownerId === null) return null;
    return state.galaxy().factions.find((f) => f.id === planet.ownerId) ?? null;
  });

  const localFaction = createMemo<Faction | null>(
    () => state.galaxy().factions.find((f) => f.id === props.localFactionId) ?? null,
  );

  const isLocalOwner = createMemo<boolean>(() => {
    const planet = selectedPlanet();
    if (planet === null) return false;
    return planet.ownerId === props.localFactionId;
  });

  // Fog of war (presentation-only, see `galaxy/visibility.ts`). The set of
  // systems the local faction can see, derived per galaxy change. A selected
  // enemy/neutral planet outside that set is "fogged": its garrison and current
  // owner are hidden ("Out of sensor range" / "Unknown") — you know the world
  // exists but not what forces hold it. Own planets are never fogged.
  const visibleSystems = createMemo<ReadonlySet<string>>(() => {
    const galaxy = state.galaxy();
    return computeVisibleSystems(
      galaxy,
      props.localFactionId,
      buildSystemAdjacency(galaxy.hyperlanes),
    );
  });
  const selectedFogged = createMemo<boolean>(() => {
    const planet = selectedPlanet();
    if (planet === null) return false;
    return planet.ownerId !== props.localFactionId && !visibleSystems().has(planet.systemId);
  });

  // Boolean memo for the empty-vs-body branch at the top of the render
  // tree. Reading `selectedPlanet()` directly there would re-fire the
  // outer reactive arrow on every sim tick (the `Planet` reference
  // churns 30×/s during a build), which would re-instantiate the body
  // subtree — destroying and recreating the native `<select>` in
  // `BuildNew()` and dropping its open state. A boolean memo only emits
  // on the false ↔ true transition, so during a normal planet-selected
  // session the body's DOM identity stays stable across every tick.
  const planetSelected = createMemo<boolean>(() => selectedPlanet() !== null);

  // Panel-open / panel-close ack on visibility transition. The panel
  // mounts hidden ("No planet selected") until a planet selection comes
  // in; we emit `ui.panel.open` exactly once on the false → true edge
  // and `ui.panel.close` on the true → false edge. `createEffect`
  // memoizes the previous value across runs so a same-tick toggle (e.g.
  // selection swaps from planet A to planet B) still produces a single
  // matched open/close pair rather than four edges.
  let panelVisiblePrev = false;
  createEffect(() => {
    const visible = selectedPlanet() !== null;
    if (visible === panelVisiblePrev) return;
    panelVisiblePrev = visible;
    if (visible) audioBus.emit('ui.panel.open', { panelId: PLANET_PANEL_TESTID });
    else audioBus.emit('ui.panel.close', { panelId: PLANET_PANEL_TESTID });
  });

  // Rejection-flash state comes off the host's PlanetPanelState (UI-local,
  // not derived from sim). The build-new picker signals (`buildShipClass` /
  // `buildQuantity`) are part of the factory for the host/test API but
  // aren't read here: the build-new control is one stateless button per
  // ship class (see `BuildNew`), so there is no per-tick picker state left
  // to preserve across sim ticks.

  // galaxy-commands.md — 150 ms red flash on an enabled-but-rejected
  // click. We hold the flashing button id (a stable string per button)
  // plus a pending timeout handle so a rapid second click on the same
  // button restarts the flash.
  const flashingButtonId = state.flashingButtonId;
  const setFlashingButtonId = state.setFlashingButtonId;
  let flashTimeoutHandle: unknown = null;

  // The build-new picker (ship class + quantity) deliberately persists
  // across planet selections so the player can pick once (e.g.
  // frigate × 10) and then click-build across many planets without
  // re-selecting on each. Only the transient rejection flash is cleared
  // on selection change — it's a per-button visual cue tied to the
  // previously-selected planet's Build button id and shouldn't carry
  // over. Comparing selection ids (not Planet refs) skips the 30 Hz
  // sim-tick churn.
  let lastSelectedPlanetId: PlanetId | null = null;
  createEffect(() => {
    const sel = state.selection();
    const planetId = sel.kind === 'planet' ? sel.planetId : null;
    if (planetId === lastSelectedPlanetId) return;
    lastSelectedPlanetId = planetId;
    setFlashingButtonId(null);
  });
  // The `unknown` typing on the timer handle lets jsdom tests inject a
  // synchronous timer fake. We cast to the global setTimeout / clearTimeout
  // signatures (which both accept `unknown` in practice — Node's
  // `clearTimeout` forwards anything; the browser narrows but tolerates a
  // number cast). Test seams override both at once so the cast is safe.
  const setT: (fn: () => void, ms: number) => unknown =
    props.setTimeoutFn ?? ((fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms));
  const clearT: (handle: unknown) => void =
    props.clearTimeoutFn ??
    ((handle: unknown): void =>
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>));
  function flashRejection(buttonId: string): void {
    if (flashTimeoutHandle !== null) {
      clearT(flashTimeoutHandle);
      flashTimeoutHandle = null;
    }
    setFlashingButtonId(buttonId);
    flashTimeoutHandle = setT(() => {
      setFlashingButtonId(null);
      flashTimeoutHandle = null;
    }, REJECTION_FLASH_MS);
  }
  const isFlashing = (buttonId: string): boolean => flashingButtonId() === buttonId;

  // Every button activation fires `ui.button` exactly once. The emit is
  // paired with the rejection-error path: a rejected click emits
  // `ui.error { reason }` instead of `ui.button` so the player hears
  // one cue per click, never two layered. `audio.md` button-click +
  // error-tone are sibling chimes, not stackable.
  function emitButton(): void {
    audioBus.emit('ui.button', {});
  }
  function emitError(reason: string): void {
    audioBus.emit('ui.error', { reason });
  }

  // ---- Build-new submit -----------------------------------------------------
  // One handler per class button. Each click enqueues a single ship of
  // `shipClass`; the player spam-clicks to queue many (the old quantity
  // ladder is gone). Per-button id (`build-<class>`) so the rejection
  // flash lands on the exact button that was clicked.
  function onBuildClassClick(shipClass: ShipClassId): void {
    const planet = selectedPlanet();
    if (planet === null) return;
    const lf = localFaction();
    if (lf === null) return;
    const buttonId = `build-${shipClass}`;
    // Pre-submit check. The button is already disabled by the optimistic
    // predicate; flashing fires here only on the rare race where the
    // predicate's snapshot disagreed with the reducer at apply time
    // (e.g. credits dipped between render and click).
    if (
      isQueueBuildButtonDisabled({
        planet,
        localFactionId: props.localFactionId,
        factionCredits: lf.credits,
        costPerShip: buildCostForPlanet(planet, shipClass),
        quantity: 1,
      })
    ) {
      flashRejection(buttonId);
      emitError('build-rejected');
      return;
    }
    submitQueueBuild({
      planetId: planet.id,
      shipTemplateId: shipClass,
      quantity: 1,
      mintOrderId: props.mintOrderId,
      submit: props.submit,
    });
    emitButton();
  }

  // ---- Cancel-build submit --------------------------------------------------
  function onCancelBuildClick(orderIndex: number, orderId: BuildOrderId): void {
    const planet = selectedPlanet();
    if (planet === null) return;
    if (isCancelBuildButtonDisabled(planet, orderIndex, props.localFactionId)) {
      flashRejection(`cancel-${orderId}`);
      emitError('cancel-rejected');
      return;
    }
    submitCancelBuild({
      planetId: planet.id,
      orderId,
      submit: props.submit,
    });
    emitButton();
  }

  // ---- Deploy / Scuttle garrison submit -----------------------------------
  function onDeployClick(): void {
    const planet = selectedPlanet();
    if (planet === null) return;
    if (isGarrisonActionDisabled(planet, props.localFactionId)) {
      flashRejection('deploy-garrison');
      emitError('deploy-garrison-rejected');
      return;
    }
    const newFleetId = props.mintFleetId();
    submitDeployGarrison({
      planetId: planet.id,
      newFleetId,
      submit: props.submit,
    });
    // Switch selection to the newly-formed fleet so the player can
    // immediately RMB-route it without an extra click. Optimistic: the
    // fleet id is client-allocated and identical on every peer at
    // gate-open, so swapping selection at submit time is safe even
    // before the reducer has committed.
    props.selectFleet?.(newFleetId);
    emitButton();
  }
  function onScuttleGarrisonClick(): void {
    const planet = selectedPlanet();
    if (planet === null) return;
    if (isGarrisonActionDisabled(planet, props.localFactionId)) {
      flashRejection('scuttle-garrison');
      emitError('scuttle-garrison-rejected');
      return;
    }
    submitScuttleGarrison({
      planetId: planet.id,
      submit: props.submit,
    });
    emitButton();
  }

  // -------------------------------------------------------------------------
  // Subviews
  // -------------------------------------------------------------------------

  const Header = (): JSX.Element =>
    html`
      <div data-testid=${`${PLANET_PANEL_TESTID}-header`}>
        ${props.onClose
          ? html`<button
              type="button"
              aria-label="Close world panel"
              data-testid="planet-panel-close"
              style="float: right; margin: -3px -3px 3px 8px; padding: 4px 7px; border: 1px solid rgba(95,230,255,0.3); border-radius: 4px; color: #a8cbe0; background: transparent; cursor: pointer;"
              onClick=${props.onClose}
            >
              ×
            </button>`
          : null}
        <div style=${TITLE_STYLE}>
          ${(): string => {
            const p = selectedPlanet();
            return p?.name ?? p?.id ?? '';
          }}
        </div>
        <div style=${SUBTITLE_ROW_STYLE}>
          ${(): JSX.Element => {
            // Fog: a fogged enemy/neutral system hides its current owner — you
            // can't see whose forces hold it (matches the map's hidden ring).
            if (selectedFogged()) {
              return html`
                <span
                  style=${FACTION_BADGE_STYLE_BASE}
                  data-testid=${`${PLANET_PANEL_TESTID}-owner-badge`}
                ></span>
                <span data-testid=${`${PLANET_PANEL_TESTID}-owner-label`}>
                  ${PANEL.ownerUnknown}
                </span>
              ` as unknown as JSX.Element;
            }
            return (ownerFaction() !== null
              ? html`
                  <span
                    style=${`${FACTION_BADGE_STYLE_BASE}; background: ${ownerFaction()?.color ?? '#888'};`}
                    data-testid=${`${PLANET_PANEL_TESTID}-owner-badge`}
                  ></span>
                  <span data-testid=${`${PLANET_PANEL_TESTID}-owner-label`}>
                    ${PANEL.heldBy({ side: sideText(ownerFaction()?.id ?? '').inText })}
                  </span>
                `
              : html`
                  <span
                    style=${FACTION_BADGE_STYLE_BASE}
                    data-testid=${`${PLANET_PANEL_TESTID}-owner-badge`}
                  ></span>
                  <span data-testid=${`${PLANET_PANEL_TESTID}-owner-label`}>
                    ${PANEL.neutral}
                  </span>
                `) as unknown as JSX.Element;
          }}
        </div>
        ${(): JSX.Element | null => {
          // Surface the planet's defense rating when set, so the player can see
          // at a glance that this is a fortified world. Fog hides it (you don't
          // know what you're attacking until you scout).
          if (selectedFogged()) return null;
          const p = selectedPlanet();
          if (p === null) return null;
          const rating = defenseFloorFor(p);
          if (rating <= 0) return null;
          return html`
            <div
              style="color: rgba(200, 220, 255, 0.7); font-size: 12px; margin-top: 2px;"
              data-testid=${`${PLANET_PANEL_TESTID}-defense`}
            >
              Defense rating: ${rating}
            </div>
          ` as unknown as JSX.Element;
        }}
        ${(): JSX.Element | null => {
          // Economic value: grade the planet's per-second income into a tier
          // label plus the raw rate so the player can compare which worlds feed
          // their economy. Fog hides it (you don't know a system's worth until
          // you scout it), matching the defense-rating line above.
          if (selectedFogged()) return null;
          const p = selectedPlanet();
          if (p === null) return null;
          const income = incomeForPlanet(p);
          return html`
            <div
              style="color: rgba(200, 220, 255, 0.7); font-size: 12px; margin-top: 2px;"
              data-testid=${`${PLANET_PANEL_TESTID}-value`}
            >
              Value: ${incomeTierLabel(income)} (${income}/s)
            </div>
          ` as unknown as JSX.Element;
        }}
        ${(): JSX.Element | null => {
          // Planetary modifiers — static lore traits (shipyard, trade-hub, …).
          // Fog-gated like the defense rating: a scouted/owned system reveals
          // its traits, an enemy system under fog does not. Hovering a pill
          // surfaces our own styled tooltip (name + effect blurb) below the
          // row so the player learns what each benefit does. No native
          // `title` — the browser's default tooltip would duplicate the
          // custom popup (different look, slow delay) on the same hover.
          if (selectedFogged()) return null;
          const p = selectedPlanet();
          if (p === null) return null;
          const mods = p.modifiers ?? [];
          if (mods.length === 0) return null;
          return html`
            <div style=${MODIFIER_ROW_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-modifiers`}>
              ${mods.map((id) => {
                const effect = modifierEffect(id);
                return html`
                  <span
                    style=${MODIFIER_TAG_STYLE}
                    data-testid=${`${PLANET_PANEL_TESTID}-modifier-${id}`}
                    tabindex="0"
                    aria-label=${`${effect.label}: ${effect.blurb}`}
                    onFocus=${(): void => {
                      setHoveredModifier(id);
                    }}
                    onBlur=${(): void => {
                      setHoveredModifier(null);
                    }}
                    onMouseEnter=${(): void => {
                      setHoveredModifier(id);
                    }}
                    onMouseLeave=${(): void => {
                      setHoveredModifier((cur) => (cur === id ? null : cur));
                    }}
                  >
                    ${effect.label}
                  </span>
                `;
              })}
              ${(): JSX.Element | null => {
                const id = hoveredModifier();
                // Guard on membership so a stale hover id left over from a
                // previously-selected planet never renders a tooltip for a
                // modifier this planet doesn't have.
                if (id === null || !mods.includes(id)) return null;
                const effect = modifierEffect(id);
                return html`
                  <div
                    style=${MODIFIER_TIP_STYLE}
                    data-testid=${`${PLANET_PANEL_TESTID}-modifier-tip`}
                  >
                    <span style=${MODIFIER_TIP_LABEL_STYLE}>${effect.label}</span>
                    ${effect.blurb}
                  </div>
                `;
              }}
            </div>
          ` as unknown as JSX.Element;
        }}
      </div>
    ` as unknown as JSX.Element;

  // galaxy-commands.md capture progress bar:
  //   - Hidden at progress === 0.
  //   - Label "Capturing for <side>" when ownerId === null and
  //     captureProgress.factionId !== null (claim of a neutral toward
  //     ownership).
  //   - Label "Driving out <owner>" when ownerId !== null and
  //     captureProgress.factionId !== null (the planet is being flipped
  //     toward Unowned per types.ts CaptureProgress comment).

  // Returns null when there's no capture in progress; the parent's
  // `${CaptureBar()}` slot accepts null. Direct return (no enclosing
  // `html` wrapper) avoids solid-js/html's "template containing only
  // an interpolation" parser limitation — the wrapper variant would
  // generate code with a leading `.` from `parseTemplate`'s
  // `${path}.firstChild` when `path` is unset for an interpolation-
  // only top level.
  // Summed capture power of the local faction's force docked at the selected
  // system — drives the "Defended — need >N capture power" advisory
  // (`defendedAdvisoryFor`) below. Class-weighted (`captureWeightFor`) so it
  // matches the sim's capture-power metric, not a raw hull count.
  function localCapturePowerAtSelected(): number {
    const planet = selectedPlanet();
    if (planet === null) return 0;
    let power = 0;
    for (const f of state.galaxy().fleets) {
      if (
        f.ownerFactionId === props.localFactionId &&
        f.location.kind === 'docked' &&
        f.location.systemId === planet.systemId
      ) {
        for (const ship of f.ships) power += captureWeightFor(ship.shipClass);
      }
    }
    if (planet.ownerId === props.localFactionId) {
      for (const ship of planet.garrison) power += captureWeightFor(ship.shipClass);
    }
    return power;
  }

  const CaptureBar = (): JSX.Element | null => {
    const planet = selectedPlanet();
    if (planet === null) return null;
    // Fog: a capture on a fogged enemy/neutral system is hidden — the bar
    // would reveal both that a flip is underway and which faction is doing
    // it. Mirrors the garrison/queue fog handling.
    if (selectedFogged()) return null;
    if (planet.captureProgress.progress <= 0) return null;
    const pct = Math.max(0, Math.min(1, planet.captureProgress.progress));
    // The "Defended — need >N capture power" advisory is rendered separately
    // (`defendedAdvisoryFor`, just below the Header) so it also shows at
    // 0% progress — a below-floor squat never accrues, so it would never
    // reach this bar. The bar therefore only carries the neutral
    // "Capturing for X" / "Driving out Y" label.
    const label = captureLabelFor(planet);
    // In the color of whoever is taking the world.
    const color =
      state.galaxy().factions.find((f) => f.id === planet.captureProgress.factionId)?.color ??
      '#888';
    return html`
      <div style=${SECTION_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-capture`}>
        <div style=${SECTION_HEADER_STYLE}>${label}</div>
        <div style=${CAPTURE_BAR_OUTER_STYLE}>
          <div
            style=${'width: ' + (pct * 1e2).toFixed(1) + '%; height: 100%; background: ' + color}
            data-testid=${`${PLANET_PANEL_TESTID}-capture-fill`}
          ></div>
        </div>
      </div>
    ` as unknown as JSX.Element;
  };

  // Occupation resistance — shown only on the local faction's own worlds that
  // still carry resistance. Surfaces the level (bar + percent), the resulting
  // effective income (red while net-negative), the current pacification rate,
  // and a nudge to garrison when the world is undefended. Reads the pure
  // `occupationPanelInfoFor` mirror so the figures match the sim exactly. Its
  // own narrow reactive arrow in the body so it appears / updates per tick
  // without remounting the surrounding sections.
  const OccupationResistance = (): JSX.Element | null => {
    if (!isLocalOwner()) return null;
    const info = occupationPanelInfoFor(
      selectedPlanet(),
      state.galaxy().fleets,
      state.galaxy().planets,
    );
    if (info === null) return null;
    const pct = Math.max(0, Math.min(100, info.resistancePct));
    const incomeColor =
      info.effectiveIncome < 0
        ? 'rgb(255, 112, 102)'
        : info.effectiveIncome > 0
          ? 'rgb(109, 220, 122)'
          : 'rgba(180, 200, 230, 0.7)';
    const sign = info.effectiveIncome > 0 ? '+' : '';
    return html`
      <div style=${SECTION_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-occupation`}>
        <div style=${SECTION_HEADER_STYLE}>${OCCUPATION.title}</div>
        <div style=${CAPTURE_BAR_OUTER_STYLE}>
          <div
            style=${'width: ' +
            pct.toFixed(0) +
            '%; height: 100%; background: rgba(220, 110, 80, 0.85);'}
            data-testid=${`${PLANET_PANEL_TESTID}-occupation-fill`}
          ></div>
        </div>
        <div style="font-size: 11px; color: rgba(200, 220, 255, 0.7); margin-top: 3px;">
          ${OCCUPATION.resistance({ percent: pct.toFixed(0) })}
          <span style=${'color: ' + incomeColor + ';'}> ${sign}${info.effectiveIncome}/s </span>
        </div>
        <div style="font-size: 11px; color: rgba(200, 220, 255, 0.55); margin-top: 1px;">
          ${info.garrisoned
            ? OCCUPATION.pacifying({ perSecond: info.decayPctPerSec.toFixed(1) })
            : OCCUPATION.pacifyingSlowly({ perSecond: info.decayPctPerSec.toFixed(1) })}
        </div>
      </div>
    ` as unknown as JSX.Element;
  };

  function shipRow(ship: ShipInstance): JSX.Element {
    const max = hpForClass(ship.shipClass);
    const ratio = Math.max(0, Math.min(1, ship.hp.current / Math.max(1, max)));
    return html`
      <div style=${ROW_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-garrison-row`}>
        ${shipSilhouette(ship.shipClass, ownerFaction()?.id)}
        <span
          style="flex-shrink: 0; min-width: 70px;"
          title=${shipClassName(ship.shipClass, ownerFaction()?.id ?? null)}
        >
          ${shipClassShortName(ship.shipClass, ownerFaction()?.id ?? null)}
        </span>
        <div style=${HP_BAR_OUTER_STYLE}>
          <div
            style=${'width: ' +
            (ratio * 1e2).toFixed(1) +
            '%; height: 100%; background: rgba(120, 200, 140, 0.8);'}
          ></div>
        </div>
        <span
          style="flex-shrink: 0; color: rgba(200, 220, 255, 0.7); min-width: 40px; text-align: right;"
        >
          xp ${ship.xp}
        </span>
      </div>
    ` as unknown as JSX.Element;
  }

  // Garrison list — id-sorted ascending per galaxy-commands.md.
  const garrisonSorted = createMemo<readonly ShipInstance[]>(() => {
    const planet = selectedPlanet();
    if (planet === null) return [];
    return [...planet.garrison].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  });

  const GarrisonList = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>
          ${(): string => {
            // Fog: don't reveal the ship count of a fogged enemy garrison.
            if (selectedFogged()) return 'Garrison';
            const n = garrisonSorted().length;
            return n === 0 ? 'Garrison' : `Garrison (${n})`;
          }}
        </div>
        ${(): JSX.Element => {
          // Fog: a fogged enemy/neutral system's garrison is hidden — you have
          // no sensor coverage there, so you can't count its defenders.
          if (selectedFogged()) {
            return html`
              <div
                style="color: rgba(200, 220, 255, 0.5); font-style: italic;"
                data-testid=${`${PLANET_PANEL_TESTID}-garrison-fogged`}
              >
                ${PANEL.outOfRange}
              </div>
            ` as unknown as JSX.Element;
          }
          return (garrisonSorted().length === 0
            ? html`
                <div
                  style="color: rgba(200, 220, 255, 0.5); font-style: italic;"
                  data-testid=${`${PLANET_PANEL_TESTID}-garrison-empty`}
                >
                  ${PANEL.noGarrison}
                </div>
              `
            : html`<div data-testid=${`${PLANET_PANEL_TESTID}-garrison-list`}>
                ${garrisonSorted().map((ship) => shipRow(ship))}
              </div>`) as unknown as JSX.Element;
        }}
      </div>
    ` as unknown as JSX.Element;

  // Build queue — how the ETA is worked out:
  //   ETA(i) = (queue[0].ticksRemaining
  //             + Σ ticksFor(queue[j].shipClass) for 1 ≤ j < i)
  //          / 30  (seconds, where 30 === SIM_TICK_HZ).
  // Head row's ETA is the live-updating queue[0].ticksRemaining / 30.
  function etaSeconds(queue: readonly BuildOrder[], index: number): number {
    return buildQueueEtaSeconds(queue, index);
  }
  function fmtEta(seconds: number): string {
    if (!Number.isFinite(seconds)) return '—';
    return `${seconds.toFixed(1)}s`;
  }

  function buildOrderRow(order: BuildOrder, index: number): JSX.Element {
    // The cancel button is disabled on the head row OR when the local
    // faction is not the owner. `isCancelBuildButtonDisabled` enforces
    // both. We re-read `selectedPlanet()` lazily on each evaluation so
    // the reactive binding picks up ownership changes without needing
    // the row's DOM to remount.
    const cancelDisabled = (): boolean => {
      const p = selectedPlanet();
      if (p === null) return true;
      return isCancelBuildButtonDisabled(p, index, props.localFactionId);
    };
    const cancelButtonId = `cancel-${order.id}`;
    // Reactive ETA — re-reads the live queue per evaluation so the
    // head row's countdown text updates each tick without remounting
    // the row (and without dropping the user's Cancel click).
    const liveEta = (): string => {
      const p = selectedPlanet();
      const q = p?.production.queue ?? [];
      return fmtEta(etaSeconds(q, index));
    };
    const isHead = index === 0;
    return html`
      <div
        style=${`${ROW_STYLE}; ${isHead ? 'background: rgba(120, 160, 220, 0.12); border-radius: 3px; padding: 3px 6px;' : ''}`}
        data-testid=${`${PLANET_PANEL_TESTID}-build-row`}
        data-order-id=${order.id}
        data-order-index=${String(index)}
        data-head=${isHead ? 'true' : 'false'}
      >
        ${shipSilhouette(order.shipClass, ownerFaction()?.id)}
        <span style="flex: 1;" title=${shipClassName(order.shipClass, ownerFaction()?.id ?? null)}>
          ${shipClassShortName(order.shipClass, ownerFaction()?.id ?? null)}
          ${isHead ? ' · in progress' : ''}
        </span>
        <span style="color: rgba(200, 220, 255, 0.7); min-width: 50px; text-align: right;">
          ${liveEta}
        </span>
        <button
          type="button"
          data-testid=${`${PLANET_PANEL_TESTID}-cancel-build`}
          data-order-id=${order.id}
          disabled=${cancelDisabled}
          style=${(): string => buttonStyle(cancelDisabled(), isFlashing(cancelButtonId))}
          onClick=${(): void => onCancelBuildClick(index, order.id)}
        >
          Cancel
        </button>
      </div>
    ` as unknown as JSX.Element;
  }

  // Structural signature of the build queue. The reducer creates a new
  // `production.queue` array every tick (head's `ticksRemaining`
  // decrements), so `selectedPlanet()` emits 30 Hz and any reactive
  // scope that reads it directly will rebuild its DOM every tick. That
  // tears down the Cancel buttons mid-click — mousedown lands on the
  // old button, the next tick swaps the DOM, mouseup lands on the
  // replacement, and the browser drops the synthetic `click`. By
  // memoizing on a cheap string of (id, class) pairs we only invalidate
  // the row list when the *shape* of the queue changes (enqueue,
  // cancel, head completes). The head's per-tick countdown still
  // animates via the `liveEta` accessor inside each row's bindings.
  const queueShape = createMemo<string>(() => {
    const queue = selectedPlanet()?.production.queue ?? [];
    let sig = '';
    for (let i = 0; i < queue.length; i++) {
      const o = queue[i]!;
      sig += `${o.id}:${o.shipClass}|`;
    }
    return sig;
  });

  const BuildQueue = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>Build queue</div>
        ${(): JSX.Element => {
          // Fog: a fogged enemy/neutral system's production is hidden — you
          // have no sensor coverage there, so you can't see what it's
          // building. Mirrors the garrison fog handling above.
          if (selectedFogged()) {
            return html`
              <div
                style="color: rgba(200, 220, 255, 0.5); font-style: italic;"
                data-testid=${`${PLANET_PANEL_TESTID}-queue-fogged`}
              >
                ${PANEL.outOfRange}
              </div>
            ` as unknown as JSX.Element;
          }
          // Track only the structural memo; read the live queue
          // non-reactively so a tick that only changes `ticksRemaining`
          // doesn't re-instantiate the rows.
          queueShape();
          const queue = untrack(() => selectedPlanet()?.production.queue ?? []);
          if (queue.length === 0) {
            return html`
              <div
                style="color: rgba(200, 220, 255, 0.5); font-style: italic;"
                data-testid=${`${PLANET_PANEL_TESTID}-queue-empty`}
              >
                ${(): string =>
                  selectedPlanet()?.ownerId === props.localFactionId
                    ? PANEL.shipyardIdle
                    : PANEL.noConstruction}
              </div>
            ` as unknown as JSX.Element;
          }
          // Wrap in transparent div — solid-js/html parser limitation.
          return html`
            <div data-testid=${`${PLANET_PANEL_TESTID}-build-queue-list`}>
              ${queue.map((order, index) => buildOrderRow(order, index))}
            </div>
          ` as unknown as JSX.Element;
        }}
      </div>
    ` as unknown as JSX.Element;

  // Build-new control — galaxy-commands.md. Hidden when not owner.
  // Per-class disable: a class button is disabled when that single ship
  // is unaffordable / unbuildable (mirrors the reducer precondition for
  // quantity 1).
  const buildClassDisabled = (shipClass: ShipClassId): boolean => {
    const planet = selectedPlanet();
    if (planet === null) return true;
    const lf = localFaction();
    if (lf === null) return true;
    return isQueueBuildButtonDisabled({
      planet,
      localFactionId: props.localFactionId,
      factionCredits: lf.credits,
      costPerShip: buildCostForPlanet(planet, shipClass),
      quantity: 1,
    });
  };

  // Tooltip for a class button (galaxy-commands.md). When disabled, the
  // reason; when enabled, the full in-universe ship name + cost (the
  // button face only shows the compact faction code, so the tooltip
  // carries the long name for discoverability).
  function buildClassTitle(shipClass: ShipClassId): string {
    const reason = buildButtonReasonFor({
      planet: selectedPlanet(),
      localFaction: localFaction(),
      localFactionId: props.localFactionId,
      shipClass,
      quantity: 1,
    });
    return reason !== ''
      ? reason
      : `${shipClassName(shipClass, props.localFactionId)} — ${buildCostForPlanet(selectedPlanet()!, shipClass)}c · ${buildTicksForPlanet(selectedPlanet()!, shipClass, SIM_TICK_HZ) / SIM_TICK_HZ}s build · upkeep ${maintenancePerSecondFor(shipClass)}c/s deployed (1/${garrisonMaintenanceDivisor} in garrison)`;
  }

  const BuildNew = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-build-new`}>
        <div style=${SECTION_HEADER_STYLE}>Build ships</div>
        <div style=${BUILD_CLASS_ROW_STYLE}>
          ${BUILD_SHIP_CLASSES.map((cls) => {
            const buttonId = `build-${cls}`;
            const disabled = (): boolean => buildClassDisabled(cls);
            return html`
              <button
                type="button"
                data-testid=${`${PLANET_PANEL_TESTID}-build-${cls}`}
                disabled=${disabled}
                aria-label=${`Build ${shipClassName(cls, props.localFactionId)} (${cls})`}
                title=${(): string => buildClassTitle(cls)}
                style=${(): string => buildClassButtonStyle(disabled(), isFlashing(buttonId))}
                onClick=${(): void => onBuildClassClick(cls)}
              >
                ${shipSilhouette(cls, props.localFactionId)}
                <span>${shipClassShortName(cls, props.localFactionId)}</span>
                <span style=${BUILD_CLASS_COST_STYLE}
                  >${() => buildCostForPlanet(selectedPlanet() ?? {}, cls)}c ·
                  ${maintenancePerSecondFor(cls)}c/s</span
                >
              </button>
            `;
          })}
        </div>
      </div>
    ` as unknown as JSX.Element;

  // Garrison actions — Deploy + Scuttle. Both verbs require ownership AND
  // a non-empty garrison; predicates re-evaluate per tick so a freshly-
  // completed build enables the button without remounting the section.
  const garrisonDisabled = (): boolean => {
    const planet = selectedPlanet();
    if (planet === null) return true;
    return isGarrisonActionDisabled(planet, props.localFactionId);
  };

  const GarrisonActions = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE} data-testid=${`${PLANET_PANEL_TESTID}-garrison-actions`}>
        <div style=${SECTION_HEADER_STYLE}>Garrison actions</div>
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${PLANET_PANEL_TESTID}-deploy-garrison-button`}
            disabled=${garrisonDisabled}
            title=${(): string => garrisonActionReasonFor(selectedPlanet(), props.localFactionId)}
            style=${(): string => buttonStyle(garrisonDisabled(), isFlashing('deploy-garrison'))}
            onClick=${onDeployClick}
          >
            Deploy
          </button>
          <button
            type="button"
            data-testid=${`${PLANET_PANEL_TESTID}-scuttle-garrison-button`}
            disabled=${garrisonDisabled}
            title=${(): string => garrisonActionReasonFor(selectedPlanet(), props.localFactionId)}
            style=${(): string => buttonStyle(garrisonDisabled(), isFlashing('scuttle-garrison'))}
            onClick=${onScuttleGarrisonClick}
          >
            Scuttle
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  // Maintenance summary — small "monthly" footer that exposes the per-tick
  // book the player would otherwise have to compute by hand. Shown for
  // owned planets only since spectator views are read-only. Garrisons pay
  // the fractional mothballed-reserve rate — the same
  // `garrisonUpkeepPerSecond` the economy reducer charges through.
  function ownedMaintenance(planet: Planet): number {
    return garrisonUpkeepPerSecond(planet.garrison);
  }

  // -------------------------------------------------------------------------
  // Top-level render
  // -------------------------------------------------------------------------

  return html`
    <div
      data-testid=${PLANET_PANEL_TESTID}
      role="dialog"
      aria-label="Planet panel"
      style=${PANEL_STYLE}
    >
      ${(): JSX.Element => {
        if (!planetSelected()) {
          return html`
            <div
              style="color: rgba(200, 220, 255, 0.6); font-style: italic;"
              data-testid=${`${PLANET_PANEL_TESTID}-empty`}
            >
              No world selected.
            </div>
          ` as unknown as JSX.Element;
        }
        // Body subtree. Sections that read `selectedPlanet()` reactively
        // inside their bindings (Header, GarrisonList, BuildQueue,
        // BuildNew, GarrisonActions) are called once here — their inner
        // reactive interpolations handle per-tick updates without
        // remounting the surrounding DOM. The two sections whose entire
        // existence is gated on per-tick state (capture bar; maintenance
        // line) get their own narrow reactive arrow so only their
        // subtree replaces on a tick, not the whole body.
        return html`
          <div data-testid=${`${PLANET_PANEL_TESTID}-body`}>
            ${Header()}
            ${(): JSX.Element | null => {
              // "Defended — need >N capture power" — shown whenever the local
              // faction has too small a force at a defended capturable
              // world, INCLUDING at 0% progress where a below-floor squat
              // sits forever. Own narrow reactive arrow so it appears /
              // disappears as ships arrive without remounting the body.
              const text = defendedAdvisoryFor({
                planet: selectedPlanet(),
                localFactionId: props.localFactionId,
                localPower: localCapturePowerAtSelected(),
                fogged: selectedFogged(),
              });
              if (text === null) return null;
              return html`
                <div
                  style="color: #ffb0a6; font-size: 12px; margin-top: 4px;"
                  data-testid=${`${PLANET_PANEL_TESTID}-defended`}
                >
                  ${text}
                </div>
              ` as unknown as JSX.Element;
            }}
            ${(): JSX.Element | null => CaptureBar()}
            ${(): JSX.Element | null => OccupationResistance()}
            ${(): JSX.Element | null => (isLocalOwner() ? BuildNew() : null)} ${BuildQueue()}
            ${GarrisonList()}
            ${(): JSX.Element | null => {
              if (!isLocalOwner()) return null;
              const p = selectedPlanet();
              if (p === null) return null;
              return html`
                <div
                  style="font-size: 11px; color: rgba(200, 220, 255, 0.55); margin-top: 2px;"
                  data-testid=${`${PLANET_PANEL_TESTID}-maintenance`}
                >
                  Garrison upkeep: ${ownedMaintenance(p)}/s
                </div>
              ` as unknown as JSX.Element;
            }}
            ${(): JSX.Element | null => (isLocalOwner() ? GarrisonActions() : null)}
            ${(): JSX.Element | null =>
              isLocalOwner()
                ? PlanetUpgrades({
                    galaxy: state.galaxy,
                    planet: selectedPlanet,
                    factionId: props.localFactionId,
                    submit: props.submit,
                  })
                : null}
          </div>
        ` as unknown as JSX.Element;
      }}
    </div>
  ` as unknown as JSX.Element;
}

// -----------------------------------------------------------------------------
// Mount
// -----------------------------------------------------------------------------

export type MountedPlanetPanel = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountPlanetPanel(root: HTMLElement, props: PlanetPanelProps): MountedPlanetPanel {
  const disposeFn = render(() => PlanetPanelView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
