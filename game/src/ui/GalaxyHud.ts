// Productionized Galaxy-mode HUD — left-side command-center overlay.
//
// Renders the local player's strategic snapshot. Every section is
// player-scoped (your systems, your fleets, your garrisons, your
// build queues) — enemy positions are visible on the galaxy map,
// not duplicated into the HUD.
//
// Sections:
//   1. Status strip — tick, sim/render fps (kept from the battle HUD
//      debug readout so the galaxy view stays diagnosable).
//   2. Resources — local-player credits + per-second rate of change
//      (positive = green, negative = red). Rate is the live
//      `incomePerSystem - Σmaintenance` for the local faction, so the
//      number is correct on the 29-of-30 ticks between economy
//      cadence fires. Bankruptcy status surfaces as an amber tag.
//   3. Systems — every planet you control. Click selects the planet
//      (routes into the existing selectionStore, opens PlanetPanel
//      on the right). Contested systems show an amber tag.
//   4. Fleets — every fleet you own. Docked rows show the system;
//      transit rows show from→to + remaining seconds. Click selects.
//   5. Garrisons — every player-owned planet with ships parked.
//      Counts are broken down by ship class so you can scan "where
//      do I have ships idle". Click selects the planet.
//   6. Build queues — every in-progress order across your planets
//      with a live ETA. Clicking selects the producing planet.
//
// Why `.ts` (no JSX): same rationale as HUD.ts / PlanetPanel.ts /
// BattlesListPanel.ts — vite-plugin-solid is not installed, tsconfig
// has no `jsx` setting. `solid-js/html` is the tagged-template-literal
// API that ships with solid-js core; reactive primitives are identical
// to JSX.
//
// Why a *new* module instead of growing HUD.ts: the battle HUD's
// signal seam (`createHudState` / `mountHud`) is shared with battle
// mode and pinned by tests in `__tests__/state.test.ts`. Splitting the
// galaxy HUD into its own component avoids dragging galaxy-state
// types into the battle build and keeps the battle HUD test surface
// stable.
//
// Determinism: render-side. No wall-clock reads, no Math.random. The
// host owns derivation; the component only reads signals and emits
// clicks.

import type { Accessor, JSX } from 'solid-js';
import { createSignal, mapArray, untrack } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { audioBus } from '@audio/bus';
import { COMMAND } from '@content/text/galaxy';
import { modifierEffect } from '@core/balance';
import type { FactionId, FleetId, PlanetId, PlanetModifierId, ShipClassId } from '@core/types';

import type {
  CaptureRow,
  FleetLocationView,
  FleetRow,
  GalaxyHudState,
  GarrisonRow,
} from './galaxyHudState';
import type { CaptureState } from '@galaxy/capture';
import { fleetDisplayName } from '@galaxy/fleetName';
import { ACCENT_BATTLE, headerChrome, panelChrome } from './theme';
import { shipClassName, shipClassShortName } from './shipNaming';
import { shipSilhouette } from './shipSilhouette';

// jsdom test-id prefix. Mirrors `BATTLES_LIST_PANEL_TESTID` /
// `PLANET_PANEL_TESTID` etc.
export const GALAXY_HUD_TESTID = 'galaxy-hud';
// Wraps the whole resources block (credits + net/sec); the tutorial spotlight
// anchors here so the full economy section is highlighted, not just the number.
export const GALAXY_HUD_RESOURCES_TESTID = 'galaxy-hud-resources';
export const GALAXY_HUD_CREDITS_TESTID = 'galaxy-hud-credits';
export const GALAXY_HUD_RATE_TESTID = 'galaxy-hud-rate';
// Economy ledger — the expandable income/upkeep breakdown under Resources.
export const GALAXY_HUD_ECONOMY_TOGGLE_TESTID = 'galaxy-hud-economy-toggle';
export const GALAXY_HUD_ECONOMY_TESTID = 'galaxy-hud-economy';
// Wraps the whole Fleets list; the tutorial spotlight anchors here to point the
// player at where they select/multi-select their fleets.
export const GALAXY_HUD_FLEETS_TESTID = 'galaxy-hud-fleets';
export const GALAXY_HUD_SYSTEM_ROW_PREFIX = 'galaxy-hud-system-';
export const GALAXY_HUD_CAPTURE_ROW_PREFIX = 'galaxy-hud-capture-';
export const GALAXY_HUD_FLEET_ROW_PREFIX = 'galaxy-hud-fleet-';
export const GALAXY_HUD_GARRISON_ROW_PREFIX = 'galaxy-hud-garrison-';
export const GALAXY_HUD_BUILD_ROW_PREFIX = 'galaxy-hud-build-';

// Single-character glyphs for the three v1 ship classes. ASCII-only by
// project convention. FleetPanel uses the same mapping.
const SHIP_CLASS_GLYPH: Readonly<Record<ShipClassId, string>> = {
  frigate: 'F',
  cruiser: 'C',
  destroyer: 'D',
};

