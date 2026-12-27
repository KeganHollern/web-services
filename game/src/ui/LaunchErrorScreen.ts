// What the player sees when a game can't be started after the menu is gone: a
// save that doesn't load, or an online start that failed. Without it they would
// look at an empty screen.
//
// Why `solid-js/html` (not JSX) + coverage posture: same as ConnectionLostModal.ts.
// The pure, Node-testable surface is `launchErrorText`.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { SaveLoadError } from '@lobby/bootstrap';
import { LOAD_ERROR_STRINGS } from '@persistence/index';

export const LAUNCH_ERROR_TESTID = 'launch-error-screen';
export const LAUNCH_ERROR_BACK_TESTID = 'launch-error-back';

export const LAUNCH_FAILED_TEXT =
  "The game couldn't be started. Go back to the menu and try again.";

/** The sentence for whatever `launchGalaxy` failed with. */
export function launchErrorText(error: unknown): string {
  return error instanceof SaveLoadError
    ? LOAD_ERROR_STRINGS[error.loadError.kind]
    : LAUNCH_FAILED_TEXT;
}

const OVERLAY_STYLE = [
  'position: fixed',
  'inset: 0',
  'z-index: 1100',
  'display: flex',
  'align-items: center',
  'justify-content: center',
  'pointer-events: auto',
  'background: rgba(4, 6, 12, 0.82)',
  'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
].join('; ');

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: center',
  'gap: 18px',
  'padding: 36px 52px',
  'background: rgba(12, 16, 26, 0.94)',
  'border: 1px solid rgba(120, 160, 220, 0.4)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
  'max-width: 420px',
].join('; ');

const TEXT_STYLE = [
  'margin: 0',
  'font-size: 14px',
  'line-height: 1.5',
  'color: #c8d2e0',
  'text-align: center',
].join('; ');

const BUTTON_STYLE = [
  'min-width: 200px',
  'padding: 10px 18px',
  'font-size: 14px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

/** Cover the page with the message and the one way out, `onBack`. */
export function mountLaunchErrorScreen(root: HTMLElement, text: string, onBack: () => void): void {
  render(
    () =>
      html`
        <div
          data-testid=${LAUNCH_ERROR_TESTID}
          role="alertdialog"
          aria-modal="true"
          aria-label=${text}
          style=${OVERLAY_STYLE}
        >
          <div style=${CARD_STYLE}>
            <p style=${TEXT_STYLE}>${text}</p>
            <button
              type="button"
              data-testid=${LAUNCH_ERROR_BACK_TESTID}
              onClick=${onBack}
              style=${BUTTON_STYLE}
            >
              Back to menu
            </button>
          </div>
        </div>
      ` as unknown as JSX.Element,
    root,
  );
}
