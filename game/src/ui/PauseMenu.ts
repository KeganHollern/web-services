// In-game escape-key menu. A full-screen overlay with three sections —
// Settings, Resume, Quit to lobby — toggled by the galaxy keymap's ESC
// priority chain (galaxy-commands.md, Keys).
//
// Source-of-truth docs:
//   - audio.md (channels, mute and volume, kept in localStorage) — the
//     Settings sliders + global mute bind DIRECTLY to the `audio/channels`
//     mixer store. This component duplicates NO audio state: every slider
//     writes through `setChannelVolume`, the mute toggle through
//     `setChannelMuted`, and the controls read back from the live channel
//     state via `onChannelChange`. The M-key master-mute hotkey
//     (audio/persistence.ts) and these controls drive the same store, so they
//     stay in lockstep.
//   - sessions.md lifecycle / galaxy-commands.md — SP soft-pause holds the
//     lockstep gate via `Session.setPaused` (no-op in MP). The component owns
//     the *decision* to pause (open/close); the host wires `setPaused` to the
//     Session.
//   - lobby.md — *Quit to lobby* runs the shared `returnToLobby` teardown
//     (same path as the GameOverScreen's *Return to lobby*).
//
// SP vs MP (the subtle part — manual review territory):
//   - SP (no remote peer): opening the menu calls `setPaused(true)` so the
//     galaxy + every live battle freeze; Resume / Quit call `setPaused(false)`
//     (Quit then tears the Session down anyway). The Scheduler honors this
//     only because the SP bootstrap is `softPausable`.
//   - MP (any WebRtcPeer): the menu is overlay-only — sim KEEPS TICKING. We
//     never call `setPaused` (and even if we did the Scheduler no-ops it), and
//     we show the note "The game keeps running while this menu is open."
//     This preserves the determinism contract: no pause primitive crosses the
//     wire.
//
// Why `solid-js/html` (not JSX): same as GameOverScreen / timeControlBar /
// HUD — the project has no `vite-plugin-solid` / JSX tsconfig, so components
// use the `solid-js/html` template API. Per docs/deployment.md
// `src/ui/**` is coverage-exempt: under Vitest `solid-js/html` resolves to the
// SSR stub, so the *rendering* is verified by manual `?scene=galaxy` smoke.
// The Node-testable surface is the pure `createPauseMenuState` seam
// (open/close + soft-pause + MP gating + audio cues) and the
// `createMixerSnapshot` mixer binding — both covered in
// `__tests__/PauseMenu.test.ts`.

import type { Accessor, JSX } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';
import type { Emitter } from 'mitt';

import { ACCENT, FONT_DISPLAY, HEADER_GLOW, modalCardChrome } from './theme';
import { UiScaleControl } from './uiScale';

import { audioBus, type AudioEvents } from '@audio/bus';
import {
  AudioMixerControls,
  createMixerSnapshot,
  defaultMixerBinding,
  MIXER_CHANNELS,
  type MixerBinding,
  type MixerSnapshot,
} from './audioMixerControls';

// Re-export the mixer seam from its new home (./audioMixerControls) so existing
// import sites — `__tests__/PauseMenu.test.ts` and any external consumer —
// keep resolving these from `../PauseMenu` unchanged after the extraction.
export { createMixerSnapshot, defaultMixerBinding };
export type { MixerBinding, MixerSnapshot };

// Test ids — exported so manual smoke + any future harness can grep for the
// exact selectors (mirrors `GAME_OVER_*` / `PLANET_PANEL_TESTID`).
export const PAUSE_MENU_TESTID = 'pause-menu';
export const PAUSE_MENU_RESUME_TESTID = 'pause-menu-resume';
export const PAUSE_MENU_SAVE_TESTID = 'pause-menu-save';
export const PAUSE_MENU_QUIT_TESTID = 'pause-menu-quit';
export const PAUSE_MENU_QUIT_CONFIRM_TESTID = 'pause-menu-quit-confirm';
export const PAUSE_MENU_QUIT_CANCEL_TESTID = 'pause-menu-quit-cancel';
export const PAUSE_MENU_MUTE_TESTID = 'pause-menu-mute';
export const PAUSE_MENU_MP_NOTE_TESTID = 'pause-menu-mp-note';
// Per-channel volume slider test id: prefix + channel id (e.g.
// `pause-menu-vol-master`).
export const PAUSE_MENU_SLIDER_TESTID_PREFIX = 'pause-menu-vol-';

// MP overlay-only note . Exported so the manual smoke
// and the unit test can assert the exact string.
export const PAUSE_MENU_MP_NOTE = 'The game keeps running while this menu is open.';

// `panelId` tag for the open / close audio cues (audio.md).
export const PAUSE_MENU_PANEL_ID = 'pause-menu';