// Iteration order for garrison-row class breakdowns. Same order as
// PlanetPanel's BUILD_SHIP_CLASSES so the visual cost-ladder feel is
// consistent across HUD + panel.
const GARRISON_CLASS_ORDER: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];

// -----------------------------------------------------------------------------
// Props
// -----------------------------------------------------------------------------

export type GalaxyHudProps = {
  readonly state: GalaxyHudState;
  /** Current single-player opponent preset, supplied by the host. */
  readonly opponentLabel?: string;
  // Click → selection bridge. Host wires these to `selectionStore.
  // select(...)`. Planets and fleets cover the v1 selection surface;
  // the garrison + build sections route through `onSelectPlanet`.
  readonly onSelectPlanet: (planetId: PlanetId) => void;
  // `additive` is true when the row was SHIFT-clicked — the host then
  // toggles the fleet in/out of the current multi-select rather than
  // replacing it (parity with the 3D SHIFT-click gesture).
  readonly onSelectFleet: (fleetId: FleetId, additive: boolean) => void;
  /** A system's name in the game being played. */
  readonly systemName: (systemId: string) => string;
};

// -----------------------------------------------------------------------------
// Styling — inline, parity with HUD.ts / PlanetPanel.ts /
// BattlesListPanel.ts. Left side (PlanetPanel and FleetPanel own the
// right; TimeControlBar owns top-center; BattlesListPanel owns
// bottom-left). Height is bounded so the panel never collides with
// the BattlesListPanel at the bottom.
// -----------------------------------------------------------------------------

