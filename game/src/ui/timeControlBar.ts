// Player-facing time-control bar. Solid component that surfaces the four
// `pause / 1× / 2× / 4×` buttons (`docs/galaxy-commands.md`).
//
// Why Solid (and the html-template-literal API):
//   Same rationale as `HUD.ts` — Solid's fine-grained reactivity means
//   only the active-state classNames re-render when the player picks a
//   new mode, no VDOM diff. Sticking with `solid-js/html` (rather than
//   JSX) avoids the vite-plugin-solid build dependency for one bar; the
//   reactive primitives are identical.
//
// What this module owns:
//   - The DOM structure, styling, and active-state indication of the four
//     buttons.
//   - A small reactive state seam (`createTimeControlBarState`) so the
//     host can `setMultiplier(m)` from outside (after a host-submit
//     round-trips through the gate, or after the SPACE / `,` / `.`
//     hotkey path fires) and the bar's active state stays in sync.
//   - The host-vs-non-host visual treatment (disabled buttons + tooltip
//     on the non-host side). The `disabled` accessor is the single
//     prop-side seam — main.ts feeds it `() => localPeerId !==
//     hostPeerId`, the bar handles the rendering.
//
// What this module does NOT own:
//   - The clock. The host wires `onSelect` to `Session.submit({ type:
//     'time-control' })`; once that command commits at the lockstep
//     gate, every peer's `clock.setMultiplier` runs from the
//     `galaxyTick` result's `appliedTimeMultiplier`. The bar is purely
//     a UI dispatch surface — same shape as `debugPanel`'s callback
//     wiring.
//   - Authority enforcement. The reducer (galaxy/reducers/timeControl)
//     keeps a defensive assertion (peerId !== hostPeerId → drop), but
//     the canonical "host owns time controls" rule is enforced
//     **gate-locally** here: the bar disables every button on
//     non-host clients and unbinds the SPACE / `,` / `.` hotkeys at
//     the host wiring site (main.ts).

import type { Accessor, JSX, Setter } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { panelChrome } from './theme';
import { audioBus } from '@audio/bus';

// The bar surfaces the four player-facing modes (`pause / 1× / 2× /
// 4×`). The `0.2×` slow-motion multiplier the clock also accepts is a
// *developer* affordance exposed only by the lil-gui debug panel — not
// a player-facing speed.
export type TimeControlMultiplier = 0 | 1 | 2 | 4;

// Stable display order. `0` (pause) leads so the leftmost button is the
// halt control, matching the order in galaxy-commands.md and the
// muscle-memory most RTS time-control bars use.
export const TIME_CONTROL_MULTIPLIERS: readonly TimeControlMultiplier[] = [0, 1, 2, 4];

const BUTTON_LABELS: Record<TimeControlMultiplier, string> = {
  0: 'Pause',
  1: '1×',
  2: '2×',
  4: '4×',
};

// Top-center of the viewport, mirror of the HUD's top-left placement.
// `pointer-events: auto` overrides the `#hud` root's `pointer-events:
// none` (set in index.html so the overlay doesn't intercept canvas
// orbit/free-camera input) — buttons must be clickable.
const BAR_STYLE = [
  'position: absolute',
  'top: 12px',
  'left: 50%',
  'transform: translateX(-50%)',
  'display: flex',
  'gap: 4px',
  'padding: 6px',
  'pointer-events: auto',
  'user-select: none',
  ...panelChrome(),
].join('; ');

// Inline button styles — keep this module self-contained (no external
// CSS file) for parity with `HUD.ts` / the audio harness in `main.ts`.
// The active-state colour mirrors the HUD's accent (`rgba(120, 160, 220,
// …)`) so the two overlays read as one visual system.
const BUTTON_BASE = [
  'min-width: 56px',
  'padding: 4px 10px',
  'font-size: 12px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.85)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 4px',
  'cursor: pointer',
];
const BUTTON_ACTIVE_EXTRA = [
  'background: rgba(120, 160, 220, 0.35)',
  'border-color: rgba(180, 210, 240, 0.7)',
  'color: #ffffff',
  'font-weight: 600',
];
const BUTTON_DISABLED_EXTRA = ['opacity: 0.5', 'cursor: not-allowed'];

