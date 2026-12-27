// What every scene draws on and is timed by: the canvas, the clock and the frame counter. Made when
// the first scene starts, so the menu needs neither Three.js nor a WebGL context.

import { registerAllAssets } from '@assets/index';
import {
  bootstrapBattleSfx,
  bootstrapBuildSfx,
  bootstrapCaptureSfx,
  bootstrapGalaxySfx,
} from '@audio/index';
import { createClock, type Clock } from '@core/clock';
import { createKeepAliveScheduler } from '@core/keepAliveScheduler';
import { createWorkerTicker } from '@core/workerTicker';
import { createRenderer } from '@render/renderer';
import { createStats } from '@render/stats';

export type Stage = {
  readonly root: HTMLElement;
  readonly renderer: ReturnType<typeof createRenderer>;
  readonly stats: ReturnType<typeof createStats>;
  readonly clock: Clock;
  /** Start the clock. `keepAliveWhenHidden` keeps it going while the tab is in the background. */
  start(opts?: { readonly keepAliveWhenHidden: boolean }): void;
  /** Go back to pausing while the tab is in the background. */
  pauseWhenHidden(): void;
};

let stage: Stage | null = null;

/** The page's one stage, made at the first call. */
export function getStage(): Stage {
  stage ??= createStage();
  return stage;
}

function createStage(): Stage {
  registerAllAssets();

  // The sound listeners must be there before the first tick or click can make a sound: weapons and
  // explosions, selection and routes, the build queue, captures. (The menu's own are in main.ts.)
  bootstrapBattleSfx();
  bootstrapGalaxySfx();
  bootstrapBuildSfx();
  bootstrapCaptureSfx();

  const root = document.getElementById('app');
  if (!root) throw new Error('#app mount point missing from index.html');

  const renderer = createRenderer();
  root.appendChild(renderer.domElement);

  const stats = createStats();
  if (stats) document.body.appendChild(stats.dom);

  // Drive the clock's frame loop through the keep-alive scheduler: rAF while the
  // tab is visible, a Web Worker tick while it's hidden. This is what lets an MP
  // session keep broadcasting lockstep packets when the host/guest backgrounds
  // their tab — rAF is paused in background tabs, which would otherwise stall the
  // remote peer's gate (see the visibilitychange handler below). `now` keeps its
  // default (performance.now); only the frame-driving `schedule` changes.
  const frameScheduler = createKeepAliveScheduler({ createTicker: createWorkerTicker });
  const clock = createClock({ schedule: frameScheduler.schedule });
  // The clock only runs once a scene has started it (`start`). A free-running clock
  // advances `currentTick` with no Session gating it: the gate's start tick would no
  // longer match the AI peer's tick-0 warmup and the sim would stall at tick 0.
  let clockShouldRun = false;
  // MP only: keep the clock RUNNING while the tab is hidden (the keep-alive
  // scheduler drives it from a Web Worker) so the lockstep broadcast continues and
  // the remote peer doesn't stall. Single-player leaves this false and pauses on
  // hide (don't bank wall-clock time / burn CPU).
  let clockKeepAliveWhenHidden = false;

  // Pause the sim while the tab is hidden — SINGLE-PLAYER ONLY. rAF already
  // throttles in background tabs (architecture.md), but stopping the clock
  // guarantees the accumulator doesn't bank wall-clock time we'd then burn through
  // as a tick burst on return. start() resets lastTime and accumulator, so resume
  // is clean.
  //
  // MULTIPLAYER (clockKeepAliveWhenHidden): do NOT stop. The lockstep host
  // broadcasts one command packet per sim tick, and the remote peer's gate stalls
  // the instant those packets stop — so a backgrounded host/guest would freeze the
  // OTHER player. Instead we leave the clock running; the keep-alive scheduler
  // drives frame() from a Web Worker while hidden (rAF is paused in background
  // tabs), so the broadcast continues at ~30 Hz. The accumulator can't bank time
  // because the worker fires every ~tick, and even a throttled worker degrades to
  // shared slow-motion (lockstep keeps both peers on the same tick) — never a
  // desync, never a freeze.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (!clockKeepAliveWhenHidden) clock.stop();
    } else if (clockShouldRun) {
      // No-op if MP never stopped (start() bails while running, so no accumulator
      // reset); a genuine SP resume resets lastTime + accumulator cleanly.
      clock.start();
    }
  });

  return {
    root,
    renderer,
    stats,
    clock,
    start(opts = { keepAliveWhenHidden: false }): void {
      clockShouldRun = true;
      clockKeepAliveWhenHidden = opts.keepAliveWhenHidden;
      clock.start();
    },
    pauseWhenHidden(): void {
      clockKeepAliveWhenHidden = false;
    },
  };
}
