// Player-facing "Battles in progress" list panel (`docs/battle.md`,
// Watching). The SceneManager owns the music crossfade.
//
// Solid component that mirrors `SceneManager.listBattles()` against
// `GalaxyState.encounters` and exposes a "view this battle" click
// per row plus a "Back to galaxy" button when the local player is
// currently spectating a battle. Clicks call back through the
// `onView` prop, which the host wires to a small switch-helper that:
//   1. Calls `SceneManager.view(target)` — fires the music crossfade
//      from `@audio/music`.
//   2. Swaps the keys: the galaxy keymap is detached on entry into a
//      battle, and the battle attaches its own camera keys. On return to
//      the galaxy it is the other way round.
//
// Read-only spectator: the panel never calls `Session.submit` and never
// directly mutates the battle world. The click is a render-side
// affordance only.
//
// Why `.ts` (no JSX): mirrors `HUD.ts` / `timeControlBar.ts` /
// `PlanetPanel.ts` — vite-plugin-solid is not installed and tsconfig
// has no `jsx` setting. `solid-js/html` is the tagged-template-literal
// API that ships with solid-js core; reactive primitives are
// identical to JSX.
//
// Why a separate reactive state seam (`createBattlesListState`)
// instead of subscribing to a store inside the component: same
// rationale as `HUD.ts`'s `createHudState` — the host owns the
// signals and pushes updates each tick / each `SceneManager.view`
// call, so the component is pure (props in, DOM out) and unit-
// testable without a real renderer. The host syncs from
// `sceneManager.listBattles()` + `store.getState().galaxy` once per
// render frame; only changed signals re-write.

import type { Accessor, JSX, Setter } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { ACCENT_BATTLE, FONT_BODY, FONT_DISPLAY, PANEL_BG } from './theme';
import { audioBus } from '@audio/bus';
import { SIM_TICK_HZ } from '@core/clock';
import type { EncounterId } from '@core/types';
import type { ViewTarget } from '@render/sceneManager';

// One row in the panel's list. The host derives this from a join of
// `sceneManager.listBattles()` (the active SceneManager-side battles,
// EncounterId-ascending) against `galaxy.encounters` (the sim-side
// encounter rows that carry `systemId` + `startedAtTick`). Storing
// the join result here keeps the component dumb — it never imports
// `GalaxyState`, only its own row shape.
export type BattleListEntry = {
  readonly id: EncounterId;
  readonly systemId: string;
  // Human-readable system name (e.g. "Perpetua"), resolved by the host from
  // the authored galaxy map (`getSystemName`). Falls back to `systemId` for
  // synthetic/unknown systems. Carried on the row so the component stays dumb
  // (props in, DOM out) and never imports the registry itself.
  readonly systemName: string;
  readonly startedAtTick: number;
};

// Test-id prefix so jsdom-based assertions can grep for the panel
// container and its rows. Mirrors `PLANET_PANEL_TESTID` /
// `time-control-bar` patterns in the rest of `src/ui/`.
export const BATTLES_LIST_PANEL_TESTID = 'battles-list-panel';
export const BATTLES_LIST_VIEW_BUTTON_TESTID_PREFIX = 'battles-list-view-';
export const BATTLES_LIST_BACK_BUTTON_TESTID = 'battles-list-back';

// Pure helper exported for tests. Elapsed ticks: `currentTick -
// encounter.startedAtTick`. Clamps to 0 so a HUD sample that happened
// to read galaxy.tick before the encounter actually spawned does not
// surface a negative number.
export function elapsedTicksFor(currentTick: number, startedAtTick: number): number {
  const delta = currentTick - startedAtTick;
  return delta < 0 ? 0 : delta;
}

// -----------------------------------------------------------------------------
// Reactive state seam
// -----------------------------------------------------------------------------

export type BattlesListState = {
  // The currently-active encounter rows the host wants displayed.
  // Setter is reference-checked by Solid; pair with
  // `applyBattlesListEntries` below to skip writes when the underlying
  // join is structurally identical to the previous frame.
  readonly entries: Accessor<readonly BattleListEntry[]>;
  readonly setEntries: Setter<readonly BattleListEntry[]>;
  // Current galaxy tick (read from `store.getState().galaxy.tick` by
  // the host). Drives the per-row elapsed-ticks readout.
  readonly currentTick: Accessor<number>;
  readonly setCurrentTick: Setter<number>;
  // Which scene the local player is currently watching. The host
  // updates this *after* calling `SceneManager.view(target)` so the
  // "Back to galaxy" button only appears once the view actually
  // switched.
  readonly viewedTarget: Accessor<ViewTarget>;
  readonly setViewedTarget: Setter<ViewTarget>;
};

export type CreateBattlesListStateOptions = {
  readonly initialViewedTarget?: ViewTarget;
  readonly initialCurrentTick?: number;
  readonly initialEntries?: readonly BattleListEntry[];
};

