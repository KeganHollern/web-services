// JoinConfirmScreen — the guest of an online game sees what the host has chosen
// (lobby.md).
//
// It shows the game, the host's side and the guest's side while the two
// browsers connect. The game then starts by itself. No editable fields — the host is authoritative on era +
// faction, so the guest only confirms. Cancel disconnects and returns to
// `mp/guest-join`.
//
// The screen also has an error state: if the host's `WebRtcPeer` closes before
// the start, it says so and offers a way back to the main menu. The
// `errorMessage` prop drives it (the controller sets it from the signaling
// `onClosed`); when null the screen shows the waiting confirmation.
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { findEra } from '@core/eras';
import type { EraId, FactionId } from '@core/types';

import { audioBus } from '@audio/bus';
import { JOINING } from '@content/text/connection';

import { sideText } from '../sideText';
import { cardSize } from './cardSize';

export const JOIN_CONFIRM_TESTID = 'join-confirm-screen';
export const JOIN_CONFIRM_CANCEL_TESTID = 'join-confirm-cancel';
export const JOIN_CONFIRM_DISMISS_TESTID = 'join-confirm-dismiss';

// -----------------------------------------------------------------------------
// Pure label projection — Node-testable (no DOM, no Solid).
// -----------------------------------------------------------------------------

export type JoinConfirmLabels = {
  readonly eraLabel: string;
  readonly hostName: string;
  readonly guestName: string;
};

/**
 * Resolve the era + faction ids to display labels. Reads the era registry so the
 * labels stay in lockstep with `@core/eras`. Falls back to the raw id when a
 * label is missing (defensive — the host is authoritative and only sends ids in
 * this build's registry, but a future / unknown id should still render something
 * rather than blank).
 */
export function formatJoinConfirm(
  era: EraId,
  hostFactionId: FactionId,
  guestFactionId: FactionId,
): JoinConfirmLabels {
  const def = findEra(era);
  return {
    eraLabel: def?.label ?? era,
    hostName: sideText(hostFactionId).title,
    guestName: sideText(guestFactionId).title,
  };
}

// -----------------------------------------------------------------------------
// Styling — consistent with the lobby card.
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

const ROW_STYLE = [
  'display: flex',
  'justify-content: space-between',
  'gap: 18px',
  'font-size: 14px',
  'color: #e6f0ff',
].join('; ');

const ROW_LABEL_STYLE = ['color: rgba(200, 210, 224, 0.6)'].join('; ');

const WAIT_STYLE = [
  'margin: 0',
  'font-size: 14px',
  'text-align: center',
  'color: rgba(200, 210, 224, 0.85)',
].join('; ');

const ERROR_STYLE = ['margin: 0', 'font-size: 14px', 'text-align: center', 'color: #e08a8a'].join(
  '; ',
);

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

export type JoinConfirmScreenProps = {
  // What the host has chosen, all read-only.
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId;
  // Why the connection to the host ended; null in the normal waiting state.
  readonly errorMessage?: string | null;
  // Waiting-state Cancel: disconnect + return to `mp/guest-join`.
  readonly onCancel: () => void;
  // Error-state dismiss: return to the main menu. Falls back to
  // `onCancel` if not provided.
  readonly onDismissError?: () => void;
};

function detailRow(label: string, value: string): JSX.Element {
  return html`
    <div style=${ROW_STYLE}>
      <span style=${ROW_LABEL_STYLE}>${label}</span>
      <span>${value}</span>
    </div>
  ` as unknown as JSX.Element;
}

export function JoinConfirmScreen(props: JoinConfirmScreenProps): JSX.Element {
  const isError = props.errorMessage !== undefined && props.errorMessage !== null;
  const labels = formatJoinConfirm(props.era, props.hostFactionId, props.guestFactionId);

  if (isError) {
    const dismiss = props.onDismissError ?? props.onCancel;
    return html`
      <div data-testid=${JOIN_CONFIRM_TESTID} data-state="error" style=${CARD_STYLE}>
        <h1 style=${TITLE_STYLE}>${JOINING.lostTitle}</h1>
        <p style=${ERROR_STYLE}>${props.errorMessage}</p>
        <button
          type="button"
          data-testid=${JOIN_CONFIRM_DISMISS_TESTID}
          style=${CANCEL_STYLE}
          onClick=${(): void => {
            audioBus.emit('ui.menuButton', {});
            dismiss();
          }}
        >
          Back to lobby
        </button>
      </div>
    ` as unknown as JSX.Element;
  }

  return html`
    <div data-testid=${JOIN_CONFIRM_TESTID} data-state="waiting" style=${CARD_STYLE}>
      <h1 style=${TITLE_STYLE}>${JOINING.confirmTitle}</h1>
      ${detailRow(JOINING.era, labels.eraLabel)} ${detailRow(JOINING.host, labels.hostName)}
      ${detailRow(JOINING.you, labels.guestName)}
      <p style=${WAIT_STYLE}>${JOINING.connecting}</p>
      <button
        type="button"
        data-testid=${JOIN_CONFIRM_CANCEL_TESTID}
        style=${CANCEL_STYLE}
        onClick=${(): void => {
          audioBus.emit('ui.menuButton', {});
          props.onCancel();
        }}
      >
        Cancel
      </button>
    </div>
  ` as unknown as JSX.Element;
}
