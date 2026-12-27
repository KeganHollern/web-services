// DifficultyPicker — the SP-only AI difficulty step of the New Game flow
// (pushed after the player chooses Single Player in ModePicker).
//
// Renders the three AI difficulty presets (ai.md / src/ai/presets.ts) as
// single-select tiles, mirroring FactionPicker's shape: tiles + a Continue
// button, with a default pre-selected so Continue is immediately enabled.
//
// The three internal preset keys are `easy` / `normal` / `hard`; the middle
// tier is displayed as **Medium**, while its key is `normal` in saves and in
// the bootstrap. The default-selection logic is the pure
// `initialDifficultySelection` so "defaults to Medium" is a Node-testable
// assertion (docs/deployment.md: `src/ui/**` rendering is coverage-exempt —
// `solid-js/html` resolves to the SSR stub under Vitest).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import { createSignal, type JSX } from 'solid-js';
import html from 'solid-js/html';

import { presets, type AiDifficultyPresetName } from '@ai/presets';

import { audioBus } from '@audio/bus';
import { DIFFICULTIES, START_GAME } from '@content/text/menus';

export const DIFFICULTY_PICKER_TESTID = 'difficulty-picker';
export const DIFFICULTY_CONTINUE_TESTID = 'difficulty-continue';
export const difficultyTileTestId = (name: AiDifficultyPresetName): string =>
  `difficulty-tile-${name}`;

// -----------------------------------------------------------------------------
// Tier presentation — player-facing label + one-line blurb per preset key.
// Ordered easy → hard so the tiles render in difficulty order regardless of the
// preset record's key order. Every tier uses the commander; the differences
// are reaction cadence and opening credits, not separate tactical rules.
// -----------------------------------------------------------------------------

type DifficultyTier = {
  readonly name: AiDifficultyPresetName;
  readonly label: string;
  readonly blurb: string;
};

const tier = (name: AiDifficultyPresetName): DifficultyTier => ({
  name,
  label: DIFFICULTIES[name].label,
  blurb: DIFFICULTIES[name].blurb({ credits: Math.abs(presets[name].startingCreditsBonus) }),
});

export const DIFFICULTY_TIERS: readonly DifficultyTier[] = [
  tier('easy'),
  tier('normal'),
  tier('hard'),
];

// The default pre-selected tier on entry. Medium (`normal`) — the same preset
// the bootstrap falls back to (`DEFAULT_AI_DIFFICULTY`), so picking nothing and
// hitting Continue gives the usual opponent.
export const DEFAULT_DIFFICULTY_SELECTION: AiDifficultyPresetName = 'normal';

// -----------------------------------------------------------------------------
// Pure default-selection — Node-testable.
// -----------------------------------------------------------------------------

/**
 * The difficulty selected on entry. `defaultDifficulty` if it is a known tier,
 * otherwise the Medium default. Parallels `initialFactionSelection` so the
 * picker always boots on a valid, Continue-enabled selection.
 */
export function initialDifficultySelection(
  defaultDifficulty?: AiDifficultyPresetName,
): AiDifficultyPresetName {
  if (
    defaultDifficulty !== undefined &&
    DIFFICULTY_TIERS.some((t) => t.name === defaultDifficulty)
  ) {
    return defaultDifficulty;
  }
  return DEFAULT_DIFFICULTY_SELECTION;
}

// -----------------------------------------------------------------------------
// Styling — consistent with FactionPicker.ts.
// -----------------------------------------------------------------------------

const COLUMN_STYLE = ['display: flex', 'flex-direction: column', 'gap: 12px'].join('; ');

const TILE_ROW_STYLE = ['display: flex', 'flex-direction: column', 'gap: 10px'].join('; ');

function difficultyTileStyle(selected: boolean): string {
  return [
    'display: flex',
    'flex-direction: column',
    'align-items: flex-start',
    'gap: 4px',
    'text-align: left',
    'min-width: 280px',
    'padding: 12px 16px',
    'font-family: inherit',
    'font-size: 15px',
    'color: #e6f0ff',
    'background: rgba(20, 28, 44, 0.9)',
    `border: 2px solid ${selected ? 'rgba(150, 190, 255, 0.95)' : 'rgba(120, 160, 220, 0.4)'}`,
    'border-radius: 6px',
    'cursor: pointer',
  ].join('; ');
}

const TILE_LABEL_STYLE = ['font-weight: 700', 'letter-spacing: 0.03em'].join('; ');

const TILE_BLURB_STYLE = ['font-size: 12px', 'color: rgba(200, 210, 224, 0.7)'].join('; ');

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

export type DifficultyPickerProps = {
  // Optional pre-selection; defaults to Medium when absent/unknown.
  readonly defaultDifficulty?: AiDifficultyPresetName;
  // Emitted by Continue with the chosen preset name.
  readonly onCommit: (name: AiDifficultyPresetName) => void;
};

export function DifficultyPicker(props: DifficultyPickerProps): JSX.Element {
  const [selected, setSelected] = createSignal<AiDifficultyPresetName>(
    initialDifficultySelection(props.defaultDifficulty),
  );

  const onContinue = (): void => {
    audioBus.emit('ui.menuButton', {});
    props.onCommit(selected());
  };

  return html`
    <div data-testid=${DIFFICULTY_PICKER_TESTID} style=${COLUMN_STYLE}>
      <div style=${TILE_ROW_STYLE}>
        ${DIFFICULTY_TIERS.map(
          (tier: DifficultyTier) => html`
            <button
              type="button"
              data-testid=${difficultyTileTestId(tier.name)}
              data-selected=${(): string => String(selected() === tier.name)}
              aria-pressed=${(): boolean => selected() === tier.name}
              style=${(): string => difficultyTileStyle(selected() === tier.name)}
              onClick=${(): void => {
                audioBus.emit('ui.menuButton', {});
                setSelected(tier.name);
              }}
            >
              <span style=${TILE_LABEL_STYLE}>${tier.label}</span>
              <span style=${TILE_BLURB_STYLE}>${tier.blurb}</span>
            </button>
          `,
        )}
      </div>
      <button
        type="button"
        data-testid=${DIFFICULTY_CONTINUE_TESTID}
        style=${(): string => continueStyle(true)}
        onClick=${onContinue}
      >
        ${START_GAME}
      </button>
    </div>
  ` as unknown as JSX.Element;
}