export function createBattlesListState(opts: CreateBattlesListStateOptions = {}): BattlesListState {
  const [entries, setEntries] = createSignal<readonly BattleListEntry[]>(opts.initialEntries ?? []);
  const [currentTick, setCurrentTick] = createSignal<number>(opts.initialCurrentTick ?? 0);
  const [viewedTarget, setViewedTarget] = createSignal<ViewTarget>(
    opts.initialViewedTarget ?? 'galaxy',
  );
  return {
    entries,
    setEntries,
    currentTick,
    setCurrentTick,
    viewedTarget,
    setViewedTarget,
  };
}

// Structural diff helper. The host samples
// `sceneManager.listBattles()` + `galaxy.encounters` every render
// frame; passing a fresh array each call would dirty the Solid
// signal and re-render the panel body 60× / second even when the
// active-battle set hasn't changed. This helper short-circuits the
// write when every row matches the previous frame's row (same id,
// systemId, startedAtTick) at the same index.
export function applyBattlesListEntries(
  state: BattlesListState,
  next: readonly BattleListEntry[],
): void {
  const prev = state.entries();
  if (prev.length === next.length) {
    let same = true;
    for (let i = 0; i < prev.length; i++) {
      const p = prev[i]!;
      const n = next[i]!;
      if (p.id !== n.id || p.systemId !== n.systemId || p.startedAtTick !== n.startedAtTick) {
        same = false;
        break;
      }
    }
    if (same) return;
  }
  // Snapshot `next` before storing in the signal. The host passes a
  // module-scope scratch buffer it reuses across frames (main.ts
  // `battleListSampleBuf`); without the copy, `state.entries()` on the
  // next frame returns the same reference, the loop compares the buffer
  // to itself (always "identical"), and `setEntries` is never called
  // again — the signal silently holds a mutated buffer, Solid never
  // re-renders, and stale rows linger after the battle ended.
  state.setEntries(next.slice());
}

// -----------------------------------------------------------------------------
// Props
// -----------------------------------------------------------------------------

export type BattlesListPanelProps = {
  readonly state: BattlesListState;
  // Click handler. The host wires this to the local switch-helper
  // that calls `SceneManager.view(target)`, swaps keymaps, and then
  // `state.setViewedTarget(target)` so the panel's "Back to galaxy"
  // button toggles in sync. Reads a `ViewTarget` (`'galaxy' |
  // EncounterId`) — the same union the SceneManager exposes.
  readonly onView: (target: ViewTarget) => void;
};

// -----------------------------------------------------------------------------
// Styling — inline, parity with HUD.ts / timeControlBar.ts /
// PlanetPanel.ts. Bottom-left so the panel doesn't fight the HUD
// (top-left, ~variable height), the time-control bar (top-center),
// the planet/fleet panels (top-right), or the marquee overlay
// (whole canvas).
// -----------------------------------------------------------------------------

const PANEL_STYLE = [
  'position: absolute',
  'bottom: 12px',
  'left: 12px',
  'min-width: 240px',
  'max-width: 320px',
  'padding: 10px 12px',
  `background: ${PANEL_BG}`,
  'border: 1px solid rgba(255, 106, 92, 0.5)',
  'border-radius: 4px',
  'pointer-events: auto',
  'user-select: none',
  'box-shadow: inset 0 0 0 1px rgba(255, 106, 92, 0.08), 0 6px 22px rgba(0, 0, 0, 0.5), 0 0 18px rgba(255, 106, 92, 0.12)',
  'backdrop-filter: blur(3px)',
  '-webkit-backdrop-filter: blur(3px)',
  'color: #e6f0ff',
  `font-family: ${FONT_BODY}`,
  'font-size: 12px',
  'line-height: 1.5',
].join('; ');

const HEADER_STYLE = [
  'margin: 0 0 6px 0',
  'font-size: 11px',
  'letter-spacing: 0.14em',
  'text-transform: uppercase',
  `font-family: ${FONT_DISPLAY}`,
  `color: ${ACCENT_BATTLE}`,
  'text-shadow: 0 0 8px rgba(255, 106, 92, 0.45)',
].join('; ');

const EMPTY_STYLE = [
  'margin: 4px 0 0 0',
  'font-size: 11px',
  'color: rgba(180, 200, 230, 0.55)',
  'font-style: italic',
].join('; ');

const ROW_STYLE = [
  'display: flex',
  'align-items: center',
  'justify-content: space-between',
  'gap: 8px',
  'margin-top: 4px',
  'padding: 4px 6px',
  'border-radius: 4px',
].join('; ');

const ROW_LABEL_STYLE = [
  'display: flex',
  'flex-direction: column',
  'gap: 1px',
  'overflow: hidden',
  'text-overflow: ellipsis',
].join('; ');

const ROW_SYSTEM_STYLE = 'color: #e6f0ff;';
const ROW_ELAPSED_STYLE =
  'color: rgba(180, 200, 230, 0.6); font-size: 11px; font-variant-numeric: tabular-nums;';