// The mixer channels the Settings section surfaces (master + four channels).
// Re-exported here for PauseMenu's selectors and tests; the list itself is in
// ./audioMixerControls (MIXER_CHANNELS), shared with the lobby SettingsScreen so
// both surfaces bind the same store.
export const PAUSE_MENU_VOLUME_CHANNELS = MIXER_CHANNELS;

// -----------------------------------------------------------------------------
// Menu state seam — open / close + SP soft-pause + audio cues. Node-testable.
// -----------------------------------------------------------------------------

export type PauseMenuState = {
  // Whether the overlay is visible. The view shows / hides off this.
  readonly open: Accessor<boolean>;
  // Open the menu. SP: also engages the soft-pause. Idempotent (a second
  // open while already open does nothing, so we never double-fire the cue
  // or re-pause).
  openMenu(): void;
  // Close the menu (Resume). SP: also releases the soft-pause. Idempotent.
  closeMenu(): void;
  // Toggle — the ESC chain's "open game menu" / "close active modal" layers
  // both route here.
  toggle(): void;
};

export type CreatePauseMenuStateOptions = {
  // True when the session holds a remote peer. In MP the menu is
  // overlay-only: `setPaused` is never called and the "game continues" note
  // is shown. Defaults false (SP).
  readonly multiplayer?: boolean;
  // SP soft-pause hook — wired to `Session.setPaused`. Called with `true` on
  // open and `false` on close, ONLY when `!multiplayer`. Optional so a test
  // (or a pre-Session mount) can omit it.
  readonly setPaused?: (paused: boolean) => void;
  // Audio bus for the panel open / close cues (audio.md). Defaults to the
  // module singleton `audioBus`; tests inject a fresh emitter.
  readonly bus?: Emitter<AudioEvents>;
};

export function createPauseMenuState(options: CreatePauseMenuStateOptions = {}): PauseMenuState {
  const multiplayer = options.multiplayer ?? false;
  const bus = options.bus ?? audioBus;
  const [open, setOpen] = createSignal(false);

  const openMenu = (): void => {
    if (open()) return;
    setOpen(true);
    // SP: hold the lockstep gate so galaxy + battle freeze. MP: skip — the
    // Scheduler would no-op it anyway, but not calling keeps the intent
    // explicit at the UI seam.
    if (!multiplayer) options.setPaused?.(true);
    bus.emit('ui.panel.open', { panelId: PAUSE_MENU_PANEL_ID });
  };

  const closeMenu = (): void => {
    if (!open()) return;
    setOpen(false);
    if (!multiplayer) options.setPaused?.(false);
    bus.emit('ui.panel.close', { panelId: PAUSE_MENU_PANEL_ID });
  };

  const toggle = (): void => {
    if (open()) closeMenu();
    else openMenu();
  };

  return { open, openMenu, closeMenu, toggle };
}

// -----------------------------------------------------------------------------
// View + mount.
// -----------------------------------------------------------------------------

function overlayStyle(visible: boolean): string {
  return [
    'position: fixed',
    'inset: 0',
    // Below the GameOverScreen (z 1000) so an end-of-game overlay always
    // wins, but above every HUD panel (time bar, panels, marquee z 50).
    'z-index: 900',
    `display: ${visible ? 'flex' : 'none'}`,
    'align-items: center',
    'justify-content: center',
    `pointer-events: ${visible ? 'auto' : 'none'}`,
    'background: rgba(4, 6, 12, 0.7)',
    'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  ].join('; ');
}

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'gap: 16px',
  'min-width: 340px',
  'padding: 28px 32px',
  // Cap to the screen and scroll inside — the card is tall enough (mixer +
  // UI scale + three buttons) that a flex-centered overflow on a short
  // viewport would clip BOTH ends unreachably (no overlay scroll). The
  // /var(--ui-scale) divides the HUD's `zoom` back out (see ui/uiScale.ts)
  // so the cap stays screen-true at any UI scale.
  'max-height: calc(100vh / var(--ui-scale, 1) - 24px)',
  'overflow-y: auto',
  'box-sizing: border-box',
  'color: #e6f0ff',
  ...modalCardChrome(),
].join('; ');

const TITLE_STYLE = [
  'margin: 0',
  'font-size: 24px',
  `font-family: ${FONT_DISPLAY}`,
  'letter-spacing: 0.12em',
  'text-transform: uppercase',
  `color: ${ACCENT}`,
  `text-shadow: ${HEADER_GLOW}`,
].join('; ');

const SECTION_LABEL_STYLE = [
  'margin: 8px 0 2px',
  'font-size: 12px',
  'text-transform: uppercase',
  'letter-spacing: 0.08em',
  'opacity: 0.6',
].join('; ');

const ROW_STYLE = ['display: flex', 'align-items: center', 'gap: 10px', 'font-size: 13px'].join(
  '; ',
);

