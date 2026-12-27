// @vitest-environment jsdom
//
// `createTimeControlHotkeys` coverage. jsdom because the module wires
// keydown listeners onto a target (default `window`).
//
// Pinned behaviours per docs/galaxy-commands.md:
//   - SPACE toggles pause; from a non-pause speed it submits `pause`,
//     from pause it submits the **last non-pause** speed (a player
//     paused at 4× should resume to 4×).
//   - `,` decreases speed: 4× → 2× → 1× → pause; pause is the floor
//     (further `,` is a no-op, no command emitted).
//   - `.` increases speed: pause → 1× → 2× → 4×; 4× is the ceiling.
//   - The `disabled` accessor short-circuits dispatch (non-host).
//   - `dispose` removes the listener — non-host MP transitions or
//     scene teardown stop the binding cleanly.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  createTimeControlHotkeys,
  stepDown,
  stepUp,
  type TimeControlHotkeys,
} from '../timeControlHotkeys';
import type { TimeControlMultiplier } from '@ui/timeControlBar';

let dispatched: TimeControlMultiplier[];
let current: TimeControlMultiplier;
let activeHotkeys: TimeControlHotkeys | null;

beforeEach(() => {
  dispatched = [];
  current = 1;
  activeHotkeys = null;
});

afterEach(() => {
  // Clean up listeners that leaked into `window` between tests. Without
  // this each subsequent test's keydown fires every prior test's
  // handler too, snowballing dispatches.
  activeHotkeys?.dispose();
  activeHotkeys = null;
});

function press(code: string, target: EventTarget = window): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

function setup(
  opts: {
    initialCurrent?: TimeControlMultiplier;
    disabled?: () => boolean;
  } = {},
) {
  if (opts.initialCurrent !== undefined) current = opts.initialCurrent;
  const hotkeys = createTimeControlHotkeys({
    getCurrent: () => current,
    dispatch: (next) => {
      dispatched.push(next);
      // Mirror the bar's behaviour: dispatch "applies" the new
      // multiplier optimistically so subsequent SPACE/,/. reads see the
      // updated state. Tests that want to model the lockstep delay can
      // skip this step.
      current = next;
    },
    disabled: opts.disabled,
  });
  activeHotkeys = hotkeys;
  return hotkeys;
}

describe('stepDown / stepUp ladder', () => {
  test('stepDown ladder: 4 → 2 → 1 → 0; 0 is the floor', () => {
    expect(stepDown(4)).toBe(2);
    expect(stepDown(2)).toBe(1);
    expect(stepDown(1)).toBe(0);
    // Pause is the floor — further `,` no-ops (returns same).
    expect(stepDown(0)).toBe(0);
  });

  test('stepUp ladder: 0 → 1 → 2 → 4; 4 is the ceiling', () => {
    expect(stepUp(0)).toBe(1);
    expect(stepUp(1)).toBe(2);
    expect(stepUp(2)).toBe(4);
    // 4× is the ceiling — further `.` no-ops.
    expect(stepUp(4)).toBe(4);
  });
});

describe('createTimeControlHotkeys — SPACE pause toggle', () => {
  test('SPACE from 1× pauses; SPACE again restores 1×', () => {
    const hotkeys = setup({ initialCurrent: 1 });
    press('Space');
    expect(dispatched).toEqual([0]);
    press('Space');
    expect(dispatched).toEqual([0, 1]);
    hotkeys.dispose();
  });

  test('SPACE from 4× pauses; SPACE again restores 4× (last-non-pause)', () => {
    // The doc's "Toggle pause … or restores prior mode" — a player who
    // was at 4× and paused should resume to 4×, not snap to 1×.
    const hotkeys = setup({ initialCurrent: 4 });
    press('Space');
    expect(dispatched).toEqual([0]);
    press('Space');
    expect(dispatched).toEqual([0, 4]);
    hotkeys.dispose();
  });

  test('SPACE picks up speed changed externally (UI bar click) since construction', () => {
    // Regression: the UI bar's 1×/2×/4× buttons call `submitTimeControl`
    // directly, never this module's `dispatch`. Before the fix,
    // `lastNonPause` only updated from `dispatch` and stayed at the
    // construction-time value, so SPACE after a UI-driven change to 4×
    // would pause then resume to 1× instead of 4×.
    const hotkeys = setup({ initialCurrent: 1 });
    current = 4; // simulates a click on the UI bar's 4× button
    press('Space');
    expect(dispatched).toEqual([0]);
    press('Space');
    expect(dispatched).toEqual([0, 4]);
    hotkeys.dispose();
  });

  test('SPACE from pause restores the last non-pause speed (default 1×)', () => {
    // Constructor reads `getCurrent()` at construction time. If the
    // bar boots paused, the toggle target is the implicit default 1×.
    const hotkeys = setup({ initialCurrent: 0 });
    press('Space');
    expect(dispatched).toEqual([1]);
    hotkeys.dispose();
  });
});

