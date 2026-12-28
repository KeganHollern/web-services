// Player-facing fleet panel (docs/fleets.md + docs/galaxy-commands.md).
//
// Right-side overlay that mirrors `GalaxyState` for the currently selected
// fleet (single-id click selection) or fleets (multi-id marquee selection).
// Selection lives in the UI-local `selectionStore`; the panel never mutates
// `GalaxyState` locally — every action button calls `Session.submit` via the
// `submit` prop.
//
// Why `.ts` (not `.tsx`):
//   Codebase convention — vite-plugin-solid is not installed and tsconfig
//   has no `jsx` setting. PlanetPanel.ts, HUD.ts and timeControlBar.ts
//   render Solid components via `solid-js/html` for the same reason
//   ("adding a JSX pipeline costs a Vite plugin + a tsconfig `jsx` flag",
//   HUD.ts header). The reactive primitives are identical.
//
// Variants:
//   - **Single fleet** (`selection.fleetIds.length === 1`): full layout
//     from fleets.md — header (faction badge + location + fleet id) + ship
//     list (one row per `ShipInstance` sorted by id, hp bar, xp) + action
//     buttons (Split / Split half / Merge / Transfer).
//   - **Multi-fleet marquee** (`selection.fleetIds.length > 1`): header
//     becomes "N fleets selected · M ships total"; the per-ship list
//     collapses to one row per fleet with class counts; each row has a
//     deselect button so the player can prune a broad marquee down to
//     the fleets they actually want. A single MERGE action groups
//     selected fleets by `systemId` and fires one `merge-fleets`
//     command per group of ≥2 co-located fleets (single-fleet groups
//     are ignored — no error). Split / Transfer remain single-fleet-
//     only (mid-transit / cross-system reorgs are forbidden).
//
// Header — both variants:
//   - **Cancel route** button: enabled only while at least one selected
//     fleet is in transit. Multi-fleet selection sends ONE `cancel-route`
//     command with the full list.
//
// Action buttons (single fleet only):
//   - **Split** — submits `SplitFleetCommand` with the player-multi-selected
//     `takeShipIds`. Disabled if 0 selected, all selected, or fleet not
//     docked / not owned.
//   - **Split half** — submits with the deterministic lower-id half
//     (`splitHalfTakeShipIds`).
//   - **Merge** — opens an inline picker of other docked fleets at the
//     same system owned by the same faction; multi-select; submits one
//     `MergeFleetsCommand`.
//   - **Transfer** — opens an inline picker of one other docked friendly
//     fleet at the same system; submits one `TransferShipsCommand` with
//     the player-multi-selected ship ids.
//
// The optimistic-disable predicates are the `is...Disabled` helpers from
// `@input/galaxyHandlers`.
//
// Determinism: render-side. No wall-clock reads, no `Math.random`. The
// ship-row multi-select state is UI-local and not part of `GalaxyState`.

import type { Accessor, JSX, Setter } from 'solid-js';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import {
  ACCENT,
  FONT_DISPLAY,
  headerChrome,
  HEADER_GLOW,
  panelChrome,
  PANEL_BORDER,
} from './theme';
import { audioBus } from '@audio/bus';
import { PANEL } from '@content/text/galaxy';
import { hpForClass, maintenancePerSecondFor } from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  Faction,
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';
import { transitDurationTicks } from '@galaxy/tick';
import { fleetDisplayName } from '@galaxy/fleetName';
import { getSystemName } from '@galaxy/systemRegistry';
import {
  isCancelRouteDisabled,
  isFleetReorgDisabled,
  isScuttleFleetDisabled,
  isScuttleShipsDisabled,
  multiMergeGroups,
  splitHalfTakeShipIds,
  submitCancelRoute,
  submitMergeFleets,
  submitScuttleFleet,
  submitScuttleShips,
  submitSplitFleet,
  submitTransferShips,
  type GalaxyLocalCommand,
} from '@input/galaxyHandlers';

// `multiMergeGroups` was relocated to `@input/galaxyHandlers` (so the new
// `fleetActionHotkeys` module can share it without an input→ui dependency
// edge). Re-exported here so existing importers (`FleetPanel.test.ts`) keep
// resolving it from this module.
export { multiMergeGroups };
import type { Selection } from '@galaxy/selectionStore';
import { buildSystemAdjacency } from '@galaxy/adjacency';
import { computeVisibleSystems, isFleetVisible } from '@galaxy/visibility';
import { shipClassName, shipClassShortName } from './shipNaming';
import { shipSilhouette } from './shipSilhouette';
import { sideText } from './sideText';

// galaxy-commands.md — stable test-id prefix.
export const FLEET_PANEL_TESTID = 'fleet-panel';

// Mirror PlanetPanel.REJECTION_FLASH_MS — same UX cue per
// galaxy-commands.md, same 150 ms duration. Re-exported here so consumers
// (manual smoke harness, integration tests) can pin against this constant
// directly rather than reaching across to PlanetPanel.
export const FLEET_REJECTION_FLASH_MS = 150;

// -----------------------------------------------------------------------------
// Pure helpers — exported for unit tests.
//
// Same rationale as PlanetPanel: `src/ui/**` is coverage-exempt, and Solid's
// `solid-js/web` package routes through its server build under Vitest's
// default node resolver. Render-coupled behavior stays in the Solid tree;
// the helpers below pin every shape-of-the-world decision the panel makes
// so a node-mode test can verify them without touching the DOM.
// -----------------------------------------------------------------------------

/** Per-fleet class-count summary. Used in multi-fleet header + per-fleet rows. */
export type FleetClassCounts = {
  readonly frigate: number;
  readonly cruiser: number;
  readonly destroyer: number;
  readonly total: number;
};

/**
 * Count ships by class in a single fleet. Iteration is over `fleet.ships`
 * which is already id-sorted by the determinism contract; the count is
 * order-independent so this is a stable map either way.
 */
export function countShipsByClass(fleet: Fleet): FleetClassCounts {
  let frigate = 0;
  let cruiser = 0;
  let destroyer = 0;
  for (const ship of fleet.ships) {
    if (ship.shipClass === 'frigate') frigate += 1;
    else if (ship.shipClass === 'cruiser') cruiser += 1;
    else destroyer += 1;
  }
  return { frigate, cruiser, destroyer, total: fleet.ships.length };
}

/**
 * Compact class-count label for a single fleet, e.g. `1 F · 2 C (3)`.
 * Same shape as the inline summary in the multi-fleet variant rows so
 * the Merge / Transfer picker rows read consistently with the marquee
 * fleet list. Empty classes are omitted (a frigate-only fleet renders
 * as `3 F (3)`).
 */
export function formatFleetCounts(fleet: Fleet): string {
  const counts = countShipsByClass(fleet);
  const parts: string[] = [];
  if (counts.frigate > 0) parts.push(`${counts.frigate} F`);
  if (counts.cruiser > 0) parts.push(`${counts.cruiser} C`);
  if (counts.destroyer > 0) parts.push(`${counts.destroyer} D`);
  return `${parts.join(' · ')} (${counts.total})`;
}

