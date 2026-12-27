// All difficulty levels share the commander planner. Difficulty changes its
// reaction cadence and starting credits, keeping the same tactical capability.
// Cadence jitter comes from the session-seeded RNG; no wall clock is used.

export type AiDifficultyPresetName = 'easy' | 'normal' | 'hard';

export type AiDifficultyPreset = {
  // One evaluation per cadenceK committed ticks, with seeded ± jitter.
  readonly cadenceK: number;
  readonly cadenceJitterTicks: number;
  // Applied only to the AI faction when starting a new single-player game.
  readonly startingCreditsBonus: number;
  // Reserved for future fog of war; all shipped presets use full information.
  readonly perfectInfo: boolean;
};

// Preserve the existing difficulty curve's timing and opening economy.
// At 30 Hz, Easy reacts every 5.7–7.7s, Medium every 1.3–2.7s, Hard 0.57–0.77s.
export const presets: Readonly<Record<AiDifficultyPresetName, AiDifficultyPreset>> = {
  easy: {
    cadenceK: 200,
    cadenceJitterTicks: 30,
    startingCreditsBonus: -100,
    perfectInfo: true,
  },
  normal: {
    cadenceK: 60,
    cadenceJitterTicks: 20,
    startingCreditsBonus: 75,
    perfectInfo: true,
  },
  hard: {
    cadenceK: 20,
    cadenceJitterTicks: 3,
    startingCreditsBonus: 600,
    perfectInfo: true,
  },
};

// Medium is the lobby default and the fallback for saves without a difficulty.
export const DEFAULT_AI_DIFFICULTY: AiDifficultyPresetName = 'normal';

// Leave other factions untouched and floor the AI's opening credits at zero.
// Loaded saves already contain their credits and must not reapply this bonus.
export function applyAiStartingCreditsBonus<
  G extends {
    readonly factions: ReadonlyArray<{ readonly id: string; readonly credits: number }>;
  },
>(galaxy: G, aiFactionId: string, bonus: number): G {
  if (bonus === 0) return galaxy;
  return {
    ...galaxy,
    factions: galaxy.factions.map((f) =>
      f.id === aiFactionId ? { ...f, credits: Math.max(0, f.credits + bonus) } : f,
    ),
  };
}
