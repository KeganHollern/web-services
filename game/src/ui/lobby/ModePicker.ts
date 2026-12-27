// ModePicker — step 3 of the New Game flow, also reused by the Load flow
// (lobby.md).
//
// Two buttons: "Single Player" / "Multiplayer". It comes after the era and
// the faction, because it decides what follows:
//
//   - Single Player → `new-game/difficulty` (New Game), or the game starts
//     (Load Save).
//   - Multiplayer → `mp/host-wait`.
//
// Keeping the mode→action mapping out of this component (it lives in
// `NewGameFlow.newGameModeTransition`) makes both the emit and the transition
// Node-testable without rendering (docs/deployment.md: `src/ui/**` rendering is
// coverage-exempt — `solid-js/html` resolves to the SSR stub under Vitest).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { audioBus } from '@audio/bus';
import { MODES } from '@content/text/menus';

export const MODE_PICKER_TESTID = 'mode-picker';
export const MODE_SP_TESTID = 'mode-single-player';
export const MODE_MP_TESTID = 'mode-multiplayer';

// The two topologies (sessions.md). Matches `LobbyResult.mode`.
export type GameMode = 'sp' | 'mp';

const COLUMN_STYLE = ['display: flex', 'flex-direction: column', 'gap: 12px'].join('; ');

const BUTTON_STYLE = [
  'min-width: 220px',
  'padding: 12px 18px',
  'font-size: 15px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

export type ModePickerProps = {
  // Emitted with the chosen topology. The flow around this picker decides
  // what follows.
  readonly onSelect: (mode: GameMode) => void;
};

export function ModePicker(props: ModePickerProps): JSX.Element {
  const choose = (mode: GameMode): void => {
    audioBus.emit('ui.menuButton', {});
    props.onSelect(mode);
  };
  return html`
    <div data-testid=${MODE_PICKER_TESTID} style=${COLUMN_STYLE}>
      <button
        type="button"
        data-testid=${MODE_SP_TESTID}
        style=${BUTTON_STYLE}
        onClick=${(): void => choose('sp')}
      >
        ${MODES.sp}
      </button>
      <button
        type="button"
        data-testid=${MODE_MP_TESTID}
        style=${BUTTON_STYLE}
        onClick=${(): void => choose('mp')}
      >
        ${MODES.mp}
      </button>
    </div>
  ` as unknown as JSX.Element;
}