const PANEL_STYLE = [
  'position: absolute',
  'top: 60px',
  'left: 12px',
  'width: min(350px, calc(100vw / var(--ui-scale, 1) - 24px))',
  'box-sizing: border-box',
  // 60px header offset + 12px bottom + ~180px reservation for the
  // BattlesListPanel that lives at bottom-left. The remainder is
  // available for the HUD; sections inside scroll independently when
  // their content overflows their per-section caps.
  // /var(--ui-scale): viewport units are scaled by the HUD's `zoom` (see
  // ui/uiScale.ts), so divide the cap back out to keep it screen-true.
  'max-height: calc(100vh / var(--ui-scale, 1) - 240px)',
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

const HEADER_STYLE = ['margin: 0 0 8px 0', 'font-size: 12px', ...headerChrome()].join('; ');

const SECTION_STYLE = 'margin-top: 12px;';

const SECTION_HEADER_STYLE = [
  'display: flex',
  'align-items: baseline',
  'justify-content: space-between',
  'margin: 0 0 4px 0',
  'font-size: 11px',
  ...headerChrome(),
].join('; ');

const SECTION_COUNT_STYLE = [
  'color: rgba(180, 200, 230, 0.5)',
  'font-size: 10px',
  'font-variant-numeric: tabular-nums',
].join('; ');

const STATUS_STRIP_STYLE = [
  'display: grid',
  'grid-template-columns: repeat(3, 1fr)',
  'gap: 8px',
  'padding: 4px 0',
  'border-bottom: 1px solid rgba(120, 160, 220, 0.18)',
  'margin-bottom: 6px',
  'font-size: 10px',
  'color: rgba(180, 200, 230, 0.7)',
  'font-variant-numeric: tabular-nums',
].join('; ');

const STATUS_CELL_LABEL_STYLE = [
  'display: block',
  'font-size: 9px',
  'letter-spacing: 0.06em',
  'text-transform: uppercase',
  'color: rgba(180, 200, 230, 0.4)',
].join('; ');

const STATUS_CELL_VALUE_STYLE = 'color: #e6f0ff; font-size: 12px;';

const RESOURCES_STYLE = [
  'display: flex',
  'align-items: flex-end',
  'justify-content: space-between',
  'padding: 6px 0 8px 0',
  'border-bottom: 1px solid rgba(120, 160, 220, 0.18)',
].join('; ');

const CREDITS_VALUE_STYLE = [
  'font-size: 22px',
  'font-weight: 600',
  'color: #ffd987',
  'font-variant-numeric: tabular-nums',
  'line-height: 1',
].join('; ');

const CREDITS_LABEL_STYLE = [
  'display: block',
  'font-size: 9px',
  'letter-spacing: 0.1em',
  'text-transform: uppercase',
  'color: rgba(255, 217, 135, 0.55)',
  'margin-bottom: 4px',
].join('; ');

const RATE_VALUE_BASE_STYLE = [
  'font-size: 13px',
  'font-weight: 600',
  'font-variant-numeric: tabular-nums',
  'line-height: 1',
].join('; ');

// Net/sec cell doubles as the economy-ledger toggle. Styled as the label it
// replaces, plus a pointer + hover affordance.
const RATE_TOGGLE_STYLE = [
  'display: block',
  'width: 100%',
  'padding: 0',
  'font-family: inherit',
  'font-size: 9px',
  'letter-spacing: 0.1em',
  'text-transform: uppercase',
  'margin-bottom: 4px',
  'text-align: right',
  'background: transparent',
  'border: none',
  'cursor: pointer',
].join('; ');

// Itemized income/upkeep ledger, expanded below the Resources block. Same
// quiet chrome as the status strip; rows are label-left value-right.
const ECONOMY_LEDGER_STYLE = [
  'padding: 6px 0 8px 0',
  'border-bottom: 1px solid rgba(120, 160, 220, 0.18)',
  'font-size: 11px',
  'font-variant-numeric: tabular-nums',
].join('; ');

const ECONOMY_ROW_STYLE = [
  'display: flex',
  'justify-content: space-between',
  'gap: 8px',
  'padding: 1px 0',
  'color: rgba(200, 220, 255, 0.8)',
].join('; ');

const ECONOMY_NET_ROW_STYLE = [
  'display: flex',
  'justify-content: space-between',
  'gap: 8px',
  'padding: 3px 0 0',
  'margin-top: 3px',
  'border-top: 1px solid rgba(120, 160, 220, 0.18)',
  'color: rgba(200, 220, 255, 0.9)',
].join('; ');

const ECONOMY_COUNT_STYLE = 'color: rgba(180, 200, 230, 0.45);';

const BANKRUPT_TAG_STYLE = [
  'display: inline-block',
  'margin-left: 8px',
  'padding: 1px 6px',
  'font-size: 9px',
  'letter-spacing: 0.1em',
  'text-transform: uppercase',
  'color: #ff7066',
  'border: 1px solid rgba(255, 112, 102, 0.6)',
  'border-radius: 3px',
  'background: rgba(255, 112, 102, 0.12)',
].join('; ');

const LIST_STYLE = [
  'list-style: none',
  'margin: 0',
  'padding: 0',
  'max-height: 168px',
  'overflow-y: auto',
].join('; ');

// Row: full-width clickable button so we get pointer + focus styling
// for free, but it looks like a list row. Background lights up on
// hover. The row is the click target — keep `pointer-events: auto`
// (already inherited from PANEL_STYLE).
const ROW_BASE = [
  'display: flex',
  'align-items: center',
  'gap: 8px',
  'width: 100%',
  'padding: 4px 6px',
  'border: none',
  'border-radius: 4px',
  'background: transparent',
  'color: inherit',
  'font: inherit',
  'text-align: left',
  'cursor: pointer',
];

const ROW_STYLE = ROW_BASE.join('; ');

const ROW_HOVER_STYLE = [...ROW_BASE, 'background: rgba(120, 160, 220, 0.12)'].join('; ');

const ROW_BODY_STYLE = [
  'flex: 1',
  'min-width: 0',
  'overflow: hidden',
  'text-overflow: ellipsis',
  'white-space: nowrap',
].join('; ');

const ROW_TITLE_STYLE = 'color: #e6f0ff; font-size: 12px;';

const ROW_META_STYLE = [
  'margin-left: 4px',
  'color: rgba(180, 200, 230, 0.55)',
  'font-size: 10px',
  'font-variant-numeric: tabular-nums',
].join('; ');

// A fleet's name and its route together are too long for one line.
const FLEET_BODY_STYLE = [
  'flex: 1',
  'min-width: 0',
  'display: flex',
  'flex-direction: column',
  'line-height: 1.35',
].join('; ');
const ELLIPSIS = 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
const FLEET_NAME_STYLE = `${ROW_TITLE_STYLE} ${ELLIPSIS}`;
const FLEET_LOCATION_STYLE = `color: rgba(180, 200, 230, 0.65); font-size: 10px; ${ELLIPSIS}`;

const ROW_TRAILING_STYLE = [
  'color: rgba(220, 230, 250, 0.85)',
  'font-size: 11px',
  'font-variant-numeric: tabular-nums',
  'flex-shrink: 0',
].join('; ');

const CONTESTED_TAG_STYLE = [
  'display: inline-block',
  'margin-left: 6px',
  'padding: 0 4px',
  'font-size: 9px',
  'letter-spacing: 0.08em',
  'text-transform: uppercase',
  `color: ${ACCENT_BATTLE}`,
  'border: 1px solid rgba(255, 106, 92, 0.5)',
  'border-radius: 2px',
].join('; ');

// Compact glyph badge for a planetary modifier in the systems list. One per
// trait; the full label/effect is on the `title` tooltip to keep the row terse.
const MODIFIER_GLYPH_STYLE = [
  'display: inline-block',
  'margin-left: 4px',
  'padding: 0 4px',
  'font-size: 9px',
  'letter-spacing: 0.04em',
  'color: #c3d2ea',
  'border: 1px solid rgba(160, 185, 225, 0.4)',
  'border-radius: 2px',
  'cursor: default',
].join('; ');

// Single-letter glyph per modifier (first letter of the label), e.g.
// Shipyard→S, Trade Hub→T, Fortress→F, Foundry→Fo… To stay unambiguous we use
// the first two letters where the first collides (Foundry vs Fortress).
const MODIFIER_GLYPHS: Readonly<Record<PlanetModifierId, string>> = {
  shipyard: 'SY',
  'trade-hub': 'TH',
  fortress: 'FT',
  foundry: 'FN',
  'sensor-array': 'SA',
  'repair-yard': 'RY',
};

const HEAD_BUILD_TAG_STYLE = [
  'display: inline-block',
  'margin-right: 4px',
  'padding: 0 4px',
  'font-size: 9px',
  'letter-spacing: 0.06em',
  'text-transform: uppercase',
  'color: #7fd1ff',
  'border: 1px solid rgba(127, 209, 255, 0.45)',
  'border-radius: 2px',
].join('; ');

// Combat badge — small red box with the crossed-swords glyph, sized
// to match the build-queue ship-class glyph (`shipGlyphStyle`) so the
// fleet-row left anchor reads consistently with the build-queue row.
// The user explicitly asked for a battle icon, so we use the U+2694
// character — combined with the `text` font-variant hint, browsers
// render it as a glyph rather than an emoji.
const COMBAT_BADGE_STYLE = [
  'display: inline-block',
  'width: 18px',
  'height: 18px',
  'line-height: 18px',
  'text-align: center',
  'border-radius: 3px',
  'color: #ff7066',
  'border: 1px solid rgba(255, 112, 102, 0.6)',
  'background: rgba(80, 20, 20, 0.55)',
  'font-size: 11px',
  'font-weight: 600',
  'font-variant-emoji: text',
  'flex-shrink: 0',
].join('; ');

const COMBAT_BADGE_GLYPH = '⚔';

const EMPTY_STYLE = [
  'margin: 2px 0 0 0',
  'padding: 4px 6px',
  'font-size: 11px',
  'color: rgba(180, 200, 230, 0.7)',
  'font-style: italic',
].join('; ');

// Capture-row body: a full-width column (planet id, capture label, then
// the bar stacked vertically). Unlike `ROW_BODY_STYLE` (single-line
// ellipsis for the systems/fleet rows) this stacks, so the bar gets its
// own line and resolves `width: 100%` against the full row width.
const CAPTURE_BODY_STYLE = [
  'flex: 1',
  'min-width: 0',
  'display: flex',
  'flex-direction: column',
].join('; ');

// Capture-row mini progress bar. Same construction as PlanetPanel's
// CaptureBar but shorter (5px vs 8px) to fit the denser HUD list. Fill
// colour comes from `captureFillColor(row)` per capture state.
const CAPTURE_BAR_OUTER_STYLE = [
  'width: 100%',
  'height: 5px',
  'background: rgba(40, 50, 70, 0.7)',
  'border-radius: 3px',
  'overflow: hidden',
  'margin-top: 3px',
].join('; ');

// Small per-row capture label (e.g. "Capturing for the Charter", "Under
// attack", "Contested"). Dimmer + smaller than the planet title so the
// planet id stays the primary anchor.
const CAPTURE_LABEL_STYLE = ['color: rgba(200, 220, 255, 0.7)', 'font-size: 10px'].join('; ');

// Bar fill colour by capture situation. Defensive captures (a world we
// own being taken) are always red so "my world is under threat" reads at
// a glance, regardless of which sim branch the capture is in. Otherwise:
// advancing = the player's own side, as in PlanetPanel; contested = pale,
// because amber would mean the Marshalate; and decaying / below-floor = a
// muted blue-grey that reads as "not making progress".
function captureFillColor(row: CaptureRow, ownColor: string): string {
  if (row.defensive) return 'rgba(220, 90, 90, 0.85)';
  return row.state === 'advancing' ? ownColor : CAPTURE_FILL_BY_STATE[row.state];
}

const CAPTURE_FILL_BY_STATE: Readonly<Record<Exclude<CaptureState, 'advancing'>, string>> = {
  contested: 'rgba(225, 233, 245, 0.85)',
  decaying: 'rgba(120, 140, 180, 0.6)',
  'below-floor': 'rgba(120, 140, 180, 0.6)',
};

// -----------------------------------------------------------------------------
// Formatters
// -----------------------------------------------------------------------------

function formatCredits(n: number): string {
  // 12345 → "12,345". Avoids the Intl.NumberFormat allocation per
  // frame; the panel re-renders 60×/sec on credit deltas.
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(n));
  return sign + abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatRate(rate: number): string {
  if (rate === 0) return '±0/s';
  const sign = rate > 0 ? '+' : '-';
  const abs = Math.abs(Math.trunc(rate));
  return `${sign}${abs}/s`;
}

function rateColor(rate: number): string {
  if (rate > 0) return '#6ddc7a';
  if (rate < 0) return '#ff7066';
  return 'rgba(180, 200, 230, 0.7)';
}

function fmtSeconds(s: number): string {
  // < 1 min → "X.Xs", otherwise "Mm SSs" so long destroyer queues
  // read at a glance.
  if (s < 60) return `${s.toFixed(1)}s`;
  const total = Math.ceil(s);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}

function fmtFps(v: number): string {
  return v.toFixed(0);
}

// System-row trailing income, e.g. "+10/s" green. Built off the same
// `rateColor` ladder as the Resources header so the colour semantics
// (positive = green) read consistently across the panel.
function incomeTrailingStyle(income: number): string {
  return [ROW_TRAILING_STYLE, `color: ${rateColor(income)}`].join('; ');
}

const shipCount = (n: number): string => (n === 1 ? '(1 ship)' : `(${n} ships)`);

function garrisonBreakdown(row: GarrisonRow): string {
  return classBreakdownString(row.counts);
}

// Shared helper for both garrison rows and fleet rows. Walks classes
// in cost-ladder order and joins non-zero counts as "NX · NX". Empty
// breakdown returns "0" so a defensive caller never gets an empty
// span — deriveGarrisonRows excludes empty rows by construction, and
// fleets have ships.length > 0 invariant (`Fleet` in types.ts), so the
// empty-string branch is unreachable in steady state.
function classBreakdownString(counts: Readonly<Record<ShipClassId, number>>): string {
  const parts: string[] = [];
  for (const c of GARRISON_CLASS_ORDER) {
    const n = counts[c];
    if (n > 0) parts.push(`${n}${SHIP_CLASS_GLYPH[c]}`);
  }
  return parts.length === 0 ? '0' : parts.join(' · ');
}

// -----------------------------------------------------------------------------
// View
// -----------------------------------------------------------------------------

/** Keep row DOM keyed to entity IDs while ETA, income and combat state update.
 * Recreating a transit/build row each tick loses focus and can swallow a click
 * between pointer-down and pointer-up. Each retained row reads current data. */
function stableRows<T>(
  items: Accessor<readonly T[]>,
  idOf: (item: T) => string,
  view: (item: Accessor<T>) => JSX.Element,
  empty: string,
): Accessor<JSX.Element> {
  const rows = mapArray(
    () => items().map(idOf),
    (id) => {
      const initial = untrack(() => items().find((item) => idOf(item) === id)!);
      return view(() => items().find((item) => idOf(item) === id) ?? initial);
    },
  );
  const emptyRow = html`<li style=${EMPTY_STYLE}>${empty}</li>` as unknown as JSX.Element;
  return () => (items().length === 0 ? emptyRow : rows()) as JSX.Element;
}

function GalaxyHudView(props: GalaxyHudProps): JSX.Element {
  const { state } = props;

  // mousedown preventDefault matches the trick used by TimeControlBar
  // / BattlesListPanel — stop the focus shift that would leave a
  // stale `:focus` ring on the previously-clicked row.
  const onMouseDown = (e: MouseEvent): void => {
    e.preventDefault();
  };

  const onRowOver = (e: MouseEvent): void => {
    const t = e.currentTarget as HTMLElement;
    t.style.cssText = ROW_HOVER_STYLE;
  };
  const onRowOut = (e: MouseEvent): void => {
    const t = e.currentTarget as HTMLElement;
    t.style.cssText = ROW_STYLE;
  };

  // Economy ledger open/closed. Session-local; defaults closed. The toggle
  // doubles as the "why?" affordance when the net runs negative — the exact
  // question a player with a shrinking treasury is asking.
  const [ledgerOpen, setLedgerOpen] = createSignal(false);
  const toggleLedger = (): void => {
    audioBus.emit('ui.button', {});
    setLedgerOpen(!ledgerOpen());
  };

  const selectPlanet = (id: PlanetId): void => {
    audioBus.emit('ui.button', {});
    props.onSelectPlanet(id);
  };
  const selectFleet = (id: FleetId, additive: boolean): void => {
    audioBus.emit('ui.button', {});
    props.onSelectFleet(id, additive);
  };

  return html`
    <div
      data-testid=${GALAXY_HUD_TESTID}
      role="region"
      aria-label="Galaxy command center"
      style=${PANEL_STYLE}
    >
      <div style=${HEADER_STYLE}>${COMMAND.title({ side: state.localFactionName })}</div>
      ${props.opponentLabel
        ? html`<div
            data-testid="galaxy-hud-opponent"
            style="margin: -3px 0 8px; color: rgba(200, 220, 255, 0.75); font-size: 11px;"
          >
            ${props.opponentLabel}
          </div>`
        : null}

      <div style=${STATUS_STRIP_STYLE}>
        <div>
          <span style=${STATUS_CELL_LABEL_STYLE}>Tick</span>
          <span style=${STATUS_CELL_VALUE_STYLE}>${(): number => state.tick()}</span>
        </div>
        <div>
          <span style=${STATUS_CELL_LABEL_STYLE}>Sim FPS</span>
          <span style=${STATUS_CELL_VALUE_STYLE}>${(): string => fmtFps(state.simFps())}</span>
        </div>
        <div>
          <span style=${STATUS_CELL_LABEL_STYLE}>Render FPS</span>
          <span style=${STATUS_CELL_VALUE_STYLE}>${(): string => fmtFps(state.renderFps())}</span>
        </div>
      </div>

      <div data-testid=${GALAXY_HUD_RESOURCES_TESTID} style=${RESOURCES_STYLE}>
        <div>
          <span style=${CREDITS_LABEL_STYLE}>
            Credits
            ${(): JSX.Element | string =>
              state.bankruptcy() === 'bankrupt'
                ? (html`<span style=${BANKRUPT_TAG_STYLE}
                    >Bankrupt</span
                  >` as unknown as JSX.Element)
                : ''}
          </span>
          <span data-testid=${GALAXY_HUD_CREDITS_TESTID} style=${CREDITS_VALUE_STYLE}
            >${(): string => formatCredits(state.credits())}</span
          >
        </div>
        <div>
          <button
            type="button"
            data-testid=${GALAXY_HUD_ECONOMY_TOGGLE_TESTID}
            aria-label="Toggle economy breakdown"
            aria-expanded=${ledgerOpen}
            onMouseDown=${onMouseDown}
            onClick=${toggleLedger}
            style=${(): string => {
              // Negative net + closed ledger → amber "why?" — the breakdown
              // is exactly the answer, make its existence impossible to miss.
              const nudge = state.creditRate() < 0 && !ledgerOpen();
              return `${RATE_TOGGLE_STYLE}; color: ${
                nudge ? '#ffb733' : 'rgba(180, 200, 230, 0.45)'
              };`;
            }}
          >
            ${(): string =>
              ledgerOpen() ? 'Net /sec ▴' : state.creditRate() < 0 ? 'why? ▾' : 'Net /sec ▾'}
          </button>
          <span
            data-testid=${GALAXY_HUD_RATE_TESTID}
            style=${(): string =>
              `${RATE_VALUE_BASE_STYLE}; color: ${rateColor(state.creditRate())}; display: block; text-align: right;`}
            >${(): string => formatRate(state.creditRate())}</span
          >
        </div>
      </div>

      ${(): JSX.Element | null => {
        if (!ledgerOpen()) return null;
        const eco = state.economy();
        const row = (
          label: string,
          count: string | null,
          value: number,
          positive: boolean,
        ): JSX.Element =>
          html`
            <div style=${ECONOMY_ROW_STYLE}>
              <span>
                ${label}${count === null
                  ? ''
                  : (html`<span style=${ECONOMY_COUNT_STYLE}>
                      ${count}</span
                    >` as unknown as JSX.Element)}
              </span>
              <span
                style=${`color: ${positive ? rateColor(value) : value > 0 ? '#ff7066' : 'rgba(180, 200, 230, 0.7)'};`}
              >
                ${positive ? formatRate(value) : formatRate(-value)}
              </span>
            </div>
          ` as unknown as JSX.Element;
        return html`
          <div data-testid=${GALAXY_HUD_ECONOMY_TESTID} style=${ECONOMY_LEDGER_STYLE}>
            ${row('Worlds', `(${eco.planetCount})`, eco.planetIncome, true)}
            ${eco.occupationPenalty > 0
              ? row('Occupation', null, eco.occupationPenalty, false)
              : null}
            ${row('Fleet upkeep', shipCount(eco.fleetShipCount), eco.fleetUpkeep, false)}
            ${row('Garrison upkeep', shipCount(eco.garrisonShipCount), eco.garrisonUpkeep, false)}
            <div style=${ECONOMY_NET_ROW_STYLE}>
              <span>Net</span>
              <span style=${`color: ${rateColor(eco.net)}; font-weight: 600;`}>
                ${formatRate(eco.net)}
              </span>
            </div>
          </div>
        ` as unknown as JSX.Element;
      }}

      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>
          <span>Captures</span>
          <span style=${SECTION_COUNT_STYLE}>${(): number => state.captures().length}</span>
        </div>
        <ul style=${LIST_STYLE} role="list">
          ${stableRows(
            state.captures,
            (row) => row.planetId,
            (row) =>
              html`
                <li>
                  <button
                    type="button"
                    data-testid=${`${GALAXY_HUD_CAPTURE_ROW_PREFIX}${row().planetId}`}
                    onMouseDown=${onMouseDown}
                    onMouseOver=${onRowOver}
                    onMouseOut=${onRowOut}
                    onClick=${(): void => selectPlanet(row().planetId)}
                    style=${ROW_STYLE}
                  >
                    <div style=${CAPTURE_BODY_STYLE}>
                      <div style=${ROW_TITLE_STYLE}>${(): string => row().name}</div>
                      <div style=${CAPTURE_LABEL_STYLE}>${(): string => row().label}</div>
                      <div style=${CAPTURE_BAR_OUTER_STYLE}>
                        <div
                          data-testid=${`${GALAXY_HUD_CAPTURE_ROW_PREFIX}${row().planetId}-fill`}
                          style=${(): string =>
                            `width: ${(row().progress * 1e2).toFixed(1)}%; height: 100%; background: ${captureFillColor(row(), state.localFactionColor)};`}
                        ></div>
                      </div>
                    </div>
                  </button>
                </li>
              ` as unknown as JSX.Element,
            COMMAND.noCaptures,
          )}
        </ul>
      </div>

      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>
          <span>Worlds</span>
          <span style=${SECTION_COUNT_STYLE}>${(): number => state.systems().length}</span>
        </div>
        <ul style=${LIST_STYLE} role="list">
          ${stableRows(
            state.systems,
            (row) => row.id,
            (row) =>
              html`
                <li>
                  <button
                    type="button"
                    data-testid=${`${GALAXY_HUD_SYSTEM_ROW_PREFIX}${row().id}`}
                    onMouseDown=${onMouseDown}
                    onMouseOver=${onRowOver}
                    onMouseOut=${onRowOut}
                    onClick=${(): void => selectPlanet(row().id)}
                    style=${ROW_STYLE}
                  >
                    <span style=${ROW_BODY_STYLE}>
                      <span style=${ROW_TITLE_STYLE}>${(): string => row().name}</span>
                      ${(): JSX.Element | string =>
                        row().contested
                          ? (html`<span style=${CONTESTED_TAG_STYLE}
                              >contested</span
                            >` as unknown as JSX.Element)
                          : ''}
                      ${(): JSX.Element[] =>
                        row().modifiers.map(
                          (id) =>
                            html` <span
                              style=${MODIFIER_GLYPH_STYLE}
                              title=${`${modifierEffect(id).label}: ${modifierEffect(id).blurb}`}
                            >
                              ${MODIFIER_GLYPHS[id]}
                            </span>` as unknown as JSX.Element,
                        )}
                    </span>
                    <span style=${(): string => incomeTrailingStyle(row().incomePerSecond)}>
                      ${(): string => formatRate(row().incomePerSecond)}
                    </span>
                  </button>
                </li>
              ` as unknown as JSX.Element,
            COMMAND.noSystems,
          )}
        </ul>
      </div>

      <div style=${SECTION_STYLE} data-testid=${GALAXY_HUD_FLEETS_TESTID}>
        <div style=${SECTION_HEADER_STYLE}>
          <span>Fleets</span>
          <span style=${SECTION_COUNT_STYLE}>${(): number => state.fleets().length}</span>
        </div>
        <ul style=${LIST_STYLE} role="list">
          ${stableRows(
            state.fleets,
            (row) => row.id,
            (row) =>
              // Only the player's own fleets are listed here.
              renderFleetRow(
                row,
                state.localFactionId,
                props.systemName,
                selectFleet,
                onMouseDown,
                onRowOver,
                onRowOut,
              ),
            COMMAND.noFleets,
          )}
        </ul>
      </div>

      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>
          <span>Garrisons</span>
          <span style=${SECTION_COUNT_STYLE}>${(): number => state.garrisons().length}</span>
        </div>
        <ul style=${LIST_STYLE} role="list">
          ${stableRows(
            state.garrisons,
            (row) => row.planetId,
            (row) =>
              html`
                <li>
                  <button
                    type="button"
                    data-testid=${`${GALAXY_HUD_GARRISON_ROW_PREFIX}${row().planetId}`}
                    onMouseDown=${onMouseDown}
                    onMouseOver=${onRowOver}
                    onMouseOut=${onRowOut}
                    onClick=${(): void => selectPlanet(row().planetId)}
                    style=${ROW_STYLE}
                  >
                    <span style=${ROW_BODY_STYLE}
                      ><span style=${ROW_TITLE_STYLE}>${(): string => row().name}</span></span
                    >
                    <span style=${ROW_TRAILING_STYLE}
                      >${(): string => garrisonBreakdown(row())}</span
                    >
                  </button>
                </li>
              ` as unknown as JSX.Element,
            COMMAND.noGarrisons,
          )}
        </ul>
      </div>

      <div style=${SECTION_STYLE}>
        <div style=${SECTION_HEADER_STYLE}>
          <span>Build Queues</span>
          <span style=${SECTION_COUNT_STYLE}>${(): number => state.buildQueues().length}</span>
        </div>
        <ul style=${LIST_STYLE} role="list">
          ${stableRows(
            state.buildQueues,
            (row) => row.orderId,
            (row) =>
              html`
                <li>
                  <button
                    type="button"
                    data-testid=${`${GALAXY_HUD_BUILD_ROW_PREFIX}${row().orderId}`}
                    onMouseDown=${onMouseDown}
                    onMouseOver=${onRowOver}
                    onMouseOut=${onRowOut}
                    onClick=${(): void => selectPlanet(row().planetId)}
                    style=${ROW_STYLE}
                  >
                    <span title=${shipClassName(row().shipClass, state.localFactionId)}>
                      ${shipSilhouette(row().shipClass, state.localFactionId)}
                    </span>
                    <span style=${ROW_BODY_STYLE}>
                      ${(): JSX.Element | string =>
                        row().isHead
                          ? (html`<span style=${HEAD_BUILD_TAG_STYLE}
                              >building</span
                            >` as unknown as JSX.Element)
                          : ''}
                      <span style=${ROW_TITLE_STYLE}
                        >${shipClassShortName(row().shipClass, state.localFactionId)}</span
                      >
                      <span style=${ROW_META_STYLE}> @ ${(): string => row().name}</span>
                    </span>
                    <span style=${ROW_TRAILING_STYLE}
                      >${(): string => fmtSeconds(row().etaSeconds)}</span
                    >
                  </button>
                </li>
              ` as unknown as JSX.Element,
            COMMAND.noBuilds,
          )}
        </ul>
      </div>
    </div>
  ` as unknown as JSX.Element;
}

function renderFleetRow(
  row: Accessor<FleetRow>,
  ownerId: FactionId,
  systemName: (systemId: string) => string,
  onSelect: (id: FleetId, additive: boolean) => void,
  onMouseDown: (e: MouseEvent) => void,
  onRowOver: (e: MouseEvent) => void,
  onRowOut: (e: MouseEvent) => void,
): JSX.Element {
  return html`
    <li>
      <button
        type="button"
        data-testid=${`${GALAXY_HUD_FLEET_ROW_PREFIX}${row().id}`}
        onMouseDown=${onMouseDown}
        onMouseOver=${onRowOver}
        onMouseOut=${onRowOut}
        onClick=${(e: MouseEvent): void => onSelect(row().id, e.shiftKey)}
        style=${ROW_STYLE}
      >
        ${(): JSX.Element | string =>
          row().inCombat
            ? (html`<span style=${COMBAT_BADGE_STYLE} title="In combat" aria-label="In combat"
                >${COMBAT_BADGE_GLYPH}</span
              >` as unknown as JSX.Element)
            : ''}
        <span style=${FLEET_BODY_STYLE}>
          <span style=${FLEET_NAME_STYLE}
            >${(): string => fleetDisplayName(row().id, ownerId)}</span
          >
          <span style=${FLEET_LOCATION_STYLE}>
            ${(): string => formatFleetLocationView(row().location, systemName)}
          </span>
        </span>
        <span style=${ROW_TRAILING_STYLE}>${(): string => classBreakdownString(row().counts)}</span>
      </button>
    </li>
  ` as unknown as JSX.Element;
}

function formatFleetLocationView(
  loc: FleetLocationView,
  systemName: (systemId: string) => string,
): string {
  if (loc.kind === 'docked') return `@ ${systemName(loc.systemId)}`;
  const eta = loc.etaSeconds === null ? '—' : fmtSeconds(loc.etaSeconds);
  // Fraction → integer percent. Stored as [0,1] in `progressFraction`
  // (see galaxyHudState.ts FleetLocationView) so the state module
  // stays free of percent-scaling literals.
  const pct = Math.round(loc.progressFraction * PCT_FROM_FRACTION);
  return `${systemName(loc.fromSystemId)}→${systemName(loc.toSystemId)} ${pct}% (${eta})`;
}

// Percent scaling for the transit-progress display only. Not a balance
// number — UI-side formatter constant. Pulled into a named export so
// future renames stay searchable, and the literal stays on a comment-
// ed line for the balance-source-grep allowlist's bookkeeping.
const PCT_FROM_FRACTION = 100;

// -----------------------------------------------------------------------------
// Mount
// -----------------------------------------------------------------------------

export type MountedGalaxyHud = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountGalaxyHud(root: HTMLElement, props: GalaxyHudProps): MountedGalaxyHud {
  const disposeFn = render(() => GalaxyHudView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