/**
 * Multi-fleet summary header text per galaxy-commands.md:
 *   "N fleets selected · M ships total"
 *
 * Returns null when `fleetIds.length <= 1` — the single-fleet variant
 * uses the fleets.md header instead.
 */
export function multiFleetHeaderText(
  fleetIds: readonly FleetId[],
  galaxy: GalaxyState,
): string | null {
  if (fleetIds.length <= 1) return null;
  const idSet = new Set(fleetIds);
  let presentCount = 0;
  let totalShips = 0;
  for (const fleet of galaxy.fleets) {
    if (!idSet.has(fleet.id)) continue;
    presentCount += 1;
    totalShips += fleet.ships.length;
  }
  return `${presentCount} fleets selected · ${totalShips} ships total`;
}

/**
 * Format a fleet's location for the single-fleet header per fleets.md:
 *   - docked → system display name (read from `galaxy` via `getSystemName`;
 *     falls back to the raw `systemId` for unknown systems).
 *   - in transit → "in transit: <from> → <to>, ETA <Y>s" where <from>/<to> are
 *     system display names and Y is the remaining ticks divided by SIM_TICK_HZ.
 *
 * ETA derivation: `transitDurationTicks` (galaxy/tick.ts) is the same
 * helper the sim uses to advance transits, so the displayed ETA matches
 * the integer-tick arithmetic the reducer performs (no float drift).
 *
 * `galaxy.planets` is searched for the `from` / `to` system positions;
 * if a position is missing the ETA reads "—" rather than NaN — defensive,
 * since a missing position would mean the fleet is heading nowhere
 * (reducer would already have it stuck per the `transitDurationTicks`
 * fallback to `Infinity`).
 */
export function formatFleetLocation(fleet: Fleet, galaxy: GalaxyState): string {
  if (fleet.location.kind === 'docked') {
    return getSystemName(fleet.location.systemId, galaxy);
  }
  const fromSystemId = fleet.location.fromSystemId;
  const toSystemId = fleet.location.toSystemId;
  const from = getSystemName(fromSystemId, galaxy);
  const to = getSystemName(toSystemId, galaxy);
  // Look up endpoint planet positions for ETA. Multiple planets can
  // share a `systemId`; any of them is fine — they're co-located.
  const fromPlanet = galaxy.planets.find((p) => p.systemId === fromSystemId);
  const toPlanet = galaxy.planets.find((p) => p.systemId === toSystemId);
  const duration = transitDurationTicks(fromPlanet?.position, toPlanet?.position);
  if (!Number.isFinite(duration)) {
    return `in transit: ${from} → ${to}, ETA —`;
  }
  const remaining = Math.max(0, duration - fleet.location.transitProgress);
  const seconds = remaining / SIM_TICK_HZ;
  return `in transit: ${from} → ${to}, ETA ${seconds.toFixed(1)}s`;
}

/**
 * Eligibility filter for the Merge picker (fleets.md): another docked
 * fleet at the same system owned by the same faction. Excludes the
 * source fleet itself.
 */
export function eligibleMergeTargets(source: Fleet, galaxy: GalaxyState): readonly Fleet[] {
  if (source.location.kind !== 'docked') return [];
  const systemId = source.location.systemId;
  return galaxy.fleets.filter(
    (f) =>
      f.id !== source.id &&
      f.ownerFactionId === source.ownerFactionId &&
      f.location.kind === 'docked' &&
      f.location.systemId === systemId,
  );
}

/**
 * Eligibility filter for the Transfer picker (fleets.md): another
 * docked friendly fleet at the same system. Same predicate as merge —
 * the picker UI is what differs (single-target vs. multi-target).
 */
export function eligibleTransferTargets(source: Fleet, galaxy: GalaxyState): readonly Fleet[] {
  return eligibleMergeTargets(source, galaxy);
}

// -----------------------------------------------------------------------------
// Reactive state seam
// -----------------------------------------------------------------------------

// UI-local picker / multi-select state lives on this factory rather
// than inside `FleetPanelView` so the user's ship multi-select and
// any open Merge / Transfer picker survive every sim tick. Galaxy
// state churns at 30 Hz; any reactive scope that read `selectedFleets`
// directly would re-instantiate its DOM each tick, and re-seeding the
// signals at their defaults would drop the player's picks under the
// click handler (mousedown on row A, tick, mouseup on replacement A′ —
// browser drops the synthetic `click`). Hoisting the signals out is
// the same fix shape used for PlanetPanel's `buildShipClass` /
// `buildQuantity` / `flashingButtonId`.
export type FleetPanelState = {
  readonly galaxy: Accessor<GalaxyState>;
  readonly setGalaxy: Setter<GalaxyState>;
  readonly selection: Accessor<Selection>;
  readonly setSelection: Setter<Selection>;
  readonly selectedShipIds: Accessor<ReadonlySet<ShipInstanceId>>;
  readonly setSelectedShipIds: Setter<ReadonlySet<ShipInstanceId>>;
  readonly pickerMode: Accessor<'none' | 'merge' | 'transfer'>;
  readonly setPickerMode: Setter<'none' | 'merge' | 'transfer'>;
  readonly mergeTargets: Accessor<ReadonlySet<FleetId>>;
  readonly setMergeTargets: Setter<ReadonlySet<FleetId>>;
  readonly transferTarget: Accessor<FleetId | null>;
  readonly setTransferTarget: Setter<FleetId | null>;
  readonly flashingButtonId: Accessor<string | null>;
  readonly setFlashingButtonId: Setter<string | null>;
};

export type CreateFleetPanelStateOptions = {
  readonly initialGalaxy: GalaxyState;
  readonly initialSelection?: Selection;
};

export function createFleetPanelState(opts: CreateFleetPanelStateOptions): FleetPanelState {
  const [galaxy, setGalaxy] = createSignal<GalaxyState>(opts.initialGalaxy);
  const [selection, setSelection] = createSignal<Selection>(
    opts.initialSelection ?? { kind: 'none' },
  );
  const [selectedShipIds, setSelectedShipIds] = createSignal<ReadonlySet<ShipInstanceId>>(
    new Set<ShipInstanceId>(),
  );
  const [pickerMode, setPickerMode] = createSignal<'none' | 'merge' | 'transfer'>('none');
  const [mergeTargets, setMergeTargets] = createSignal<ReadonlySet<FleetId>>(new Set<FleetId>());
  const [transferTarget, setTransferTarget] = createSignal<FleetId | null>(null);
  const [flashingButtonId, setFlashingButtonId] = createSignal<string | null>(null);
  return {
    galaxy,
    setGalaxy,
    selection,
    setSelection,
    selectedShipIds,
    setSelectedShipIds,
    pickerMode,
    setPickerMode,
    mergeTargets,
    setMergeTargets,
    transferTarget,
    setTransferTarget,
    flashingButtonId,
    setFlashingButtonId,
  };
}

// -----------------------------------------------------------------------------
// Props
// -----------------------------------------------------------------------------

