// EraPicker — step 1 of the New Game flow (lobby.md).
//
// Renders one tile per entry in the era registry (`@core/eras`). A click emits
// `select(eraId)`. Adding an era is an append to `ERA_REGISTRY`; this
// component maps over whatever it is handed.
//
// Why `solid-js/html` (not JSX): this project has no `vite-plugin-solid` / jsx
// tsconfig, so components use the `solid-js/html` template API.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { ERA_REGISTRY, type EraDefinition } from '@core/eras';
import type { EraId } from '@core/types';

import { audioBus } from '@audio/bus';
import { TUTORIAL_HINT } from '@content/text/menus';

// Test ids — exported so manual smoke + any future harness greps exact
// selectors (mirrors LOBBY_ROOT_TESTID etc.). The per-tile id is
// `era-tile-<eraId>`.
export const ERA_PICKER_TESTID = 'era-picker';
export const eraTileTestId = (eraId: EraId): string => `era-tile-${eraId}`;

// -----------------------------------------------------------------------------
// Styling — consistent with LobbyRoot.ts's dark monospace card.
// -----------------------------------------------------------------------------

const GRID_STYLE = ['display: flex', 'flex-direction: column', 'gap: 12px'].join('; ');

// The practice/tutorial tile is set apart from the full game: a divider + extra
// gap above it, a short caption, and a dashed (rather than solid) tile border so
// it reads as a learning mode.
const PRACTICE_GROUP_STYLE = [
  'display: flex',
  'flex-direction: column',
  'gap: 8px',
  'margin-top: 18px',
].join('; ');

const PRACTICE_DIVIDER_STYLE = [
  'height: 1px',
  'background: linear-gradient(90deg, transparent, rgba(120, 160, 220, 0.3), transparent)',
].join('; ');

const PRACTICE_CAPTION_STYLE = [
  'font-size: 11px',
  'letter-spacing: 0.08em',
  'text-transform: uppercase',
  'color: rgba(160, 175, 195, 0.6)',
].join('; ');

function tileStyle(practice: boolean): string {
  return [
    'display: flex',
    'flex-direction: column',
    'gap: 4px',
    'text-align: left',
    'padding: 14px 16px',
    'font-family: inherit',
    'color: #e6f0ff',
    `background: ${practice ? 'rgba(14, 18, 28, 0.7)' : 'rgba(20, 28, 44, 0.9)'}`,
    `border: ${practice ? '1px dashed rgba(120, 160, 220, 0.4)' : '1px solid rgba(120, 160, 220, 0.45)'}`,
    'border-radius: 6px',
    'cursor: pointer',
  ].join('; ');
}

const TILE_LABEL_STYLE = ['font-size: 16px', 'font-weight: 700', 'letter-spacing: 0.03em'].join(
  '; ',
);

const TILE_DESC_STYLE = [
  'font-size: 13px',
  'line-height: 1.5',
  'text-wrap: pretty',
  'color: rgba(200, 210, 224, 0.8)',
].join('; ');

// -----------------------------------------------------------------------------
// View.
// -----------------------------------------------------------------------------

export type EraPickerProps = {
  // Injectable for tests / future eras; defaults to the live registry.
  readonly registry?: readonly EraDefinition[];
  // The New Game flow advances to `new-game/faction` carrying this `eraId`.
  readonly onSelect: (eraId: EraId) => void;
};

export function EraPicker(props: EraPickerProps): JSX.Element {
  const eras = props.registry ?? ERA_REGISTRY;

  const renderTile = (era: EraDefinition, practice: boolean): JSX.Element =>
    html`
      <button
        type="button"
        data-testid=${eraTileTestId(era.id)}
        style=${tileStyle(practice)}
        onClick=${(): void => {
          audioBus.emit('ui.menuButton', {});
          props.onSelect(era.id);
        }}
      >
        <span style=${TILE_LABEL_STYLE}>${era.label}</span>
        <span style=${TILE_DESC_STYLE}>${era.description}</span>
      </button>
    ` as unknown as JSX.Element;

  return html`
    <div data-testid=${ERA_PICKER_TESTID} style=${GRID_STYLE}>
      ${eras.map((era) =>
        // The tutorial is a practice mode: render it set apart from the eras
        // above (divider + gap + caption + dashed tile).
        era.id === 'tutorial'
          ? (html`
              <div style=${PRACTICE_GROUP_STYLE}>
                <div style=${PRACTICE_DIVIDER_STYLE}></div>
                <span style=${PRACTICE_CAPTION_STYLE}>${TUTORIAL_HINT}</span>
                ${renderTile(era, true)}
              </div>
            ` as unknown as JSX.Element)
          : renderTile(era, false),
      )}
    </div>
  ` as unknown as JSX.Element;
}
