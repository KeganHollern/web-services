// Lobby Settings screen — volume and size of the interface (lobby.md). A child
// of `LobbyRoot`, pushed from the root menu's "Settings" entry and popped back
// to `root` by its own Back button.
//
// The audio controls are the SAME mixer fragment the in-game PauseMenu mounts
// (`AudioMixerControls`, ../audioMixerControls), bound DIRECTLY to the
// `@audio/channels` singleton. So a volume the player sets in the lobby is the
// volume they get in-game, and it round-trips through the same localStorage
// persistence (audio.md) that the PauseMenu and the M-key hotkey drive.
//
// Why `solid-js/html` (not JSX): same as the rest of `src/ui/**` — no
// `vite-plugin-solid` / JSX tsconfig, so components use the `solid-js/html`
// template API, and `src/ui/**` is coverage-exempt (rendering is verified by
// manual smoke). The only Node-testable surface here is the route wiring in
// routes.ts / LobbyRoot.ts, covered in __tests__/lobby.test.ts.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { audioBus } from '@audio/bus';
import { MAIN_MENU } from '@content/text/menus';

import { AudioMixerControls } from '../audioMixerControls';
import { UiScaleControl } from '../uiScale';
import { cardSize } from './cardSize';
import type { LobbyStore } from './routes';

// Test ids — exported so manual smoke + any future harness can grep the exact
// selectors (mirrors the other lobby screens' `*_TESTID`). The screen container
// is `-screen` so it stays distinct from the root menu's `lobby-settings`
// button (the two never coexist, but a unique selector keeps harnesses clear).
export const SETTINGS_SCREEN_TESTID = 'lobby-settings-screen';
export const SETTINGS_BACK_TESTID = 'lobby-settings-back';

// Styling mirrors `LobbyRoot`'s RootMenu card (dark monospace) so the screen
// reads as part of the same menu. Kept local rather than shared — these are
// one-off chrome strings, not a reusable control like AudioMixerControls.
const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 14px',
  ...cardSize(440),
  'background: rgba(12, 16, 26, 0.92)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
  'color: #e6f0ff',
].join('; ');

const TITLE_STYLE = [
  'margin: 0 0 4px',
  'font-size: 22px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'text-align: center',
  'color: #c8d2e0',
].join('; ');

const SECTION_LABEL_STYLE = [
  'margin: 4px 0 2px',
  'font-size: 12px',
  'text-transform: uppercase',
  'letter-spacing: 0.08em',
  'opacity: 0.6',
].join('; ');

// Mirrors NewGameFlow / LoadSaveFlow's `BACK_STYLE` so the Back affordance sits
// in the same top-left spot across every lobby sub-screen: a small, transparent
// "← Back" floated to the start of the card rather than a full-width button at
// the bottom.
const BACK_BUTTON_STYLE = [
  'align-self: flex-start',
  'padding: 6px 14px',
  'font-size: 13px',
  'font-family: inherit',
  'color: rgba(200, 210, 224, 0.85)',
  'background: transparent',
  'border: 1px solid rgba(120, 160, 220, 0.35)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

export type SettingsScreenProps = {
  // The lobby route store — Back pops this frame back to `root`. (LobbyRoot
  // passes its full `LobbyChildProps`; this screen reads only `store`.)
  readonly store: LobbyStore;
};

export function SettingsScreen(props: SettingsScreenProps): JSX.Element {
  const onBack = (): void => {
    audioBus.emit('ui.menuButton', {});
    props.store.back();
  };

  return html`
    <div data-testid=${SETTINGS_SCREEN_TESTID} style=${CARD_STYLE}>
      <button
        type="button"
        data-testid=${SETTINGS_BACK_TESTID}
        style=${BACK_BUTTON_STYLE}
        onClick=${onBack}
      >
        ← Back
      </button>
      <h1 style=${TITLE_STYLE}>${MAIN_MENU.settings}</h1>
      <p style=${SECTION_LABEL_STYLE}>Audio</p>
      ${AudioMixerControls({})}
      <p style=${SECTION_LABEL_STYLE}>Interface</p>
      ${UiScaleControl()}
    </div>
  ` as unknown as JSX.Element;
}
