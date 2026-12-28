// CreateRoomScreen — where the host of an online game waits (lobby.md).
//
// A dumb, controlled screen: it renders the `peerStatus` prop and never owns
// signaling state itself. The orchestration (driving `peerStatus` from the
// signaling client, bootstrapping on `connected`) lives in
// `signalingController.ts` + `MultiplayerFlow.ts`, which re-render this
// component reactively. The host's choices were already made upstream
// (Era → Faction → Mode), so this screen only reports connection progress.
//
//   | peerStatus  | UI                                           |
//   | opening     | status line only                             |
//   | waiting     | room code + buttons to copy the link or code |
//   | connecting  | status line only; nothing to copy            |
//   | connected   | status line (transitions out within a tick)  |
//   | error       | error detail + back button                   |
//
// `onCancel` is the single exit callback. The back button of the error state
// uses it too; the controller decides where back lands (mode pick or main menu)
// by inspecting the status.
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import { createSignal, type JSX } from 'solid-js';
import html from 'solid-js/html';

import { audioBus } from '@audio/bus';
import { HOSTING } from '@content/text/connection';
import { inviteLink } from '@net/invite';

import { cardSize } from './cardSize';
import type { HostPeerStatus } from './signalingController';

export const CREATE_ROOM_TESTID = 'create-room-screen';
export const CREATE_ROOM_COPY_LINK_TESTID = 'create-room-copy-link';
export const CREATE_ROOM_COPY_TESTID = 'create-room-copy';
export const CREATE_ROOM_CANCEL_TESTID = 'create-room-cancel';

// -----------------------------------------------------------------------------
// Pure status → copy projection — Node-testable (no DOM, no Solid).
// -----------------------------------------------------------------------------

// The status-line text the screen shows for each `peerStatus`. Extracted so the
// "right copy per state" guarantee is a pure assertion (docs/deployment.md: `src/ui/**`
// rendering is coverage-exempt — `solid-js/html` resolves to the SSR stub under
// Vitest, so the strings are verified here, not by scraping DOM).
export function createRoomStatusLine(status: HostPeerStatus, errorMessage?: string | null): string {
  switch (status) {
    case 'opening':
      return HOSTING.opening;
    case 'waiting':
      return HOSTING.waiting;
    case 'connecting':
      return HOSTING.connecting;
    case 'connected':
      return HOSTING.connected;
    case 'error':
      return errorMessage ?? HOSTING.failed;
  }
}

/** The room ID + copy button are shown only while `waiting`. */
export function showsRoomId(status: HostPeerStatus): boolean {
  return status === 'waiting';
}

// -----------------------------------------------------------------------------
// Styling — consistent with the lobby card (LobbyRoot.ts).
// -----------------------------------------------------------------------------

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 16px',
  ...cardSize(440),
  'background: rgba(12, 16, 26, 0.92)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
].join('; ');

const TITLE_STYLE = [
  'margin: 0',
  'font-size: 18px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'text-align: center',
  'color: #c8d2e0',
].join('; ');

const ROOM_ID_STYLE = [
  'font-family: inherit',
  'font-size: 30px',
  'font-weight: 700',
  'letter-spacing: 0.32em',
  'text-align: center',
  'padding: 12px 8px 12px 18px', // extra left so the letter-spacing stays centred
  'color: #e6f0ff',
  'background: rgba(8, 12, 20, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.4)',
  'border-radius: 8px',
  'user-select: all',
].join('; ');

const STATUS_STYLE = [
  'margin: 0',
  'font-size: 14px',
  'line-height: 1.5',
  'text-align: center',
  'text-wrap: balance',
  'color: rgba(200, 210, 224, 0.85)',
].join('; ');

const ERROR_STYLE = ['margin: 0', 'font-size: 14px', 'text-align: center', 'color: #e08a8a'].join(
  '; ',
);

const BUTTON_STYLE = [
  'min-width: 220px',
  'padding: 10px 18px',
  'font-size: 14px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

const CANCEL_STYLE = [
  'align-self: center',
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

export type CreateRoomScreenProps = {
  // The current room ID (shown while `waiting`). Empty string before `created`.
  readonly roomId: string;
  // The live connection status (lobby.md).
  readonly peerStatus: HostPeerStatus;
  // Cancel, or back after an error: tears down the room + WebRtcPeer.
  readonly onCancel: () => void;
  // Error detail shown in the `error` state (defaults to the generic string).
  readonly errorMessage?: string | null;
};

/** A button that copies something and then says for a moment whether it did. */
function copyButton(testid: string, label: string, text: () => string): JSX.Element {
  const [shown, setShown] = createSignal(label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const say = (result: string): void => {
    clearTimeout(timer);
    setShown(result);
    timer = setTimeout(() => setShown(label), 2000);
  };
  const copy = async (): Promise<void> => {
    try {
      // Browsers only have the clipboard on pages with https and on localhost.
      await navigator.clipboard.writeText(text());
      say(HOSTING.copied);
    } catch {
      say(HOSTING.copyFailed);
    }
  };
  return html`
    <button
      type="button"
      data-testid=${testid}
      style=${BUTTON_STYLE}
      onClick=${(): void => {
        audioBus.emit('ui.menuButton', {});
        void copy();
      }}
    >
      ${shown}
    </button>
  ` as unknown as JSX.Element;
}

export function CreateRoomScreen(props: CreateRoomScreenProps): JSX.Element {
  const status = props.peerStatus;
  const isError = status === 'error';
  const cancelLabel = isError ? 'Back to lobby' : 'Cancel';

  return html`
    <div data-testid=${CREATE_ROOM_TESTID} data-status=${status} style=${CARD_STYLE}>
      <h1 style=${TITLE_STYLE}>${HOSTING.title}</h1>
      ${showsRoomId(status)
        ? (html`
            <div style=${ROOM_ID_STYLE} data-testid="create-room-id">${props.roomId}</div>
            ${copyButton(CREATE_ROOM_COPY_LINK_TESTID, HOSTING.copyLink, () =>
              inviteLink(location.href, props.roomId),
            )}
            ${copyButton(CREATE_ROOM_COPY_TESTID, HOSTING.copyCode, () => props.roomId)}
          ` as unknown as JSX.Element)
        : null}
      <p style=${isError ? ERROR_STYLE : STATUS_STYLE}>
        ${createRoomStatusLine(status, props.errorMessage)}
      </p>
      <button
        type="button"
        data-testid=${CREATE_ROOM_CANCEL_TESTID}
        style=${CANCEL_STYLE}
        onClick=${(): void => {
          audioBus.emit('ui.menuButton', {});
          props.onCancel();
        }}
      >
        ${cancelLabel}
      </button>
    </div>
  ` as unknown as JSX.Element;
}