export type FleetPanelProps = {
  readonly state: FleetPanelState;
  readonly localFactionId: FactionId;
  readonly onClose?: () => void;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
  // Mints a new `FleetId` for `SplitFleetCommand`. Mirror of
  // `mintOrderId` on PlanetPanelProps. Created via
  // `createFleetIdGenerator(peerPrefix)` at the host wiring site.
  readonly mintFleetId: () => FleetId;
  // Drop a single fleet id from the current multi-fleet selection.
  // Wired by the host to `selectionStore.deselectFleet`. Optional —
  // tests that don't exercise the multi-select panel can omit it.
  readonly deselectFleet?: (fleetId: FleetId) => void;
  // Test seams for the rejection flash timer (mirror of PlanetPanel).
  readonly setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutFn?: (handle: unknown) => void;
};

// -----------------------------------------------------------------------------
// Styling — mirror PlanetPanel.ts so the two right-side overlays read as
// one visual system. The fleet panel sits below the planet panel only
// when both are present; mutual-exclusion of selection (galaxy-commands.md)
// means at most one is visible at a time in v1.
// -----------------------------------------------------------------------------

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
// Composite style for the inline Merge / Transfer picker container.
// Defined as a JS constant rather than inlined into a quoted attribute
// (`style="${SECTION_STYLE}; padding: 8px; ..."`) because solid-js/html
// mis-parses quoted attribute values with interpolations — adjacent
// attributes slide off-by-one and event handlers end up bound to
// strings, so `onClick=${onCancelPicker}` fires as a non-function and
// throws `handler.call is not a function`.
const PICKER_CONTAINER_STYLE = [
  SECTION_STYLE,
  'padding: 8px',
  `border: ${PANEL_BORDER}`,
  'border-radius: 4px',
].join('; ');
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

const SHIP_ROW_SELECTED_STYLE = 'background: rgba(120, 160, 220, 0.2); border-radius: 3px;';

const HP_BAR_OUTER_STYLE = [
  'flex: 1',
  'height: 6px',
  'background: rgba(40, 50, 70, 0.7)',
  'border-radius: 3px',
  'overflow: hidden',
].join('; ');

const BUTTON_BASE = [
  'padding: 4px 10px',
  'font-size: 12px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.85)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 4px',
  'white-space: nowrap',
  'cursor: pointer',
];

const BUTTON_DISABLED_EXTRA = ['opacity: 0.5', 'cursor: not-allowed'];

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

// Small × button used on each multi-select fleet row. Visually distinct
// from the action buttons (no border, tighter padding) so it reads as a
// row-affordance, not a primary action.
const DESELECT_BUTTON_STYLE = [
  'padding: 0 6px',
  'font-size: 14px',
  'line-height: 1',
  'font-family: inherit',
  'color: rgba(200, 220, 255, 0.7)',
  'background: transparent',
  'border: 1px solid rgba(120, 160, 220, 0.25)',
  'border-radius: 3px',
  'cursor: pointer',
  'flex-shrink: 0',
].join('; ');

// -----------------------------------------------------------------------------
// View
// -----------------------------------------------------------------------------