const BUTTON_BASE = [
  'padding: 3px 10px',
  'font-size: 11px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.85)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 4px',
  'cursor: pointer',
];

const BUTTON_ACTIVE_EXTRA = [
  'background: rgba(255, 106, 92, 0.32)',
  'border-color: rgba(255, 170, 160, 0.7)',
  'color: #ffffff',
  'font-weight: 600',
];

const BACK_BUTTON_STYLE = [...BUTTON_BASE, 'margin-top: 8px', 'width: 100%'].join('; ');

function rowStyle(active: boolean): string {
  if (!active) return ROW_STYLE;
  return `${ROW_STYLE}; background: rgba(255, 106, 92, 0.12);`;
}

function viewButtonStyle(active: boolean): string {
  const parts = [...BUTTON_BASE];
  if (active) parts.push(...BUTTON_ACTIVE_EXTRA);
  return parts.join('; ');
}

// -----------------------------------------------------------------------------
// View
// -----------------------------------------------------------------------------

function BattlesListPanelView(props: BattlesListPanelProps): JSX.Element {
  const { state } = props;

  // `mousedown` preventDefault stops a focus shift that would leave a
  // stale `:focus` ring on the previously-clicked button — same trick
  // `TimeControlBar` uses.
  const onMouseDown = (e: MouseEvent): void => {
    e.preventDefault();
  };

  const dispatch = (target: ViewTarget): void => {
    // Every player-facing button activation fires `ui.button`
    // (audio.md). View clicks are render-side affordances (no
    // Session.submit), so the button-click chime is the only audio cue
    // here; the music crossfade itself is owned by the
    // SceneManager.view path so the panel doesn't double-emit.
    audioBus.emit('ui.button', {});
    props.onView(target);
  };

  return html`
    <div
      data-testid=${BATTLES_LIST_PANEL_TESTID}
      role="region"
      aria-label="Battles in progress"
      style=${PANEL_STYLE}
    >
      <div style=${HEADER_STYLE}>Battles in progress</div>
      ${(): JSX.Element => {
        const list = state.entries();
        if (list.length === 0) {
          return html`<div style=${EMPTY_STYLE}>No active battles.</div>` as unknown as JSX.Element;
        }
        // Return the mapped array directly. Wrapping it in a content-less
        // `html\`${list.map(...)}\`` template (no surrounding element)
        // makes `solid-js/html`'s template compiler emit malformed JS —
        // it fails parseTemplate with "Unexpected token '.'" the first
        // time the panel actually has a non-empty entry set (to
        // reproduce: trigger an encounter from the galaxy view; the panel
        // collapses). Returning the array is the canonical Solid pattern
        // — the renderer mounts each item under the parent slot directly.
        return list.map(
          (entry) => html`
            <div style=${(): string => rowStyle(state.viewedTarget() === entry.id)}>
              <div style=${ROW_LABEL_STYLE}>
                <span style=${ROW_SYSTEM_STYLE}>${entry.systemName}</span>
                <span style=${ROW_ELAPSED_STYLE}>
                  ${(): string => {
                    const elapsed = elapsedTicksFor(state.currentTick(), entry.startedAtTick);
                    return `${Math.floor(elapsed / SIM_TICK_HZ)}s so far`;
                  }}
                </span>
              </div>
              <button
                type="button"
                data-testid=${`${BATTLES_LIST_VIEW_BUTTON_TESTID_PREFIX}${entry.id}`}
                aria-pressed=${(): string => (state.viewedTarget() === entry.id ? 'true' : 'false')}
                onMouseDown=${onMouseDown}
                onClick=${(): void => dispatch(entry.id)}
                style=${(): string => viewButtonStyle(state.viewedTarget() === entry.id)}
              >
                ${(): string => (state.viewedTarget() === entry.id ? 'Viewing' : 'View')}
              </button>
            </div>
          `,
        ) as unknown as JSX.Element;
      }}
      ${(): JSX.Element | null => {
        // "Back to galaxy" is only meaningful when the player is
        // currently spectating a battle. Hiding it on the galaxy view
        // keeps the panel quiet on the galaxy-only path (typical
        // mid-game state with no ongoing battles).
        if (state.viewedTarget() === 'galaxy') return null;
        return html`
          <button
            type="button"
            data-testid=${BATTLES_LIST_BACK_BUTTON_TESTID}
            onMouseDown=${onMouseDown}
            onClick=${(): void => dispatch('galaxy')}
            style=${BACK_BUTTON_STYLE}
          >
            ← Back to galaxy
          </button>
        ` as unknown as JSX.Element;
      }}
    </div>
  ` as unknown as JSX.Element;
}

// -----------------------------------------------------------------------------
// Mount
// -----------------------------------------------------------------------------

export type MountedBattlesListPanel = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountBattlesListPanel(
  root: HTMLElement,
  props: BattlesListPanelProps,
): MountedBattlesListPanel {
  const disposeFn = render(() => BattlesListPanelView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