const BUTTON_STYLE = [
  'padding: 9px 16px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

const QUIT_BUTTON_STYLE = [
  'padding: 9px 16px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #f0d6d2',
  'background: rgba(44, 22, 24, 0.9)',
  'border: 1px solid rgba(226, 120, 111, 0.5)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

const MP_NOTE_STYLE = ['margin: 0', 'font-size: 12px', 'color: #e2c97a', 'opacity: 0.9'].join('; ');

const CONFIRM_TEXT_STYLE = ['margin: 0', 'font-size: 13px'].join('; ');

export type PauseMenuProps = {
  readonly state: PauseMenuState;
  // True → render the overlay-only MP note and never pause. Mirrors the
  // value passed to `createPauseMenuState`.
  readonly multiplayer: boolean;
  // *Save game* — opens the in-game SAVE overlay (layered above this menu by
  // the host). This menu stays open underneath, so the SP soft-pause holds
  // across the write and the save overlay's own `isPaused` guard keeps it from
  // resuming the game when it closes.
  readonly onSave: () => void;
  // *Quit to lobby* — the shared `returnToLobby` teardown.
  readonly onQuitToLobby: () => void;
  // Mixer store binding. Defaults to the `audio/channels` module singleton.
  readonly mixer?: MixerBinding;
  // Audio bus for button cues. Defaults to `audioBus`.
  readonly bus?: Emitter<AudioEvents>;
};

function PauseMenuView(props: PauseMenuProps): JSX.Element {
  const mixer = props.mixer ?? defaultMixerBinding;
  const bus = props.bus ?? audioBus;

  // Two-step quit: the first click arms a confirmation, the second confirms.
  const [confirmingQuit, setConfirmingQuit] = createSignal(false);

  const onResume = (): void => {
    bus.emit('ui.button', {});
    props.state.closeMenu();
  };

  const onSaveClick = (): void => {
    bus.emit('ui.button', {});
    props.onSave();
  };

  const onQuitClick = (): void => {
    bus.emit('ui.button', {});
    setConfirmingQuit(true);
  };

  const onQuitConfirm = (): void => {
    bus.emit('ui.button', {});
    props.onQuitToLobby();
  };

  const onQuitCancel = (): void => {
    bus.emit('ui.button', {});
    setConfirmingQuit(false);
  };

  return html`
    <div
      data-testid=${PAUSE_MENU_TESTID}
      role="dialog"
      aria-modal="true"
      aria-label="Game menu"
      style=${(): string => overlayStyle(props.state.open())}
    >
      <div style=${CARD_STYLE}>
        <h2 style=${TITLE_STYLE}>${props.multiplayer ? 'Menu' : 'Paused'}</h2>

        ${props.multiplayer
          ? html`<p data-testid=${PAUSE_MENU_MP_NOTE_TESTID} style=${MP_NOTE_STYLE}>
              ${PAUSE_MENU_MP_NOTE}
            </p>`
          : null}

        <p style=${SECTION_LABEL_STYLE}>Settings</p>
        ${AudioMixerControls({
          mixer,
          bus,
          sliderTestidPrefix: PAUSE_MENU_SLIDER_TESTID_PREFIX,
          muteTestid: PAUSE_MENU_MUTE_TESTID,
        })}
        ${UiScaleControl()}

        <p style=${SECTION_LABEL_STYLE}>Game</p>
        <button
          type="button"
          data-testid=${PAUSE_MENU_RESUME_TESTID}
          onClick=${onResume}
          style=${BUTTON_STYLE}
        >
          Resume
        </button>

        <button
          type="button"
          data-testid=${PAUSE_MENU_SAVE_TESTID}
          onClick=${onSaveClick}
          style=${BUTTON_STYLE}
        >
          Save game
        </button>

        ${(): JSX.Element =>
          confirmingQuit()
            ? html`
                <p style=${CONFIRM_TEXT_STYLE}>Quit to lobby? This ends the current game.</p>
                <div style=${ROW_STYLE}>
                  <button
                    type="button"
                    data-testid=${PAUSE_MENU_QUIT_CONFIRM_TESTID}
                    onClick=${onQuitConfirm}
                    style=${QUIT_BUTTON_STYLE}
                  >
                    Quit
                  </button>
                  <button
                    type="button"
                    data-testid=${PAUSE_MENU_QUIT_CANCEL_TESTID}
                    onClick=${onQuitCancel}
                    style=${BUTTON_STYLE}
                  >
                    Cancel
                  </button>
                </div>
              `
            : html`
                <button
                  type="button"
                  data-testid=${PAUSE_MENU_QUIT_TESTID}
                  onClick=${onQuitClick}
                  style=${QUIT_BUTTON_STYLE}
                >
                  Quit to lobby
                </button>
              `}
      </div>
    </div>
  ` as unknown as JSX.Element;
}

export type MountedPauseMenu = {
  // Tear down the Solid root (and the mixer subscription via onCleanup).
  // Idempotent.
  dispose(): void;
};

export function mountPauseMenu(root: HTMLElement, props: PauseMenuProps): MountedPauseMenu {
  const disposeFn = render(() => PauseMenuView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