function FleetPanelView(props: FleetPanelProps): JSX.Element {
  const { state } = props;

  // Reactive — selected fleets in id-sorted order. Filters out ids that
  // disappeared mid-tick (the reconciler in galaxy/reconcileSelection
  // owns the canonical fix-up; this filter is a defensive belt-and-
  // suspenders for the render path).
  const selectedFleets = createMemo<readonly Fleet[]>(() => {
    const sel = state.selection();
    if (sel.kind !== 'fleet') return [];
    const idSet = new Set(sel.fleetIds);
    const fleets = state
      .galaxy()
      .fleets.filter((f) => idSet.has(f.id))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return fleets;
  });

  const selectedFleetIds = createMemo<readonly FleetId[]>(() => selectedFleets().map((f) => f.id));

  const isMulti = createMemo<boolean>(() => selectedFleets().length > 1);
  const isSingle = createMemo<boolean>(() => selectedFleets().length === 1);

  // Boolean memo for the outer body branch (empty ↔ multi ↔ single).
  // Reading `selectedFleets()` directly there would re-fire the outer
  // reactive arrow on every sim tick — the memo returns a fresh array
  // even when the underlying fleet set is unchanged, so the body
  // subtree would be torn down and recreated 30×/s. That's the root
  // cause of the "Split / Transfer buttons stay disabled after the
  // user clicks ships" bug: the ship-row DOM is swapped between
  // mousedown and mouseup, and the browser drops the synthetic click.
  // A boolean memo only emits on the false ↔ true transition, so
  // during a steady selection the body's DOM identity is stable.
  const fleetSelected = createMemo<boolean>(() => selectedFleets().length > 0);

  // Fog of war (presentation-only, see `galaxy/visibility.ts`). A selected
  // enemy fleet that has moved outside the local faction's sensor range loses
  // its map icon; its detail panel likewise blanks to "Contact lost" rather
  // than leaking stale ship counts. Own fleets are always visible. Boolean memo
  // so the outer body arrow only re-fires on the false↔true transition — same
  // stability contract as `fleetSelected` (reading galaxy directly there would
  // tear the body down 30×/s).
  const visibleSystems = createMemo<ReadonlySet<string>>(() => {
    const galaxy = state.galaxy();
    return computeVisibleSystems(
      galaxy,
      props.localFactionId,
      buildSystemAdjacency(galaxy.hyperlanes),
    );
  });
  const selectionFogged = createMemo<boolean>(() => {
    const fleets = selectedFleets();
    if (fleets.length === 0) return false;
    const vis = visibleSystems();
    return fleets.every((f) => !isFleetVisible(f, props.localFactionId, vis));
  });

  const ownerFaction = createMemo<Faction | null>(() => {
    const fleets = selectedFleets();
    if (fleets.length === 0) return null;
    const ownerId = fleets[0]!.ownerFactionId;
    return state.galaxy().factions.find((f) => f.id === ownerId) ?? null;
  });

  // Per-ship multi-select state for Split / Transfer: a click on a row
  // toggles it.
  //
  // Lives on `FleetPanelState` (not a body-local `createSignal`) so the
  // user's pick outlives any reactive re-execution of the body — a sim
  // tick that bumps `galaxy` cannot drop the selection out from under
  // the click handler. See the same hoist in PlanetPanel.
  const selectedShipIds = state.selectedShipIds;
  const setSelectedShipIds = state.setSelectedShipIds;
  const toggleShip = (id: ShipInstanceId): void => {
    const current = selectedShipIds();
    const next = new Set<ShipInstanceId>(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedShipIds(next);
  };
  const clearShipSelection = (): void => {
    setSelectedShipIds(new Set<ShipInstanceId>());
  };

  // Fleet panel visibility transition. Mirrors PlanetPanel's
  // panelVisiblePrev edge-detector. The panel mounts hidden ("No fleet
  // selected") until a fleet selection comes in.
  let panelVisiblePrev = false;
  createEffect(() => {
    const visible = selectedFleets().length > 0;
    if (visible === panelVisiblePrev) return;
    panelVisiblePrev = visible;
    if (visible) audioBus.emit('ui.panel.open', { panelId: FLEET_PANEL_TESTID });
    else audioBus.emit('ui.panel.close', { panelId: FLEET_PANEL_TESTID });
  });

  // Picker open-state for Merge / Transfer. Mutually exclusive — opening
  // one closes the other so the inline section doesn't grow unbounded.
  // On `FleetPanelState` so the open picker survives sim ticks (same
  // rationale as `selectedShipIds`).
  const pickerMode = state.pickerMode;
  const setPickerMode = state.setPickerMode;
  // Picker open / close transitions. Treated as nested panels. The
  // picker mode signal goes none → merge → none and none → transfer →
  // none; the effect fires open / close events on each transition
  // through the 'none' boundary.
  let pickerModePrev: 'none' | 'merge' | 'transfer' = 'none';
  createEffect(() => {
    const next = pickerMode();
    if (next === pickerModePrev) return;
    if (pickerModePrev !== 'none') {
      audioBus.emit('ui.panel.close', {
        panelId: `${FLEET_PANEL_TESTID}-${pickerModePrev}-picker`,
      });
    }
    if (next !== 'none') {
      audioBus.emit('ui.panel.open', {
        panelId: `${FLEET_PANEL_TESTID}-${next}-picker`,
      });
    }
    pickerModePrev = next;
  });
  // Multi-target set for the Merge picker (the v1 picker is a list of
  // checkboxes; clicking each adds it to the merge set). On
  // `FleetPanelState` so the in-progress pick survives sim ticks.
  const mergeTargets = state.mergeTargets;
  const setMergeTargets = state.setMergeTargets;
  const toggleMergeTarget = (id: FleetId): void => {
    const next = new Set<FleetId>(mergeTargets());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setMergeTargets(next);
  };
  // Single-target for the Transfer picker. On `FleetPanelState`.
  const transferTarget = state.transferTarget;
  const setTransferTarget = state.setTransferTarget;

  // Rejection flash (galaxy-commands.md). Same pattern as PlanetPanel. On
  // `FleetPanelState` so a flash that's still animating when a sim tick
  // fires isn't reset to null by a body re-execution.
  const flashingButtonId = state.flashingButtonId;
  const setFlashingButtonId = state.setFlashingButtonId;
  let flashTimeoutHandle: unknown = null;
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
    }, FLEET_REJECTION_FLASH_MS);
  }
  const isFlashing = (id: string): boolean => flashingButtonId() === id;

  // ---- Cancel route ---------------------------------------------------------
  const cancelRouteDisabled = (): boolean =>
    isCancelRouteDisabled({
      fleetIds: selectedFleetIds(),
      galaxy: state.galaxy(),
      localFactionId: props.localFactionId,
    });

  // Sibling button / error emits. One chime per click, never both. See
  // PlanetPanel.ts for the same paired pattern.
  function emitButton(): void {
    audioBus.emit('ui.button', {});
  }
  function emitError(reason: string): void {
    audioBus.emit('ui.error', { reason });
  }

  function onCancelRouteClick(): void {
    if (cancelRouteDisabled()) {
      flashRejection('cancel-route');
      emitError('cancel-route-rejected');
      return;
    }
    submitCancelRoute({
      fleetIds: selectedFleetIds(),
      galaxy: state.galaxy(),
      localFactionId: props.localFactionId,
      submit: props.submit,
    });
    emitButton();
  }

  // ---- Reorg disabled (single-fleet only) ----------------------------------
  const singleFleet = createMemo<Fleet | null>(() => {
    const fleets = selectedFleets();
    return fleets.length === 1 ? fleets[0]! : null;
  });

  // Structural signature of the single-fleet ship list. The reducer
  // publishes a new GalaxyState each tick, so `singleFleet()` may emit
  // a fresh `Fleet` reference even when the ship membership is
  // unchanged. Memoizing on a cheap `id|id|…` string lets the row
  // list only rebuild when the *shape* of the ship set changes (split,
  // merge, transfer arrival, ship loss). Per-ship hp / xp animate via
  // narrow accessors inside each row. Mirrors PlanetPanel's
  // `queueShape` memo.
  const shipListShape = createMemo<string>(() => {
    const fleet = singleFleet();
    if (fleet === null) return '';
    let sig = `${fleet.id}|`;
    for (const ship of fleet.ships) sig += `${ship.id}|`;
    return sig;
  });

  // Structural signatures for the Merge / Transfer pickers. The picker
  // body reads `eligibleMergeTargets(fleet, state.galaxy())` which
  // pulls a fresh array off `state.galaxy()` each tick — without a
  // structural gate the checkbox / radio rows would tear down 30×/s,
  // same click-drop bug as the ship list. Eligibility is `(source
  // fleet's system) ∩ (docked friendly fleets)`, so the relevant shape
  // is just the sorted target-id list.
  const mergePickerShape = createMemo<string>(() => {
    const fleet = singleFleet();
    if (fleet === null) return '';
    let sig = `${fleet.id}|`;
    for (const t of eligibleMergeTargets(fleet, state.galaxy())) {
      sig += `${t.id}|`;
    }
    return sig;
  });
  const transferPickerShape = createMemo<string>(() => {
    const fleet = singleFleet();
    if (fleet === null) return '';
    let sig = `${fleet.id}|`;
    for (const t of eligibleTransferTargets(fleet, state.galaxy())) {
      sig += `${t.id}|`;
    }
    return sig;
  });

  // Reset hoisted UI signals when the selected-fleet *identity* changes
  // (player clicks a different fleet, or the reconciler drops a fleet).
  // Compare a sorted-id signature so per-tick `Selection` no-op churn
  // doesn't fire — the user's ship multi-select stays put across every
  // sim tick while the same fleet is selected. Mirrors the PlanetPanel
  // reset effect that compares planet ids only.
  let lastFleetSig = '';
  createEffect(() => {
    const sel = state.selection();
    const ids =
      sel.kind === 'fleet' ? [...sel.fleetIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : [];
    const sig = ids.join(',');
    if (sig === lastFleetSig) return;
    lastFleetSig = sig;
    setSelectedShipIds(new Set<ShipInstanceId>());
    setPickerMode('none');
    setMergeTargets(new Set<FleetId>());
    setTransferTarget(null);
    setFlashingButtonId(null);
  });

  const reorgDisabled = (): boolean => {
    const fleet = singleFleet();
    if (fleet === null) return true;
    return isFleetReorgDisabled(fleet, props.localFactionId);
  };

  const splitDisabled = (): boolean => {
    if (reorgDisabled()) return true;
    const fleet = singleFleet();
    if (fleet === null) return true;
    const sel = selectedShipIds();
    if (sel.size === 0) return true;
    if (sel.size === fleet.ships.length) return true;
    return false;
  };
  const splitHalfDisabled = (): boolean => {
    if (reorgDisabled()) return true;
    const fleet = singleFleet();
    if (fleet === null) return true;
    return fleet.ships.length < 2;
  };
  const mergeButtonDisabled = (): boolean => {
    if (reorgDisabled()) return true;
    const fleet = singleFleet();
    if (fleet === null) return true;
    return eligibleMergeTargets(fleet, state.galaxy()).length === 0;
  };
  const transferButtonDisabled = (): boolean => {
    if (reorgDisabled()) return true;
    const fleet = singleFleet();
    if (fleet === null) return true;
    if (eligibleTransferTargets(fleet, state.galaxy()).length === 0) return true;
    // Transfer requires the player to pre-select the ships to send,
    // same shape as Split (the picker then asks for the *target*
    // fleet). Without this gate the button opens an empty Confirm
    // step that immediately rejects.
    if (selectedShipIds().size === 0) return true;
    return false;
  };

  // ---- Reorg submit ---------------------------------------------------------
  function onSplitClick(): void {
    if (splitDisabled()) {
      flashRejection('split');
      emitError('split-rejected');
      return;
    }
    const fleet = singleFleet();
    if (fleet === null) return;
    const takeShipIds = [...selectedShipIds()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    submitSplitFleet({
      fleetId: fleet.id,
      takeShipIds,
      newFleetId: props.mintFleetId(),
      submit: props.submit,
    });
    clearShipSelection();
    emitButton();
  }
  function onSplitHalfClick(): void {
    if (splitHalfDisabled()) {
      flashRejection('split-half');
      emitError('split-half-rejected');
      return;
    }
    const fleet = singleFleet();
    if (fleet === null) return;
    submitSplitFleet({
      fleetId: fleet.id,
      takeShipIds: splitHalfTakeShipIds(fleet),
      newFleetId: props.mintFleetId(),
      submit: props.submit,
    });
    clearShipSelection();
    emitButton();
  }
  function onOpenMergePicker(): void {
    if (mergeButtonDisabled()) {
      flashRejection('merge');
      emitError('merge-rejected');
      return;
    }
    setMergeTargets(new Set<FleetId>());
    setPickerMode('merge');
    emitButton();
  }
  function onCommitMerge(): void {
    const fleet = singleFleet();
    if (fleet === null) return;
    const targets = mergeTargets();
    if (targets.size === 0) {
      flashRejection('merge-commit');
      emitError('merge-commit-rejected');
      return;
    }
    submitMergeFleets({
      fleetIds: [fleet.id, ...targets],
      submit: props.submit,
    });
    setMergeTargets(new Set<FleetId>());
    setPickerMode('none');
    emitButton();
  }
  function onOpenTransferPicker(): void {
    if (transferButtonDisabled()) {
      flashRejection('transfer');
      emitError('transfer-rejected');
      return;
    }
    setTransferTarget(null);
    setPickerMode('transfer');
    emitButton();
  }
  function onCommitTransfer(): void {
    const fleet = singleFleet();
    if (fleet === null) return;
    const target = transferTarget();
    const ships = selectedShipIds();
    if (target === null || ships.size === 0) {
      flashRejection('transfer-commit');
      emitError('transfer-commit-rejected');
      return;
    }
    const sortedShipIds = [...ships].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    submitTransferShips({
      fromFleetId: fleet.id,
      toFleetId: target,
      shipIds: sortedShipIds,
      submit: props.submit,
    });
    setTransferTarget(null);
    setPickerMode('none');
    clearShipSelection();
    emitButton();
  }
  function onCancelPicker(): void {
    setMergeTargets(new Set<FleetId>());
    setTransferTarget(null);
    setPickerMode('none');
    emitButton();
  }

  // ---- Scuttle --------------------------------------------------------------
  // Whole-fleet scuttle: owner-only, no docked requirement. The button
  // sits in the single-fleet body so it shares the same single-fleet
  // gate as the rest of the action buttons; scuttling N>1 fleets at
  // once is out of scope for v1.
  const scuttleFleetDisabled = (): boolean => {
    const fleet = singleFleet();
    if (fleet === null) return true;
    return isScuttleFleetDisabled(fleet, props.localFactionId);
  };
  // Selected-ships scuttle: owner-only AND requires ≥1 ship selected.
  // No docked requirement — mirror of whole-fleet scuttle.
  const scuttleShipsDisabledMemo = (): boolean => {
    const fleet = singleFleet();
    if (fleet === null) return true;
    return isScuttleShipsDisabled({
      fleet,
      localFactionId: props.localFactionId,
      selectedShipCount: selectedShipIds().size,
    });
  };
  function onScuttleFleetClick(): void {
    if (scuttleFleetDisabled()) {
      flashRejection('scuttle-fleet');
      emitError('scuttle-fleet-rejected');
      return;
    }
    const fleet = singleFleet();
    if (fleet === null) return;
    submitScuttleFleet({ fleetId: fleet.id, submit: props.submit });
    clearShipSelection();
    emitButton();
  }
  function onScuttleShipsClick(): void {
    if (scuttleShipsDisabledMemo()) {
      flashRejection('scuttle-ships');
      emitError('scuttle-ships-rejected');
      return;
    }
    const fleet = singleFleet();
    if (fleet === null) return;
    submitScuttleShips({
      fleetId: fleet.id,
      shipIds: [...selectedShipIds()],
      submit: props.submit,
    });
    clearShipSelection();
    emitButton();
  }

  // -------------------------------------------------------------------------
  // Subviews
  // -------------------------------------------------------------------------

  const Header = (): JSX.Element =>
    html`
      <div data-testid=${`${FLEET_PANEL_TESTID}-header`}>
        ${props.onClose
          ? html`<button
              type="button"
              aria-label="Close fleet panel"
              data-testid="fleet-panel-close"
              style="float: right; margin: -3px -3px 3px 8px; padding: 4px 7px; border: 1px solid rgba(95,230,255,0.3); border-radius: 4px; color: #a8cbe0; background: transparent; cursor: pointer;"
              onClick=${props.onClose}
            >
              ×
            </button>`
          : null}
        <div style=${TITLE_STYLE}>
          ${(): string => {
            if (isMulti()) {
              return multiFleetHeaderText(selectedFleetIds(), state.galaxy()) ?? '';
            }
            const fleet = singleFleet();
            if (fleet === null) return '';
            return fleetDisplayName(fleet.id, fleet.ownerFactionId);
          }}
        </div>
        <div style=${SUBTITLE_ROW_STYLE}>
          ${(): JSX.Element | null => {
            const owner = ownerFaction();
            if (owner === null) return null;
            return html`
              <span
                style=${`${FACTION_BADGE_STYLE_BASE}; background: ${owner.color};`}
                data-testid=${`${FLEET_PANEL_TESTID}-owner-badge`}
              ></span>
              <span data-testid=${`${FLEET_PANEL_TESTID}-owner-label`}>
                ${sideText(owner.id).title}
              </span>
            ` as unknown as JSX.Element;
          }}
          ${(): JSX.Element | null => {
            if (!isSingle()) return null;
            const fleet = singleFleet();
            if (fleet === null) return null;
            return html`
              <span
                style="margin-left: auto; color: rgba(200, 220, 255, 0.7);"
                data-testid=${`${FLEET_PANEL_TESTID}-location`}
              >
                ${formatFleetLocation(fleet, state.galaxy())}
              </span>
            ` as unknown as JSX.Element;
          }}
        </div>
        <div style=${`${ROW_STYLE}; margin-top: 6px;`}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-cancel-route-button`}
            disabled=${cancelRouteDisabled}
            title=${(): string => (cancelRouteDisabled() ? 'No selected fleet is in transit' : '')}
            style=${(): string => buttonStyle(cancelRouteDisabled(), isFlashing('cancel-route'))}
            onClick=${onCancelRouteClick}
          >
            Cancel route
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  // Single-fleet ship list — fleets.md. Rows are click-toggle
  // multi-select for Split / Transfer.
  //
  // Rows are only rebuilt when `shipListShape` changes (membership
  // shift), so per-tick hp / xp updates flow through narrow accessors
  // that re-resolve the live ship out of `singleFleet()`. Snapshot
  // bindings (the previous shape, before the click-drop fix) would
  // have left the hp bar frozen between membership changes.
  function shipRow(ship: ShipInstance): JSX.Element {
    const max = hpForClass(ship.shipClass);
    const liveShip = (): ShipInstance => {
      const fleet = singleFleet();
      return fleet?.ships.find((s) => s.id === ship.id) ?? ship;
    };
    const hpPct = (): string => {
      const s = liveShip();
      const ratio = Math.max(0, Math.min(1, s.hp.current / Math.max(1, max)));
      return (ratio * 1e2).toFixed(1) + '%';
    };
    const xpLive = (): number => liveShip().xp;
    const selected = (): boolean => selectedShipIds().has(ship.id);
    return html`
      <div
        style=${(): string =>
          `${ROW_STYLE}; cursor: pointer; ${selected() ? SHIP_ROW_SELECTED_STYLE : ''}`}
        data-testid=${`${FLEET_PANEL_TESTID}-ship-row`}
        data-ship-id=${ship.id}
        data-selected=${(): string => (selected() ? 'true' : 'false')}
        role="checkbox"
        aria-checked=${selected}
        aria-label=${shipClassName(ship.shipClass, singleFleet()?.ownerFactionId ?? null)}
        tabindex="0"
        onKeyDown=${(event: KeyboardEvent): void => {
          if (event.key !== ' ' && event.key !== 'Enter') return;
          event.preventDefault();
          event.stopPropagation();
          toggleShip(ship.id);
        }}
        onClick=${(): void => toggleShip(ship.id)}
      >
        ${shipSilhouette(ship.shipClass, singleFleet()?.ownerFactionId)}
        <span
          style="flex-shrink: 0; min-width: 70px;"
          title=${shipClassName(ship.shipClass, singleFleet()?.ownerFactionId ?? null)}
        >
          ${shipClassShortName(ship.shipClass, singleFleet()?.ownerFactionId ?? null)}
        </span>
        <div style=${HP_BAR_OUTER_STYLE}>
          <div
            style=${(): string =>
              'width: ' + hpPct() + '; height: 100%; background: rgba(120, 200, 140, 0.8);'}
          ></div>
        </div>
        <span
          style="flex-shrink: 0; color: rgba(200, 220, 255, 0.7); min-width: 40px; text-align: right;"
        >
          xp ${xpLive}
        </span>
      </div>
    ` as unknown as JSX.Element;
  }

  // Per-second maintenance for the selected fleets (local-owned only — an
  // enemy fleet's costs are their problem and their intel). Surfaced in the
  // Ships header so the ongoing cost of a fleet is visible where its ships
  // are listed, mirroring PlanetPanel's "Garrison upkeep" line.
  const selectedUpkeep = (): number => {
    let upkeep = 0;
    for (const f of selectedFleets()) {
      if (f.ownerFactionId !== props.localFactionId) continue;
      for (const s of f.ships) upkeep += maintenancePerSecondFor(s.shipClass);
    }
    return upkeep;
  };

  const ShipList = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE}>
        <div style=${`${SECTION_HEADER_STYLE}; display: flex; justify-content: space-between;`}>
          <span>Ships</span>
          ${(): JSX.Element | null => {
            const upkeep = selectedUpkeep();
            if (upkeep <= 0) return null;
            return html`<span
              data-testid=${`${FLEET_PANEL_TESTID}-upkeep`}
              style="color: rgba(255, 112, 102, 0.85); text-transform: none; letter-spacing: 0;"
              title="Upkeep per second"
            >
              upkeep −${upkeep}/s
            </span>` as unknown as JSX.Element;
          }}
        </div>
        ${(): JSX.Element => {
          // Track only the structural memo; read the live fleet
          // non-reactively so a tick that only bumps the GalaxyState
          // reference (without changing ship membership) doesn't
          // re-instantiate the row DOM — the row click handler stays
          // bound to the same node across mousedown / mouseup so the
          // browser fires the synthetic `click`.
          shipListShape();
          const fleet = untrack(() => singleFleet());
          if (fleet === null) {
            return html`
              <div
                style="color: rgba(200, 220, 255, 0.5); font-style: italic;"
                data-testid=${`${FLEET_PANEL_TESTID}-ships-empty`}
              >
                ${PANEL.noShipsLeft}
              </div>
            ` as unknown as JSX.Element;
          }
          const sorted = [...fleet.ships].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          // Wrap in a transparent div — solid-js/html's parser fails on
          // templates that contain only an interpolation (no top-level
          // element).
          return html`
            <div data-testid=${`${FLEET_PANEL_TESTID}-ships-list`}>
              ${sorted.map((ship) => shipRow(ship))}
            </div>
          ` as unknown as JSX.Element;
        }}
      </div>
    ` as unknown as JSX.Element;

  // Structural signature of the multi-fleet list. Same rationale as
  // `shipListShape`: `selectedFleets()` returns a fresh array every
  // sim tick (filter+sort over `state.galaxy().fleets`), so an inner
  // reactive arrow that reads it directly would rebuild the row DOM
  // 30×/s — dropping the deselect-X click between mousedown and
  // mouseup the same way the ship rows used to drop their clicks.
  // The sig is the sorted-fleet-id list; per-fleet display data
  // (class counts) is read via a narrow accessor below so a tick
  // that only mutates ship membership inside a selected fleet still
  // updates the row's count text.
  const fleetListShape = createMemo<string>(() => {
    let sig = '';
    for (const f of selectedFleets()) sig += `${f.id}|`;
    return sig;
  });

  // Multi-fleet per-fleet rows — with several fleets selected, the ship
  // list becomes one row per fleet. Each row carries a deselect (×)
  // button so the player can prune a broad marquee down to the fleets
  // they actually want without clearing the whole selection.
  //
  // `fleet` here is the snapshot from `selectedFleets()` at the time
  // the row was instantiated. Per-tick churn flows through the
  // `liveCounts` accessor (mirror of `liveShip` in `shipRow`) so a
  // mid-tick ship loss / merge inflight reflects in the row text
  // without tearing the row's button down.
  function fleetSummaryRow(fleet: Fleet): JSX.Element {
    const liveCounts = (): string => {
      const live = state.galaxy().fleets.find((f) => f.id === fleet.id) ?? fleet;
      return formatFleetCounts(live);
    };
    return html`
      <div
        style=${ROW_STYLE}
        data-testid=${`${FLEET_PANEL_TESTID}-fleet-row`}
        data-fleet-id=${fleet.id}
      >
        <span style="flex: 1;">${fleetDisplayName(fleet.id, fleet.ownerFactionId)}</span>
        <span style="color: rgba(200, 220, 255, 0.7);"> ${liveCounts} </span>
        <button
          type="button"
          aria-label=${`Deselect fleet ${fleet.id}`}
          title="Deselect this fleet"
          data-testid=${`${FLEET_PANEL_TESTID}-deselect-fleet-button`}
          data-fleet-id=${fleet.id}
          style=${DESELECT_BUTTON_STYLE}
          onClick=${(): void => {
            props.deselectFleet?.(fleet.id);
            emitButton();
          }}
        >
          ×
        </button>
      </div>
    ` as unknown as JSX.Element;
  }

  const FleetList = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>Fleets</div>
        ${(): JSX.Element => {
          // Track only the structural memo; read the live fleet list
          // non-reactively so per-tick galaxy churn doesn't re-instantiate
          // the row DOM (and the × button under the player's cursor).
          fleetListShape();
          const fleets = untrack(() => selectedFleets());
          // Wrap in transparent div — solid-js/html parser limitation.
          return html`
            <div data-testid=${`${FLEET_PANEL_TESTID}-fleet-list`}>
              ${fleets.map((fleet) => fleetSummaryRow(fleet))}
            </div>
          ` as unknown as JSX.Element;
        }}
      </div>
    ` as unknown as JSX.Element;

  // Multi-select MERGE: group selected fleets by systemId, fire one
  // merge-fleets command per ≥2-fleet group. Single-fleet groups are
  // ignored (no error). Disabled state when no group qualifies (e.g.
  // every selected fleet is alone at its system, or all are in
  // transit).
  const multiMergeGroupsMemo = createMemo(() => multiMergeGroups(selectedFleets()));
  const multiMergeDisabled = (): boolean => multiMergeGroupsMemo().length === 0;
  function onMultiMergeClick(): void {
    if (multiMergeDisabled()) {
      flashRejection('multi-merge');
      emitError('multi-merge-rejected');
      return;
    }
    for (const group of multiMergeGroupsMemo()) {
      submitMergeFleets({
        fleetIds: group.fleetIds,
        submit: props.submit,
      });
    }
    emitButton();
  }
  const MultiActions = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE} data-testid=${`${FLEET_PANEL_TESTID}-multi-actions`}>
        <div style=${SECTION_HEADER_STYLE}>Actions</div>
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-multi-merge-button`}
            disabled=${multiMergeDisabled}
            title=${(): string =>
              multiMergeDisabled()
                ? 'No two selected fleets are at the same world'
                : 'Merge co-located selected fleets'}
            style=${(): string => buttonStyle(multiMergeDisabled(), isFlashing('multi-merge'))}
            onClick=${onMultiMergeClick}
          >
            Merge
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  // Action buttons — single-fleet only.
  const Actions = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE} data-testid=${`${FLEET_PANEL_TESTID}-actions`}>
        <div style=${SECTION_HEADER_STYLE}>Actions</div>
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-split-button`}
            disabled=${splitDisabled}
            title=${(): string =>
              splitDisabled()
                ? reorgDisabled()
                  ? 'Fleet must be docked to reorganize'
                  : 'Select 1+ ships (and not all of them) to split'
                : ''}
            style=${(): string => buttonStyle(splitDisabled(), isFlashing('split'))}
            onClick=${onSplitClick}
          >
            Split
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-split-half-button`}
            disabled=${splitHalfDisabled}
            title=${(): string =>
              splitHalfDisabled()
                ? reorgDisabled()
                  ? 'Fleet must be docked to reorganize'
                  : 'Need at least 2 ships to split-half'
                : ''}
            style=${(): string => buttonStyle(splitHalfDisabled(), isFlashing('split-half'))}
            onClick=${onSplitHalfClick}
          >
            Split half
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-merge-button`}
            disabled=${mergeButtonDisabled}
            title=${(): string =>
              mergeButtonDisabled()
                ? reorgDisabled()
                  ? 'Fleet must be docked to reorganize'
                  : 'No other fleet of yours at this world to merge with'
                : ''}
            style=${(): string => buttonStyle(mergeButtonDisabled(), isFlashing('merge'))}
            onClick=${onOpenMergePicker}
          >
            Merge
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-transfer-button`}
            disabled=${transferButtonDisabled}
            title=${(): string => {
              if (!transferButtonDisabled()) return '';
              if (reorgDisabled()) return 'Fleet must be docked to reorganize';
              const fleet = singleFleet();
              if (fleet !== null && eligibleTransferTargets(fleet, state.galaxy()).length === 0) {
                return 'No other fleet of yours at this world to transfer to';
              }
              return 'Select 1+ ships to transfer';
            }}
            style=${(): string => buttonStyle(transferButtonDisabled(), isFlashing('transfer'))}
            onClick=${onOpenTransferPicker}
          >
            Transfer
          </button>
        </div>
        ${(): JSX.Element | null => {
          if (pickerMode() === 'merge') return MergePicker();
          if (pickerMode() === 'transfer') return TransferPicker();
          return null;
        }}
      </div>
    ` as unknown as JSX.Element;

  // Scuttle section — separate from Actions so it isn't gated by the
  // docked-only reorg disable. Whole-fleet scuttle ships even in
  // transit; per-ship scuttle requires only a non-empty ship
  // multi-select. Section sits at the bottom of the body so the
  // destructive controls don't crowd the routing / reorg buttons.
  const Scuttle = (): JSX.Element =>
    html`
      <div style=${SECTION_STYLE} data-testid=${`${FLEET_PANEL_TESTID}-scuttle`}>
        <div style=${SECTION_HEADER_STYLE}>Scuttle</div>
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-scuttle-fleet-button`}
            disabled=${scuttleFleetDisabled}
            title=${(): string =>
              scuttleFleetDisabled() ? 'You do not own this fleet' : 'Destroy the entire fleet'}
            style=${(): string => buttonStyle(scuttleFleetDisabled(), isFlashing('scuttle-fleet'))}
            onClick=${onScuttleFleetClick}
          >
            Scuttle fleet
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-scuttle-ships-button`}
            disabled=${scuttleShipsDisabledMemo}
            title=${(): string =>
              scuttleShipsDisabledMemo()
                ? 'Select 1+ ships to scuttle'
                : 'Destroy the selected ships'}
            style=${(): string =>
              buttonStyle(scuttleShipsDisabledMemo(), isFlashing('scuttle-ships'))}
            onClick=${onScuttleShipsClick}
          >
            Scuttle selected
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  const MergePicker = (): JSX.Element =>
    html`
      <div style=${PICKER_CONTAINER_STYLE} data-testid=${`${FLEET_PANEL_TESTID}-merge-picker`}>
        <div style=${SECTION_HEADER_STYLE}>Merge into</div>
        ${(): JSX.Element => {
          // Track only the structural memo (sorted target ids) so the
          // checkbox rows don't tear down on per-tick galaxy churn —
          // otherwise the user's checkbox click is dropped mid-tick
          // the same way the ship rows were before the shipListShape
          // gate. Live ship counts inside each row are read via a
          // narrow accessor below.
          mergePickerShape();
          const fleet = untrack(() => singleFleet());
          if (fleet === null) {
            return html`
              <div data-testid=${`${FLEET_PANEL_TESTID}-merge-target-list`}></div>
            ` as unknown as JSX.Element;
          }
          const targets = untrack(() => eligibleMergeTargets(fleet, state.galaxy()));
          // Wrap in a transparent div — solid-js/html's parser fails on
          // templates that contain only an interpolation (see ShipList /
          // FleetList for the same workaround).
          return html`
            <div data-testid=${`${FLEET_PANEL_TESTID}-merge-target-list`}>
              ${targets.map((t) => {
                const checked = (): boolean => mergeTargets().has(t.id);
                // Live ship composition — read off `state.galaxy()` each
                // call so a battle-driven loss while the picker is open
                // is reflected immediately. Falls back to the captured
                // `t` snapshot if the fleet has been dissolved out from
                // under us.
                const liveSummary = (): string => {
                  const live = state.galaxy().fleets.find((f) => f.id === t.id) ?? t;
                  return formatFleetCounts(live);
                };
                return html`
                  <div
                    style=${ROW_STYLE}
                    data-testid=${`${FLEET_PANEL_TESTID}-merge-target-row`}
                    data-fleet-id=${t.id}
                  >
                    <input
                      type="checkbox"
                      checked=${checked}
                      onChange=${(): void => toggleMergeTarget(t.id)}
                    />
                    <span style="flex: 1;">${fleetDisplayName(t.id, t.ownerFactionId)}</span>
                    <span style="color: rgba(200, 220, 255, 0.7);"> ${liveSummary} </span>
                  </div>
                `;
              })}
            </div>
          ` as unknown as JSX.Element;
        }}
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-merge-commit-button`}
            style=${(): string =>
              buttonStyle(mergeTargets().size === 0, isFlashing('merge-commit'))}
            disabled=${(): boolean => mergeTargets().size === 0}
            onClick=${onCommitMerge}
          >
            Confirm merge
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-merge-cancel-button`}
            style=${buttonStyle(false, false)}
            onClick=${onCancelPicker}
          >
            Cancel
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  const TransferPicker = (): JSX.Element =>
    html`
      <div style=${PICKER_CONTAINER_STYLE} data-testid=${`${FLEET_PANEL_TESTID}-transfer-picker`}>
        <div style=${SECTION_HEADER_STYLE}>Transfer to</div>
        ${(): JSX.Element => {
          // Same gating as the merge picker — `transferPickerShape` is
          // the sorted-target-id signature, so the radio rows stay
          // mounted across sim ticks and the user's radio click isn't
          // dropped between mousedown and mouseup.
          transferPickerShape();
          const fleet = untrack(() => singleFleet());
          if (fleet === null) {
            return html`
              <div data-testid=${`${FLEET_PANEL_TESTID}-transfer-target-list`}></div>
            ` as unknown as JSX.Element;
          }
          const targets = untrack(() => eligibleTransferTargets(fleet, state.galaxy()));
          // Wrap in a transparent div — solid-js/html's parser fails on
          // templates that contain only an interpolation (see ShipList /
          // FleetList for the same workaround).
          return html`
            <div data-testid=${`${FLEET_PANEL_TESTID}-transfer-target-list`}>
              ${targets.map((t) => {
                const chosen = (): boolean => transferTarget() === t.id;
                const liveSummary = (): string => {
                  const live = state.galaxy().fleets.find((f) => f.id === t.id) ?? t;
                  return formatFleetCounts(live);
                };
                return html`
                  <div
                    style=${ROW_STYLE}
                    data-testid=${`${FLEET_PANEL_TESTID}-transfer-target-row`}
                    data-fleet-id=${t.id}
                  >
                    <input
                      type="radio"
                      name="fleet-panel-transfer-target"
                      checked=${chosen}
                      onChange=${(): void => {
                        setTransferTarget(t.id);
                      }}
                    />
                    <span style="flex: 1;">${fleetDisplayName(t.id, t.ownerFactionId)}</span>
                    <span style="color: rgba(200, 220, 255, 0.7);"> ${liveSummary} </span>
                  </div>
                `;
              })}
            </div>
          ` as unknown as JSX.Element;
        }}
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-transfer-commit-button`}
            style=${(): string =>
              buttonStyle(
                transferTarget() === null || selectedShipIds().size === 0,
                isFlashing('transfer-commit'),
              )}
            disabled=${(): boolean => transferTarget() === null || selectedShipIds().size === 0}
            onClick=${onCommitTransfer}
          >
            Confirm transfer
          </button>
          <button
            type="button"
            data-testid=${`${FLEET_PANEL_TESTID}-transfer-cancel-button`}
            style=${buttonStyle(false, false)}
            onClick=${onCancelPicker}
          >
            Cancel
          </button>
        </div>
      </div>
    ` as unknown as JSX.Element;

  // -------------------------------------------------------------------------
  // Top-level render
  // -------------------------------------------------------------------------

  return html`
    <div
      data-testid=${FLEET_PANEL_TESTID}
      role="dialog"
      aria-label="Fleet panel"
      style=${PANEL_STYLE}
    >
      ${(): JSX.Element => {
        // Gate on `fleetSelected()` (boolean memo) and `isMulti()` so
        // the outer arrow only re-fires on selection-shape transitions
        // (none ↔ single ↔ multi), never on a per-tick galaxy bump.
        // Reading `selectedFleets()` here would re-instantiate the
        // body 30×/s and tear down the ship rows / action buttons
        // under the player's cursor — see `fleetSelected` definition
        // above.
        if (!fleetSelected()) {
          return html`
            <div
              style="color: rgba(200, 220, 255, 0.6); font-style: italic;"
              data-testid=${`${FLEET_PANEL_TESTID}-empty`}
            >
              No fleet selected.
            </div>
          ` as unknown as JSX.Element;
        }
        // Fog: a selection of only enemy fleets that have slipped out of sensor
        // range blanks rather than leaking their composition.
        if (selectionFogged()) {
          return html`
            <div
              style="color: rgba(200, 220, 255, 0.6); font-style: italic;"
              data-testid=${`${FLEET_PANEL_TESTID}-fogged`}
            >
              ${PANEL.contactLost}
            </div>
          ` as unknown as JSX.Element;
        }
        // Wrap children in a transparent div — solid-js/html's parser
        // fails on templates that contain only interpolations.
        if (isMulti()) {
          return html`
            <div data-testid=${`${FLEET_PANEL_TESTID}-body-multi`}>
              ${Header()} ${FleetList()} ${MultiActions()}
            </div>
          ` as unknown as JSX.Element;
        }
        return html`
          <div data-testid=${`${FLEET_PANEL_TESTID}-body-single`}>
            ${Header()} ${ShipList()} ${Actions()} ${Scuttle()}
          </div>
        ` as unknown as JSX.Element;
      }}
    </div>
  ` as unknown as JSX.Element;
}

// -----------------------------------------------------------------------------
// Mount
// -----------------------------------------------------------------------------

export type MountedFleetPanel = {
  dispose(): void;
};

export function mountFleetPanel(root: HTMLElement, props: FleetPanelProps): MountedFleetPanel {
  const disposeFn = render(() => FleetPanelView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
