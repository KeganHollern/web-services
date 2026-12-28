// Lobby Credits screen: who made the music, sounds, pictures and software in the
// game, and under which licence. Pushed from the root menu, popped by its Back button
// or Escape. Looks like the Settings screen, except that Back stays in place while the
// list scrolls.
//
// The list comes from `@content/credits`, loaded only when the screen opens.
//
// Why `solid-js/html` (not JSX): same as the rest of `src/ui/**`, see SettingsScreen.ts.

import { createSignal, type JSX } from 'solid-js';
import html from 'solid-js/html';

import { publicUrl } from '@assets/url';
import { audioBus } from '@audio/bus';
import type { Credit, CreditGroup } from '@content/credits';
import { CREDITS_SCREEN } from '@content/text/credits';
import { GAME_NAME } from '@content/text/game';
import { MAIN_MENU } from '@content/text/menus';

import { ACCENT } from '../theme';
import { cardSize } from './cardSize';
import type { LobbyStore } from './routes';

export const CREDITS_SCREEN_TESTID = 'lobby-credits-screen';
export const CREDITS_BACK_TESTID = 'lobby-credits-back';
export const CREDITS_LIST_TESTID = 'lobby-credits-list';

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 14px',
  ...cardSize(560),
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

// The browser draws its focus ring in nearly black. This only changes the color, so the
// ring still shows for the keyboard alone.
const FOCUS_RING = [`outline-color: ${ACCENT}`, 'outline-width: 2px'];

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
  ...FOCUS_RING,
].join('; ');

const MADE_BY_STYLE = ['margin: 0 0 4px', 'font-size: 13px', 'text-align: center'].join('; ');

// In a very low window the whole card scrolls instead, or no line would fit in here.
const LIST_STYLE = [
  'flex: 1 1 auto',
  'min-height: 140px',
  'overflow-y: auto',
  // Room for the focus ring beside the text.
  'margin: 0 -14px',
  'padding: 0 14px 20px',
  // Fades the line that is cut off at the bottom.
  'mask-image: linear-gradient(to top, transparent, #000 20px)',
  'font-size: 13px',
  'line-height: 1.5',
  'overflow-wrap: anywhere',
  'scrollbar-width: thin',
  'scrollbar-color: rgba(95, 230, 255, 0.35) transparent',
  'outline-offset: -1px',
  'outline-width: 1px',
  'outline-color: rgba(95, 230, 255, 0.5)',
].join('; ');

const GROUP_STYLE = [
  'margin: 18px 0 10px',
  'font-size: 12px',
  'font-weight: 400',
  'text-transform: uppercase',
  'letter-spacing: 0.08em',
  'opacity: 0.6',
].join('; ');

const ENTRIES_STYLE = ['margin: 0', 'padding: 0', 'list-style: none'].join('; ');
const ENTRY_STYLE = 'margin: 0 0 12px';
const BY_STYLE = 'color: #c8d2e0';
const SMALL_STYLE = ['font-size: 12px', 'color: rgba(200, 210, 224, 0.7)'].join('; ');
const LINK_STYLE = [`color: ${ACCENT}`, 'text-underline-offset: 3px', ...FOCUS_RING].join('; ');
const SMALL_LINK_STYLE = ['color: inherit', 'text-underline-offset: 3px', ...FOCUS_RING].join('; ');

function link(address: string, text: string, style = LINK_STYLE): JSX.Element {
  return html`<a href=${address} target="_blank" rel="noopener noreferrer" style=${style}
    >${text}</a
  >` as unknown as JSX.Element;
}

function entry({ title, by, source, licence, changed }: Credit): JSX.Element {
  const last =
    licence?.url === undefined
      ? null
      : html`<div style=${SMALL_STYLE}>
          ${link(licence.url, licence.name, SMALL_LINK_STYLE)}. ${changed}
        </div>`;
  return html`
    <li style=${ENTRY_STYLE}>
      <div>${source === undefined ? title : link(source, title)}</div>
      <div style=${BY_STYLE}>
        ${licence !== undefined && licence.url === undefined ? `${by}, ${licence.name}` : by}
      </div>
      ${last}
    </li>
  ` as unknown as JSX.Element;
}

function group({ title, licenceTexts, credits }: CreditGroup): JSX.Element {
  const texts =
    licenceTexts === undefined
      ? null
      : html`<p style=${ENTRY_STYLE}>
          ${link(publicUrl(licenceTexts), CREDITS_SCREEN.licenseTexts)}
        </p>`;
  return html`
    <section>
      <h2 style=${GROUP_STYLE}>${title}</h2>
      ${texts}
      <ul role="list" style=${ENTRIES_STYLE}>
        ${credits.map(entry)}
      </ul>
    </section>
  ` as unknown as JSX.Element;
}

export type CreditsScreenProps = {
  readonly store: LobbyStore;
};

export function CreditsScreen(props: CreditsScreenProps): JSX.Element {
  const [groups, setGroups] = createSignal<readonly CreditGroup[]>([]);
  const [message, setMessage] = createSignal<string>(CREDITS_SCREEN.loading);
  void import('@content/credits').then(
    ({ CREDITS }) => {
      setMessage('');
      setGroups(CREDITS);
    },
    () => setMessage(CREDITS_SCREEN.failed),
  );

  const onBack = (): void => {
    audioBus.emit('ui.menuButton', {});
    props.store.back();
  };

  return html`
    <div data-testid=${CREDITS_SCREEN_TESTID} style=${CARD_STYLE}>
      <button
        type="button"
        data-testid=${CREDITS_BACK_TESTID}
        style=${BACK_BUTTON_STYLE}
        onClick=${onBack}
      >
        ← Back
      </button>
      <h1 style=${TITLE_STYLE}>${MAIN_MENU.credits}</h1>
      <p style=${MADE_BY_STYLE}>
        <span style="display: block;">${GAME_NAME}</span>
        <span style="display: block;">${CREDITS_SCREEN.madeBy}</span>
      </p>
      <div
        data-testid=${CREDITS_LIST_TESTID}
        role="region"
        aria-label=${MAIN_MENU.credits}
        tabindex="0"
        style=${LIST_STYLE}
        ref=${(el: HTMLElement): void => {
          // So that the arrow and page keys scroll right away.
          queueMicrotask(() => el.focus({ preventScroll: true }));
        }}
      >
        ${message} ${(): JSX.Element => groups().map(group)}
      </div>
    </div>
  ` as unknown as JSX.Element;
}
