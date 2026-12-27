// DifficultyPicker default-selection tests (lobby new-game/difficulty step).
//
// Covers the pure `initialDifficultySelection` without rendering (docs/deployment.md:
// `src/ui/**` rendering is coverage-exempt; the pure helper is the testable
// seam). The tile table + default constant are asserted here so a future tier
// rename/addition has to update the test deliberately.

import { describe, expect, it } from 'vitest';

import { presets } from '@ai/presets';
import { DIFFICULTIES } from '@content/text/menus';

import {
  DEFAULT_DIFFICULTY_SELECTION,
  DIFFICULTY_TIERS,
  initialDifficultySelection,
} from '../DifficultyPicker';

describe('initialDifficultySelection', () => {
  it('defaults to Medium (normal) when no default is given', () => {
    expect(initialDifficultySelection()).toBe('normal');
    expect(DEFAULT_DIFFICULTY_SELECTION).toBe('normal');
  });

  it('honors a known default difficulty', () => {
    expect(initialDifficultySelection('easy')).toBe('easy');
    expect(initialDifficultySelection('hard')).toBe('hard');
  });
});

describe('DIFFICULTY_TIERS', () => {
  it('lists easy → normal → hard in difficulty order with player-facing labels', () => {
    expect(DIFFICULTY_TIERS.map((t) => t.name)).toEqual(['easy', 'normal', 'hard']);
    expect(DIFFICULTY_TIERS.map((t) => t.label)).toEqual([
      DIFFICULTIES.easy.label,
      DIFFICULTIES.normal.label,
      DIFFICULTIES.hard.label,
    ]);
  });

  it('names the credits the level really gives or takes, as a plain amount', () => {
    for (const { name, blurb } of DIFFICULTY_TIERS) {
      expect(blurb).toContain(` ${Math.abs(presets[name].startingCreditsBonus)} `);
    }
  });
});