describe('createTimeControlHotkeys — shared resumeTarget across instances (view switch)', () => {
  test('pause at 4× on one instance, resume on a freshly-built instance, restores 4×', () => {
    // Models main.ts `switchView`: on a galaxy↔battle switch the galaxy
    // keymap's time-control hotkeys are DISPOSED and the battle-view standalone
    // hotkeys are CONSTRUCTED — and if the game is paused at the moment of the
    // switch, the fresh instance sees `getCurrent() === 0` and (with its own
    // private memory) would default the resume target to 1×. Sharing one
    // `resumeTarget` ref preserves the pre-pause 4× across the teardown.
    const resumeTarget = { current: 1 as TimeControlMultiplier };

    // Instance A (galaxy view) at 4×, then SPACE to pause.
    current = 4;
    const a = createTimeControlHotkeys({
      getCurrent: () => current,
      dispatch: (next) => {
        dispatched.push(next);
        current = next;
      },
      resumeTarget,
    });
    press('Space');
    expect(dispatched).toEqual([0]);
    expect(current).toBe(0);
    a.dispose(); // view switch tears the galaxy hotkeys down

    // Instance B (battle view) built WHILE PAUSED, sharing the ref.
    const b = createTimeControlHotkeys({
      getCurrent: () => current,
      dispatch: (next) => {
        dispatched.push(next);
        current = next;
      },
      resumeTarget,
    });
    activeHotkeys = b;
    press('Space'); // unpause — must restore 4×, not 1×
    expect(dispatched).toEqual([0, 4]);
    expect(current).toBe(4);
  });

  test('without a shared ref the speed is lost across instances (documents why the ref exists)', () => {
    // Same sequence, but each instance keeps its own memory. The fresh
    // instance, built while paused, can only resume to the 1× default — the
    // exact bug the shared ref fixes.
    current = 4;
    const a = createTimeControlHotkeys({
      getCurrent: () => current,
      dispatch: (next) => {
        dispatched.push(next);
        current = next;
      },
    });
    press('Space');
    a.dispose();

    const b = createTimeControlHotkeys({
      getCurrent: () => current,
      dispatch: (next) => {
        dispatched.push(next);
        current = next;
      },
    });
    activeHotkeys = b;
    press('Space');
    expect(dispatched).toEqual([0, 1]); // resumes to 1×, not 4×
  });
});

describe('createTimeControlHotkeys — comma / period speed step', () => {
  test('Comma at 4× steps down through the ladder', () => {
    const hotkeys = setup({ initialCurrent: 4 });
    press('Comma');
    press('Comma');
    press('Comma');
    expect(dispatched).toEqual([2, 1, 0]);
    // `,` at pause: floor — should not emit a command (saves an
    // input-delay round-trip on a redundant command).
    press('Comma');
    expect(dispatched).toEqual([2, 1, 0]);
    hotkeys.dispose();
  });

  test('Period at pause steps up through the ladder', () => {
    const hotkeys = setup({ initialCurrent: 0 });
    press('Period');
    press('Period');
    press('Period');
    expect(dispatched).toEqual([1, 2, 4]);
    // `.` at 4×: ceiling — no command.
    press('Period');
    expect(dispatched).toEqual([1, 2, 4]);
    hotkeys.dispose();
  });
});

describe('createTimeControlHotkeys — host-only gate', () => {
  test('disabled accessor short-circuits dispatch (non-host)', () => {
    // galaxy-commands.md: non-host UI never dispatches time-control.
    // The `disabled` gate is the same accessor the bar reads to disable
    // its buttons; both wire to `localPeerId !== hostPeerId` in
    // main.ts.
    const hotkeys = setup({ initialCurrent: 1, disabled: () => true });
    press('Space');
    press('Comma');
    press('Period');
    expect(dispatched).toEqual([]);
    hotkeys.dispose();
  });

  test('disabled flips dynamically — re-checked on each keypress', () => {
    // A future MP host-migration scenario flips the accessor at runtime
    // without re-attaching the listener. Test that flipping `disabled`
    // takes effect on the very next keypress.
    let isDisabled = false;
    const hotkeys = createTimeControlHotkeys({
      getCurrent: () => current,
      dispatch: (next) => {
        dispatched.push(next);
        current = next;
      },
      disabled: () => isDisabled,
    });
    activeHotkeys = hotkeys;

    press('Space');
    expect(dispatched).toEqual([0]);

    isDisabled = true;
    press('Period'); // should be ignored
    expect(dispatched).toEqual([0]);

    isDisabled = false;
    press('Period');
    expect(dispatched).toEqual([0, 1]);
  });
});

describe('createTimeControlHotkeys — listener lifecycle', () => {
  test('dispose removes the listener; idempotent', () => {
    const hotkeys = setup({ initialCurrent: 1 });
    press('Space');
    expect(dispatched).toEqual([0]);
    hotkeys.dispose();
    hotkeys.dispose(); // idempotent
    press('Space');
    expect(dispatched).toEqual([0]); // unchanged
  });

  test('non-mapped keys are ignored', () => {
    const hotkeys = setup({ initialCurrent: 1 });
    press('KeyA');
    press('Digit1');
    press('Enter');
    expect(dispatched).toEqual([]);
    hotkeys.dispose();
  });

  test('preventDefault is called for handled keys (browser default suppressed)', () => {
    // SPACE in particular — without preventDefault, the default browser
    // behaviour (page scroll if a scrollable parent is focused) would
    // fire alongside the pause toggle.
    const hotkeys = setup({ initialCurrent: 1 });
    const e = press('Space');
    expect(e.defaultPrevented).toBe(true);
    hotkeys.dispose();
  });

  test('preventDefault is NOT called for ignored keys', () => {
    const hotkeys = setup({ initialCurrent: 1 });
    const e = press('KeyA');
    expect(e.defaultPrevented).toBe(false);
    hotkeys.dispose();
  });
});
