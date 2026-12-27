// The plain screen that stands in while a part of the game is fetched, and that says so when the
// download failed. Built without Solid or Three.js: it belongs to the first script and must work when
// nothing else does.

import { LOADING } from '@content/text/loading';
import { ACCENT, FONT_BODY, TEXT, TEXT_DIM, panelChrome } from '@ui/theme';
import { bindUiScaleTarget } from '@ui/uiScale';

export const COVER_TESTID = 'loading-screen';
export const COVER_FAILED_TESTID = 'loading-failed';

// A quick download shouldn't flash a word on the screen.
const TEXT_DELAY_MS = 250;

export type Cover = {
  /** Show the word "Loading". */
  wait(): void;
  /** Show a message with buttons. Resolves with the label of the one that was pressed. */
  ask<T extends string>(text: string, buttons: readonly T[]): Promise<T>;
  remove(): void;
};

/** `seeThrough` leaves the scene behind it visible and in use, until there is something to ask. */
export function createCover({ seeThrough = false } = {}): Cover {
  const host = document.createElement('div');
  host.style.cssText = [
    'position: fixed',
    'inset: 0',
    'z-index: 1050', // over the game's own screens, under the update banner
    'display: flex',
    'align-items: center',
    'justify-content: center',
    `background: ${seeThrough ? 'transparent' : '#04060c'}`,
    `pointer-events: ${seeThrough ? 'none' : 'auto'}`,
    `font-family: ${FONT_BODY}`,
  ].join('; ');
  document.body.appendChild(host);
  const unbindScale = bindUiScaleTarget(host);

  // The menu stays alive under a full cover, in case the player has to go back to it. Its keys don't
  // work until then.
  const holdKeys = (event: KeyboardEvent): void => {
    if (!(event.target instanceof Node && host.contains(event.target))) event.stopPropagation();
  };
  if (!seeThrough) window.addEventListener('keydown', holdKeys, true);

  const wait = (): void => {
    const text = document.createElement('p');
    text.dataset.testid = COVER_TESTID;
    text.setAttribute('role', 'status');
    text.textContent = LOADING.wait;
    text.style.cssText = `margin: 0; font-size: 15px; letter-spacing: 1px; color: ${TEXT_DIM}`;
    host.replaceChildren(text);
    text.animate([{ opacity: 0 }, { opacity: 1 }], {
      delay: TEXT_DELAY_MS,
      duration: 200,
      fill: 'backwards',
    });
  };

  const ask = <T extends string>(text: string, buttons: readonly T[]): Promise<T> =>
    new Promise((resolve) => {
      const card = document.createElement('div');
      card.dataset.testid = COVER_FAILED_TESTID;
      card.setAttribute('role', 'alertdialog');
      card.setAttribute('aria-label', text);
      card.style.cssText = [
        ...panelChrome(),
        'pointer-events: auto',
        'box-sizing: border-box',
        'max-width: min(420px, calc(100% - 32px))',
        'padding: 28px 32px',
        'text-align: center',
      ].join('; ');
      const message = document.createElement('p');
      message.textContent = text;
      message.style.cssText = `margin: 0 0 20px; font-size: 15px; line-height: 1.5; color: ${TEXT}`;
      const row = document.createElement('div');
      row.style.cssText = 'display: flex; flex-wrap: wrap; justify-content: center; gap: 12px';
      row.append(
        ...buttons.map((label, i) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = label;
          button.style.cssText = [
            'min-width: 130px',
            'padding: 10px 16px',
            'font: inherit',
            'font-size: 14px',
            `color: ${TEXT}`,
            `background: ${i === 0 ? 'rgba(95, 230, 255, 0.16)' : 'transparent'}`,
            `border: 1px solid ${i === 0 ? ACCENT : 'rgba(95, 230, 255, 0.35)'}`,
            'border-radius: 4px',
            'cursor: pointer',
          ].join('; ');
          button.addEventListener('click', () => resolve(label));
          return button;
        }),
      );
      card.append(message, row);
      host.replaceChildren(card);
      row.querySelector('button')?.focus();
    });

  wait();
  return {
    wait,
    ask,
    remove(): void {
      window.removeEventListener('keydown', holdKeys, true);
      unbindScale();
      host.remove();
    },
  };
}
