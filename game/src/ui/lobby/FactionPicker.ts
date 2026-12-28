// FactionPicker — step 2 of the New Game flow, also reused by the Load flow
// (lobby.md).
//
// Renders the two factions of the selected era as single-select tiles.
//
//   | Visible state         | Trigger                          |
//   | none-selected         | initial entry without default    |
//   | selected(factionId)   | tile clicked, or default applied  |
//
//   Continue button enabled only when `selected`. Continue emits
//   `commit(factionId)`.
//
// `defaultFactionId` is honored if provided (used by `LoadSaveFlow` to default
// to the saved host's faction); the New Game flow passes none, so the player
// must pick. The default-selection logic is the pure `initialFactionSelection`
// so "honors defaultFactionId" is a Node-testable assertion (docs/deployment.md:
// `src/ui/**` rendering is coverage-exempt — `solid-js/html` resolves to the
// SSR stub under Vitest).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import { createSignal, type JSX } from 'solid-js';
import html from 'solid-js/html';

import type { EraDefinition, EraFaction } from '@core/eras';
import type { FactionId } from '@core/types';

import { audioBus } from '@audio/bus';

import { sideAbout, sideText } from '../sideText';

export const FACTION_PICKER_TESTID = 'faction-picker';
export const FACTION_CONTINUE_TESTID = 'faction-continue';
export const factionTileTestId = (factionId: FactionId): string => `faction-tile-${factionId}`;

// -----------------------------------------------------------------------------
// Pure default-selection — Node-testable.
// -----------------------------------------------------------------------------

/**
 * The faction selected on entry: the `defaultFactionId` if it is a real
 * faction of this era, otherwise `null` (none-selected — the player must
 * pick). Guarding against an unknown id keeps a stale save's faction (whose id
 * isn't in the era) from leaving the picker stuck on an unselectable value.
 */
export function initialFactionSelection(
  era: EraDefinition,
  defaultFactionId?: FactionId,
): FactionId | null {
  if (defaultFactionId !== undefined && era.factions.some((f) => f.id === defaultFactionId)) {
    return defaultFactionId;
  }
  return null;
}

// -----------------------------------------------------------------------------
// Styling — consistent with EraPicker.ts.
// -----------------------------------------------------------------------------

const COLUMN_STYLE = ['display: flex', 'flex-direction: column', 'gap: 12px'].join('; ');

const TILE_ROW_STYLE = ['display: flex', 'flex-direction: column', 'gap: 10px'].join('; ');

function factionTileStyle(selected: boolean, color: string): string {
  return [
    'display: flex',
    'align-items: flex-start',
    'gap: 12px',
    'text-align: left',
    'padding: 14px 16px',
    'font-family: inherit',
    'font-size: 16px',
    'color: #e6f0ff',
    'background: rgba(20, 28, 44, 0.9)',
    // Selected tile borders in the faction's own color; unselected stays the
    // neutral blue accent.
    `border: 2px solid ${selected ? color : 'rgba(120, 160, 220, 0.4)'}`,
    'border-radius: 6px',
    'cursor: pointer',
  ].join('; ');
}

function swatchStyle(color: string): string {
  return [
    'flex: 0 0 auto',
    'width: 16px',
    'height: 16px',
    'margin-top: 2px',
    'border-radius: 50%',
    `background: ${color}`,
    'border: 1px solid rgba(255, 255, 255, 0.25)',
  ].join('; ');
}

const SIDE_TEXT_STYLE = ['display: flex', 'flex-direction: column', 'gap: 5px'].join('; ');

const SIDE_ABOUT_STYLE = [
  'font-size: 13px',
  'line-height: 1.5',
  'text-wrap: pretty',
  'color: rgba(200, 210, 224, 0.8)',
].join('; ');

function continueStyle(enabled: boolean): string {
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

// -----------------------------------------------------------------------------
// View.
// -----------------------------------------------------------------------------

export type FactionPickerProps = {
  // The selected era — supplies the two factions to render.
  readonly era: EraDefinition;
  // Optional pre-selection (LoadSaveFlow passes the saved host faction).
  readonly defaultFactionId?: FactionId;
  // Emitted by Continue once a faction is selected.
  readonly onCommit: (factionId: FactionId) => void;
};

export function FactionPicker(props: FactionPickerProps): JSX.Element {
  const [selected, setSelected] = createSignal<FactionId | null>(
    initialFactionSelection(props.era, props.defaultFactionId),
  );

  const onContinue = (): void => {
    const id = selected();
    if (id === null) return; // Continue is disabled here, belt-and-braces.
    audioBus.emit('ui.menuButton', {});
    props.onCommit(id);
  };

  return html`
    <div data-testid=${FACTION_PICKER_TESTID} style=${COLUMN_STYLE}>
      <div style=${TILE_ROW_STYLE}>
        ${props.era.factions.map(
          (faction: EraFaction) => html`
            <button
              type="button"
              data-testid=${factionTileTestId(faction.id)}
              data-selected=${(): string => String(selected() === faction.id)}
              style=${(): string => factionTileStyle(selected() === faction.id, faction.color)}
              onClick=${(): void => {
                audioBus.emit('ui.menuButton', {});
                setSelected(faction.id);
              }}
            >
              <span style=${swatchStyle(faction.color)}></span>
              <span style=${SIDE_TEXT_STYLE}>
                <strong>${sideText(faction.id, faction.name).title}</strong>
                <span style=${SIDE_ABOUT_STYLE}>${sideAbout(faction.id)}</span>
              </span>
            </button>
          `,
        )}
      </div>
      <button
        type="button"
        data-testid=${FACTION_CONTINUE_TESTID}
        disabled=${(): boolean => selected() === null}
        style=${(): string => continueStyle(selected() !== null)}
        onClick=${onContinue}
      >
        Continue
      </button>
    </div>
  ` as unknown as JSX.Element;
}
