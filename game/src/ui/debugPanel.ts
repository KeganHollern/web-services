// Developer debug panel for the battle sandbox. It uses lil-gui.
//
// **EXPLICITLY no player commands.** Battles run by themselves, and
// players can only watch them. This panel is a *developer* tool —
// pause/step/reset/spawn are scene-host operations, not Session.submit
// commands.
//
// Why everything goes through callbacks and not direct refs to clock /
// scene:
//   - `reset` rebuilds the BattleScene; the panel can't hold a stale
//     reference to the previous scene's `spawnRandomShips`. Callbacks
//     close over the host's getter so `spawnIntoFaction` always
//     dispatches to the *current* scene.
//   - Test seam: a host can supply stub callbacks and verify the
//     panel-controller wiring without instantiating a real `Clock`,
//     `BattleScene`, or `Session`.
//
// Why pause is a separate boolean from the multiplier:
//   - The clock's `SpeedMultiplier` union is `0 | 1 | 2 | 4`. `0` is
//     pause (clock.ts header). The lil-gui dropdown only surfaces 1×/2×/4×
//     so the player can pick a speed without conflating it with pause —
//     that mirrors the v1 galaxy time-control bar from
//     galaxy-commands.md (pause + 1×/2×/4× as four distinct UI atoms).
//     Resuming from pause restores the last-selected non-zero multiplier;
//     changing the multiplier while paused does NOT auto-resume.

import GUI from 'lil-gui';

import type { FactionId } from '@core/types';

// 0.2× is the slow-motion debug aid for visually tracking projectile travel
// and hit resolution; sim ticks still fire at fixed `dtMs` step (clock.ts
// header) so determinism is preserved — only wall-clock pacing changes.
export type DebugMultiplier = 0.2 | 1 | 2 | 4;

export type DebugPanelOpts = {
  // Stable list of factions the spawn-into-faction control row renders
  // for. Sorted ascending internally so panel row order is reproducible.
  readonly factionIds: readonly FactionId[];
  // Pause toggle. `setPaused(true)` sends the clock to multiplier=0;
  // `setPaused(false)` restores the last non-zero multiplier the user
  // selected (which the host wires from `clock.getMultiplier()` /
  // a remembered value).
  isPaused(): boolean;
  setPaused(paused: boolean): void;
  // Speed multiplier — only the non-paused values. Selecting a new
  // multiplier while paused must NOT auto-resume; the host preserves
  // the pause state and applies the speed on next resume.
  getMultiplier(): DebugMultiplier;
  setMultiplier(m: DebugMultiplier): void;
  // Single-step. The host should make this a no-op when the sim isn't
  // paused (or simply trust the clock's `step()` semantics — see
  // clock.ts header). The panel doesn't gate the call.
  step(): void;
  // Tear down the current BattleScene and re-spawn from the same
  // BattleConfig. Determinism check: same seed → same opening positions.
  reset(): void;
  // Drop `count` ships into the named faction. The host pipes this to
  // `BattleScene.spawnRandomShips({ faction: factionId })` against the
  // *current* scene (post-reset).
  spawnIntoFaction(factionId: FactionId, count: number): void;

  // Test seams — production never sets these.
  // Override the GUI factory; the smoke test passes a fake to inspect
  // controller wiring without rendering DOM.
  guiFactory?: () => GUI;
  // Override the panel title (defaults to 'BattleScene Debug').
  title?: string;
};

export type DebugPanel = {
  readonly gui: GUI;
  dispose(): void;
};

const DEFAULT_TITLE = 'BattleScene Debug';
const DEFAULT_SPAWN_COUNT = 5;
const SPAWN_COUNT_MIN = 1;
const SPAWN_COUNT_MAX = 200;

export function createDebugPanel(opts: DebugPanelOpts): DebugPanel {
  const gui = opts.guiFactory?.() ?? new GUI({ title: opts.title ?? DEFAULT_TITLE });

  const sim = gui.addFolder('Sim');
  // Initial readouts come from the host so the panel reflects current state
  // when first mounted (e.g., if the host opens at multiplier=2, the panel
  // shows 2×, not 1×).
  const simState = {
    paused: opts.isPaused(),
    multiplier: opts.getMultiplier() as DebugMultiplier,
    step: () => opts.step(),
    reset: () => opts.reset(),
  };
  sim
    .add(simState, 'paused')
    .name('Pause')
    .onChange((v: boolean) => opts.setPaused(v));
  sim
    .add(simState, 'multiplier', { '0.2×': 0.2, '1×': 1, '2×': 2, '4×': 4 })
    .name('Speed')
    .onChange((v: DebugMultiplier) => opts.setMultiplier(v));
  sim.add(simState, 'step').name('Step one tick');
  sim.add(simState, 'reset').name('Reset scene');

  // Spawn folder — one row per faction. Sorted by id for stable panel
  // layout regardless of caller order; matches state.ts's ascending sort.
  const spawn = gui.addFolder('Spawn');
  const sortedFactions = [...opts.factionIds].sort();
  for (const factionId of sortedFactions) {
    const sub = spawn.addFolder(factionId);
    const rowState = {
      count: DEFAULT_SPAWN_COUNT,
      spawn: () => opts.spawnIntoFaction(factionId, rowState.count),
    };
    sub.add(rowState, 'count', SPAWN_COUNT_MIN, SPAWN_COUNT_MAX, 1).name('count');
    sub.add(rowState, 'spawn').name(`Spawn into ${factionId}`);
  }

  let disposed = false;
  return {
    gui,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      gui.destroy();
    },
  };
}
