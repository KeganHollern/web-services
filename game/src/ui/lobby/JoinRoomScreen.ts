// JoinRoomScreen — the MP guest's room-ID entry screen (lobby.md).
//
// A single text input + Connect button + error display under the input:
//
//   | State        | UI                                          |
//   | idle         | input enabled, button enabled when non-empty |
//   | connecting   | input + button disabled, spinner            |
//   | error        | input enabled, error text shown             |
//
// The screen owns its own idle / connecting / error state rather than taking it
// as a prop, so the typed room ID survives a failed attempt (a controlled
// `phase` prop would reset the input on every re-render). `onConnect` may
// return a Promise: the screen flips to `connecting` on submit, and on the
// promise rejecting flips to `error` with the rejection message and re-enables
// the input. On success the guest has navigated to `JoinConfirmScreen` and this
// component unmounts, so there is no success state to render here. A
// synchronous `onConnect` (void) leaves the screen in `connecting` until the
// route changes, which is correct — the connect is in flight.
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import { createSignal, type JSX } from 'solid-js';
import html from 'solid-js/html';

import { audioBus } from '@audio/bus';
import { JOINING } from '@content/text/connection';

import { cardSize } from './cardSize';
import { TurnstileWidget } from './TurnstileWidget';

export const JOIN_ROOM_TESTID = 'join-room-screen';
export const JOIN_ROOM_INPUT_TESTID = 'join-room-input';
export const JOIN_ROOM_CONNECT_TESTID = 'join-room-connect';
export const JOIN_ROOM_ERROR_TESTID = 'join-room-error';
export const JOIN_ROOM_BACK_TESTID = 'join-room-back';

type JoinPhase = 'idle' | 'connecting' | 'error';

// -----------------------------------------------------------------------------
// Pure submit guard — Node-testable.
// -----------------------------------------------------------------------------

/**
 * The room id is submittable iff it is non-empty after trimming. Routing the
 * guard through one function keeps the "don't connect on empty / whitespace"
 * rule a single choke point.
 */
export function canSubmitRoomId(raw: string): boolean {
  return raw.trim().length > 0;
}

// -----------------------------------------------------------------------------
// Styling — consistent with the lobby card.
// -----------------------------------------------------------------------------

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
].join('; ');

const TITLE_STYLE = [
  'margin: 0 0 4px',
  'font-size: 18px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'text-align: center',
  'color: #c8d2e0',
].join('; ');

const INPUT_STYLE = [
  'padding: 12px 16px',
  'font-family: inherit',
  'font-size: 18px',
  'letter-spacing: 0.18em',
  'text-align: center',
  'text-transform: uppercase',
  'color: #e6f0ff',
  'background: rgba(8, 12, 20, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.4)',
  'border-radius: 8px',
].join('; ');

function connectStyle(enabled: boolean): string {
  return [
    'min-width: 220px',
    'padding: 12px 18px',
    'font-size: 15px',
    'font-family: inherit',
    'color: #e6f0ff',
    'background: rgba(20, 28, 44, 0.9)',
    'border: 1px solid rgba(120, 160, 220, 0.45)',
    'border-radius: 6px',
    `cursor: ${enabled ? 'pointer' : 'not-allowed'}`,
    `opacity: ${enabled ? '1' : '0.45'}`,
  ].join('; ');
}

const ERROR_STYLE = ['margin: 0', 'font-size: 13px', 'color: #e08a8a', 'text-align: center'].join(
  '; ',
);

const BACK_STYLE = [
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

// -----------------------------------------------------------------------------
// View.
// -----------------------------------------------------------------------------

export type JoinRoomScreenProps = {
  // May return a Promise; the screen awaits it and shows the rejection message
  // in the `error` state (re-enabling the input). `turnstileToken` is the
  // human-verification token (SECURITY) the controller carries on the JOIN
  // upgrade.
  readonly onConnect: (roomId: string, turnstileToken: string) => void | Promise<void>;
  // Back to the root menu.
  readonly onBack?: () => void;
};

export function JoinRoomScreen(props: JoinRoomScreenProps): JSX.Element {
  const [roomId, setRoomId] = createSignal('');
  const [phase, setPhase] = createSignal<JoinPhase>('idle');
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
  // The Turnstile token (SECURITY) — Connect is gated until it arrives. With no
  // site key configured the widget emits a dummy token on mount, so dev/CI is
  // never blocked. `resetTurnstile` refreshes the (single-use) token after a
  // failed attempt consumed it.
  const [turnstileToken, setTurnstileToken] = createSignal<string | null>(null);
  let resetTurnstile: (() => void) | undefined;

  const submittable = (): boolean =>
    phase() !== 'connecting' && canSubmitRoomId(roomId()) && turnstileToken() !== null;

  const submit = (): void => {
    const token = turnstileToken();
    if (!submittable() || token === null) return;
    audioBus.emit('ui.menuButton', {});
    setErrorMessage(null);
    setPhase('connecting');
    const result = props.onConnect(roomId().trim().toUpperCase(), token);
    if (result && typeof (result as Promise<void>).then === 'function') {
      (result as Promise<void>).then(
        () => {
          // Success: the controller navigated to JoinConfirmScreen; this
          // component unmounts. Nothing to do.
        },
        (err: unknown) => {
          setPhase('error');
          setErrorMessage(err instanceof Error ? err.message : String(err));
          // The token was consumed by the failed connect — get a fresh one so a
          // retry is not blocked / rejected as a replay.
          setTurnstileToken(null);
          resetTurnstile?.();
        },
      );
    }
  };

  return html`
    <div data-testid=${JOIN_ROOM_TESTID} style=${CARD_STYLE}>
      ${props.onBack !== undefined
        ? (html`
            <button
              type="button"
              data-testid=${JOIN_ROOM_BACK_TESTID}
              style=${BACK_STYLE}
              onClick=${(): void => {
                audioBus.emit('ui.menuButton', {});
                props.onBack?.();
              }}
            >
              ← Back
            </button>
          ` as unknown as JSX.Element)
        : null}
      <h1 style=${TITLE_STYLE}>${JOINING.title}</h1>
      <input
        data-testid=${JOIN_ROOM_INPUT_TESTID}
        style=${INPUT_STYLE}
        type="text"
        placeholder=${JOINING.codeHint}
        maxlength="6"
        autocomplete="off"
        spellcheck="false"
        disabled=${(): boolean => phase() === 'connecting'}
        value=${roomId}
        onInput=${(e: InputEvent): void => {
          setRoomId((e.currentTarget as HTMLInputElement).value);
        }}
        onKeyDown=${(e: KeyboardEvent): void => {
          if (e.key === 'Enter') submit();
        }}
      />
      ${TurnstileWidget({
        onToken: (token: string): void => {
          setTurnstileToken(token);
        },
        onExpire: (): void => {
          setTurnstileToken(null);
        },
        onControls: ({ reset }): void => {
          resetTurnstile = reset;
        },
      })}
      <button
        type="button"
        data-testid=${JOIN_ROOM_CONNECT_TESTID}
        disabled=${(): boolean => !submittable()}
        style=${(): string => connectStyle(submittable())}
        onClick=${submit}
      >
        ${(): string => (phase() === 'connecting' ? 'Connecting…' : 'Connect')}
      </button>
      ${(): JSX.Element | null =>
        phase() === 'error' && errorMessage() !== null
          ? (html`<p data-testid=${JOIN_ROOM_ERROR_TESTID} style=${ERROR_STYLE}>
              ${errorMessage()}
            </p>` as unknown as JSX.Element)
          : null}
    </div>
  ` as unknown as JSX.Element;
}