function buttonStyle(active: boolean, disabled: boolean): string {
  const parts = [...BUTTON_BASE];
  if (active) parts.push(...BUTTON_ACTIVE_EXTRA);
  if (disabled) parts.push(...BUTTON_DISABLED_EXTRA);
  return parts.join('; ');
}

export type TimeControlBarState = {
  // Currently-active mode. The host calls `setMultiplier(m)` after
  // applying the multiplier on the clock (or, in MP, after the gate
  // commits a `TimeControlCommand`) so the bar's highlight tracks the
  // canonical state rather than UI-local optimism.
  readonly multiplier: Accessor<TimeControlMultiplier>;
  readonly setMultiplier: Setter<TimeControlMultiplier>;
};

export type CreateTimeControlBarStateOptions = {
  readonly initialMultiplier?: TimeControlMultiplier;
};

export function createTimeControlBarState(
  options: CreateTimeControlBarStateOptions = {},
): TimeControlBarState {
  const [multiplier, setMultiplier] = createSignal<TimeControlMultiplier>(
    options.initialMultiplier ?? 1,
  );
  return { multiplier, setMultiplier };
}

// galaxy-commands.md — non-host bar's tooltip. Pinned as a constant so
// the manual smoke can grep for the exact string and the test harness
// can assert against it (the bar itself is jsdom-rendered, but `title`
// strings are part of the public-ish interface).
export const NON_HOST_TOOLTIP = 'Host controls time';

export type TimeControlBarProps = {
  readonly state: TimeControlBarState;
  // Click handler. The host wires this to `Session.submit({ type:
  // 'time-control', payload: { mode } })`; once the command commits at
  // the lockstep gate the host's `clock.setMultiplier` runs from the
  // `galaxyTick` result. Idempotent: clicking the active button is
  // allowed and re-fires (the gate just commits another no-op-ish
  // `time-control` whose multiplier matches the prior one).
  onSelect(multiplier: TimeControlMultiplier): void;
  // Non-host disables every button per galaxy-commands.md. The host wiring
  // (main.ts) feeds `() => localPeerId !== hostPeerId`; SP sets
  // `localPeerId === hostPeerId` so the accessor returns false. Defaults to
  // a never-disabled accessor for tests / pre-bootstrap.
  disabled?: Accessor<boolean>;
};

function TimeControlBarView(props: TimeControlBarProps): JSX.Element {
  const { state } = props;
  const isDisabled = (): boolean => props.disabled?.() ?? false;

  // `mousedown` (not `click`) is what blurs the previously-focused button
  // — without preventing default, clicking one button can leave a `:focus`
  // outline on another, which under Solid + the `html` API renders as a
  // misleading "selected" affordance distinct from the active-state
  // highlight. Calling `preventDefault()` on `mousedown` stops the focus
  // shift; the click still fires.
  const onMouseDown = (e: MouseEvent): void => {
    e.preventDefault();
  };

  return html`
    <div
      data-testid="time-control-bar"
      role="toolbar"
      aria-label="Time controls"
      style=${BAR_STYLE}
    >
      ${TIME_CONTROL_MULTIPLIERS.map(
        (m) => html`
          <button
            type="button"
            data-multiplier=${String(m)}
            data-testid=${`tc-${m}`}
            aria-pressed=${(): string => (state.multiplier() === m ? 'true' : 'false')}
            disabled=${(): boolean => isDisabled()}
            title=${(): string => (isDisabled() ? NON_HOST_TOOLTIP : '')}
            onMouseDown=${onMouseDown}
            onClick=${(): void => {
              if (isDisabled()) return;
              // Every player-facing button activation fires `ui.button`
              // (audio.md). Time-control buttons are non-rejecting in
              // the host case (the `isDisabled` gate above already
              // silenced non-host clicks), so the button-click chime is
              // the only audio cue here.
              audioBus.emit('ui.button', {});
              props.onSelect(m);
            }}
            style=${(): string => buttonStyle(state.multiplier() === m, isDisabled())}
          >
            ${BUTTON_LABELS[m]}
          </button>
        `,
      )}
    </div>
  ` as unknown as JSX.Element;
}

export type MountedTimeControlBar = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountTimeControlBar(
  root: HTMLElement,
  props: TimeControlBarProps,
): MountedTimeControlBar {
  const disposeFn = render(() => TimeControlBarView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
