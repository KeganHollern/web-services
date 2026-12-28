// Logs a `BattleResult` to the console, for a battle without a galaxy.
//
// What this module is:
//   A listener for the `onResult` option of the BattleScene
//   (`battle/scene.ts`). It uses `console.info`, so it shows in browser
//   consoles and headless test runs alike. In a game,
//   `battleResultHandler.ts` takes its place and folds the survivors back
//   into the galaxy.
//
// Why this lives in `galaxy/` (not `battle/`):
//   The seam is *galaxy-scoped* — it represents what the galaxy layer
//   does when a battle resolves.
//
// Determinism:
//   `console.info` is excluded from the per-tick state hash (determinism.md
//   — only the sim layers contribute to the hash). The logger is a pure
//   render-side observer, identical to the audio mitt bus's role (audio.md).
//   v1 has no return channel from the logger back into the sim.

import type { BattleResult } from '@core/types';

// Pretty-print a `BattleResult` to the console. Survivor counts per
// faction are summarised inline so a developer eyeballing the console can
// confirm the auto-resolve outcome without expanding the object.
//
// Returns the survivor count summary so unit tests can assert the log
// payload shape without intercepting `console.info` directly.
export function logBattleResult(result: BattleResult): {
  readonly encounterId: string;
  readonly outcome: BattleResult['outcome'];
  readonly durationTicks: number;
  readonly survivorCounts: Readonly<Record<string, number>>;
} {
  const survivorCounts: Record<string, number> = {};
  for (const side of result.survivors) {
    survivorCounts[side.factionId] = side.ships.length;
  }
  const summary = {
    encounterId: result.encounterId,
    outcome: result.outcome,
    durationTicks: result.durationTicks,
    survivorCounts,
  };
  // Intentional dev-facing log.
  console.info('[galaxy] BattleResult', summary);
  return summary;
}
