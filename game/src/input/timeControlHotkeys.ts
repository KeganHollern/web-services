// Time-control hotkeys.
//
// SPACE / `,` / `.` per docs/galaxy-commands.md: SPACE toggles pause;
// `,` decreases speed (4× → 2× → 1× → pause); `.` increases (pause → 1×
// → 2× → 4×). All three are **host-only** — non-host clients never bind
// these keys, since `Session.submit({ type: 'time-control' })` from a
// non-host would either be dropped at the reducer (defensive assertion,
// galaxy-commands.md) or, more cheaply, never enter the wire if the UI
// doesn't dispatch it. This module enforces the cheap path.
//
// What this module owns:
//   - The keyboard event listeners (SPACE / `,` / `.`).
//   - The mapping from key → next `TimeControlMultiplier`. SPACE's
//     "toggle" needs the **last non-pause** multiplier so a paused
//     player can SPACE back to whatever speed they were at — same
//     muscle-memory pattern the lil-gui debug panel uses (see
//     `main.ts`'s `lastNonZeroMultiplier`).
//   - The host-vs-non-host gate. The `disabled` accessor is checked on
//     each keypress — flipping it to `true` after construction (e.g.
//     in a future MP host-migration) immediately unbinds the
//     dispatch path with no re-attach round-trip.
//
// What this module does NOT own:
//   - The `Session.submit` call. The host wires `dispatch` to a
//     `submit({ scope: { kind: 'galaxy' }, type: 'time-control',
//     payload: { mode } })` thunk; this module emits the mode and
//     stays serialization-free for unit testing.
//   - The active multiplier readback. The bar's
//     `TimeControlBarState.multiplier` is the canonical reactive
//     surface; this module reads it via `getCurrent()` to compute
//     SPACE's toggle target and `,` / `.` step targets.
//
// Out of scope:
//   - The full galaxy keymap (`B` for build menu, `ESC` priority chain,
//     `1`-`9` reserved). Those are in galaxyKeymap.ts.

import type { TimeControlMultiplier } from '@ui/timeControlBar';

const SPEED_LADDER: readonly TimeControlMultiplier[] = [0, 1, 2, 4];

export type TimeControlHotkeysOpts = {
  // Reads the current multiplier (the bar's `state.multiplier()`
  // accessor, typically). Read each keypress, never cached, so the
  // hotkey path stays in lockstep with the bar's render state.
  readonly getCurrent: () => TimeControlMultiplier;
  // Submits a `time-control` command with the chosen multiplier. The
  // host wires this to `Session.submit`; tests pass a spy.
  readonly dispatch: (next: TimeControlMultiplier) => void;
  // Host-only gate. Returns `true` to ignore the keypress; non-host
  // clients pass `() => true`. Default: never disabled.
  readonly disabled?: () => boolean;
  // Test seam — defaults to `window`.
  readonly target?: Window | Document | HTMLElement;
  // Optional SHARED resume-target memory for SPACE-to-unpause. When provided,
  // multiple hotkey instances agree on the resume speed across teardown and
  // recreate — e.g. the galaxy keymap's time-control hotkeys and the
  // battle-view standalone hotkeys, which main.ts's `switchView` disposes and
  // rebuilds on every galaxy↔battle switch. Without a shared ref, an instance
  // constructed *while paused* sees `getCurrent() === 0`, can't recover the
  // pre-pause speed, and SPACE-resume hard-lands on 1×. Omit for a single
  // persistent instance (it then keeps its own internal memory).
  readonly resumeTarget?: { current: TimeControlMultiplier };
};

export type TimeControlHotkeys = {
  dispose(): void;
};

export function createTimeControlHotkeys(opts: TimeControlHotkeysOpts): TimeControlHotkeys {
  const target = opts.target ?? window;
  const isDisabled = opts.disabled ?? ((): boolean => false);

  // SPACE's pause-toggle needs the multiplier the player was at before
  // the pause, so unpause restores it rather than hard-landing on 1×.
  // Held in a ref that may be SHARED across instances via `opts.resumeTarget`
  // (see the opts doc) so the resume speed survives view-switch teardown; when
  // omitted, this is a private ref defaulting to 1×. Resynced from `current()`
  // on every keypress so UI-bar clicks (which bypass this module's `dispatch`)
  // still feed the toggle target.
  const resumeTarget: { current: TimeControlMultiplier } = opts.resumeTarget ?? { current: 1 };
  const current = opts.getCurrent;
  const initial = current();
  if (initial !== 0) resumeTarget.current = initial;

  const onKeyDown = (e: KeyboardEvent): void => {
    if (isDisabled()) return;
    // KeyboardEvent.code stays robust to non-US layouts and shift
    // variants — `Comma` / `Period` / `Space` are the canonical names.
    const cur = current();
    // Resync from canonical state: the bar's 1×/2×/4× buttons call
    // `submitTimeControl` directly, never this module's `dispatch`, so the
    // resume target would otherwise lag behind a UI-driven change and
    // SPACE-to-resume would jump to the stale value (e.g. UI→4×, SPACE
    // pause, SPACE resume snapping to 1× instead of 4×).
    if (cur !== 0) resumeTarget.current = cur;
    let next: TimeControlMultiplier | null = null;
    if (e.code === 'Space') {
      next = cur === 0 ? resumeTarget.current : 0;
    } else if (e.code === 'Comma') {
      next = stepDown(cur);
    } else if (e.code === 'Period') {
      next = stepUp(cur);
    }
    if (next === null) return;
    // Ladder boundary collapse: stepDown(pause)=pause and stepUp(4×)=4×
    // both return the same value as `cur`. Suppress the dispatch in
    // that case — a redundant command burns one input-delay window
    // for no observable effect.
    if (next === cur) return;
    e.preventDefault();
    if (next !== 0) resumeTarget.current = next;
    opts.dispatch(next);
  };

  target.addEventListener('keydown', onKeyDown as EventListener);

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      target.removeEventListener('keydown', onKeyDown as EventListener);
    },
  };
}

/**
 * `,` ladder per galaxy-commands.md: 4× → 2× → 1× → pause. At pause,
 * `,` is a no-op (returns the same value) — pressing it again would
 * have nowhere to go and submitting a redundant `pause` command burns
 * one input-delay window for no effect.
 */
export function stepDown(current: TimeControlMultiplier): TimeControlMultiplier {
  const idx = SPEED_LADDER.indexOf(current);
  if (idx <= 0) return current;
  return SPEED_LADDER[idx - 1]!;
}

/**
 * `.` ladder per galaxy-commands.md: pause → 1× → 2× → 4×. At 4×, `.`
 * is a no-op for the same reason `stepDown` no-ops at pause — the
 * ladder is closed-ended in both directions.
 */
export function stepUp(current: TimeControlMultiplier): TimeControlMultiplier {
  const idx = SPEED_LADDER.indexOf(current);
  if (idx < 0 || idx >= SPEED_LADDER.length - 1) return current;
  return SPEED_LADDER[idx + 1]!;
}
