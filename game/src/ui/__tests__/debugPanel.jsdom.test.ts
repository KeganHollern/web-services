// @vitest-environment jsdom
//
// Developer debug panel. lil-gui constructs DOM elements as side
// effects of `gui.add(...)`, so this suite runs under jsdom; the
// underlying logic is just callback dispatch, but the integration-test
// guarantee we want is "controllers wired with the expected names
// trigger the expected callbacks". Tests reach into lil-gui via the
// public `controllersRecursive()` / `_name` surface (the `name` it
// shows in the GUI) rather than poking at private internals — same
// pattern lil-gui's own README documents.

import GUI from 'lil-gui';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import type { FactionId } from '@core/types';

import { createDebugPanel, type DebugPanelOpts } from '../debugPanel';

// jsdom does not implement `window.matchMedia`; lil-gui's NumberController
// reads it during construction to detect coarse-pointer (touch) UI. Stub
// once at suite start so every panel mount inside this file works.
beforeAll(() => {
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string): MediaQueryList =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    });
  }
});

// Each field is the (vi.fn-wrapped) implementation of the matching
// DebugPanelOpts field, narrowed to the exact signature so the assignments
// in `mount()` typecheck without a cast.
type CallbackBag = {
  isPaused: ReturnType<typeof vi.fn<() => boolean>>;
  setPaused: ReturnType<typeof vi.fn<(paused: boolean) => void>>;
  getMultiplier: ReturnType<typeof vi.fn<() => 0.2 | 1 | 2 | 4>>;
  setMultiplier: ReturnType<typeof vi.fn<(m: 0.2 | 1 | 2 | 4) => void>>;
  step: ReturnType<typeof vi.fn<() => void>>;
  reset: ReturnType<typeof vi.fn<() => void>>;
  spawnIntoFaction: ReturnType<typeof vi.fn<(factionId: FactionId, count: number) => void>>;
};

function makeBag(initialPaused = false, initialMultiplier: 0.2 | 1 | 2 | 4 = 1): CallbackBag {
  // Pass a typed implementation to each vi.fn so the inferred signature
  // matches what DebugPanelOpts expects — without it, vi.fn()'s default
  // type is too wide for `setPaused(boolean)` etc.
  return {
    isPaused: vi.fn(() => initialPaused),
    setPaused: vi.fn((_paused: boolean) => {
      void _paused;
    }),
    getMultiplier: vi.fn(() => initialMultiplier),
    setMultiplier: vi.fn((_m: 0.2 | 1 | 2 | 4) => {
      void _m;
    }),
    step: vi.fn(() => {}),
    reset: vi.fn(() => {}),
    spawnIntoFaction: vi.fn((_factionId: FactionId, _count: number) => {
      void _factionId;
      void _count;
    }),
  };
}

function mount(
  bag: CallbackBag,
  factionIds: readonly FactionId[] = ['charter', 'marshalate'],
  extra: Partial<DebugPanelOpts> = {},
): ReturnType<typeof createDebugPanel> {
  return createDebugPanel({
    factionIds,
    isPaused: bag.isPaused,
    setPaused: bag.setPaused,
    getMultiplier: bag.getMultiplier,
    setMultiplier: bag.setMultiplier,
    step: bag.step,
    reset: bag.reset,
    spawnIntoFaction: bag.spawnIntoFaction,
    ...extra,
  });
}

// lil-gui controllers expose the visible name via `_name` (set by `.name(...)`).
// We use the public `controllersRecursive()` method to enumerate, then match
// by name to find the controller a test wants to drive. Function controllers
// (lil-gui buttons) also need their `$button` for click dispatch — `setValue`
// on a FunctionController only swaps the stored fn, it doesn't invoke it.
type LilCtrl = {
  _name: string;
  setValue: (v: unknown) => void;
  getValue: () => unknown;
  $button?: HTMLElement;
};
function findController(panel: ReturnType<typeof createDebugPanel>, displayName: string): LilCtrl {
  const all = panel.gui.controllersRecursive() as unknown as LilCtrl[];
  const match = all.find((c) => c._name === displayName);
  if (match === undefined) {
    throw new Error(
      `controller "${displayName}" not found; saw [${all.map((c) => c._name).join(', ')}]`,
    );
  }
  return match;
}

// FunctionController invokes its handler on a real button click. setValue
// just rebinds the stored fn — useless for triggering. Tests dispatch a
// click on `$button` to mirror what the user does.
function clickButton(ctrl: LilCtrl): void {
  if (ctrl.$button === undefined) {
    throw new Error(`controller "${ctrl._name}" is not a button`);
  }
  ctrl.$button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

let panel: ReturnType<typeof createDebugPanel> | null = null;

beforeEach(() => {
  panel = null;
});

afterEach(() => {
  panel?.dispose();
  panel = null;
});

describe('createDebugPanel', () => {
  test('Pause toggle dispatches setPaused with the new value', () => {
    const bag = makeBag(false, 1);
    panel = mount(bag);
    findController(panel, 'Pause').setValue(true);
    expect(bag.setPaused).toHaveBeenCalledWith(true);
    findController(panel, 'Pause').setValue(false);
    expect(bag.setPaused).toHaveBeenLastCalledWith(false);
  });

  test('Speed dropdown dispatches setMultiplier with 0.2 / 1 / 2 / 4', () => {
    const bag = makeBag(false, 1);
    panel = mount(bag);
    const speed = findController(panel, 'Speed');
    speed.setValue(2);
    speed.setValue(4);
    speed.setValue(0.2);
    speed.setValue(1);
    expect(bag.setMultiplier.mock.calls.map((c) => c[0])).toEqual([2, 4, 0.2, 1]);
  });

  test('Step button fires the step callback', () => {
    const bag = makeBag(true, 1);
    panel = mount(bag);
    clickButton(findController(panel, 'Step one tick'));
    expect(bag.step).toHaveBeenCalledTimes(1);
  });

  test('Reset button fires the reset callback', () => {
    const bag = makeBag();
    panel = mount(bag);
    clickButton(findController(panel, 'Reset scene'));
    expect(bag.reset).toHaveBeenCalledTimes(1);
  });

  test('per-faction spawn button dispatches with the configured count', () => {
    const bag = makeBag();
    panel = mount(bag, ['charter', 'marshalate']);
    // Two `count` controllers exist (one per faction); panel sorts factions
    // by id so 'charter' is the first folder and its `count` is the first
    // matching controller. We rely on that ordering — same sort the panel
    // module documents.
    findController(panel, 'count').setValue(17);
    clickButton(findController(panel, 'Spawn into charter'));
    expect(bag.spawnIntoFaction).toHaveBeenCalledWith('charter', 17);
  });

  test('factions render in ascending id order regardless of input order', () => {
    const bag = makeBag();
    // Pass factions intentionally out of order; panel must still render
    // alphabetically (matches state.ts and battle/scene.ts emission order).
    panel = mount(bag, ['marshalate', 'charter']);
    type Ctrl = { _name: string };
    const names = (panel.gui.controllersRecursive() as unknown as Ctrl[]).map((c) => c._name);
    const charterIdx = names.indexOf('Spawn into charter');
    const marshalateIdx = names.indexOf('Spawn into marshalate');
    expect(charterIdx).toBeGreaterThan(-1);
    expect(marshalateIdx).toBeGreaterThan(-1);
    expect(charterIdx).toBeLessThan(marshalateIdx);
  });

  test('initial Pause and Speed reflect the current host state', () => {
    // If the host opens the panel at multiplier=2 + paused=true, the GUI
    // should show those values immediately so the player isn't lied to.
    const bag = makeBag(true, 2);
    panel = mount(bag);
    type Ctrl = { _name: string; getValue: () => unknown };
    const all = panel.gui.controllersRecursive() as unknown as Ctrl[];
    expect(all.find((c) => c._name === 'Pause')!.getValue()).toBe(true);
    expect(all.find((c) => c._name === 'Speed')!.getValue()).toBe(2);
  });

  test('dispose tears down the GUI and is idempotent', () => {
    const bag = makeBag();
    panel = mount(bag);
    panel.dispose();
    panel.dispose(); // second call must not throw
    // After destroy(), lil-gui marks the GUI's _closed/_destroyed; the
    // surest cross-version observable is that the rendered DOM no longer
    // exists. We don't pin internals — just confirm idempotency.
  });

  test('custom guiFactory is honoured (test seam)', () => {
    const bag = makeBag();
    let factoryCalled = 0;
    panel = mount(bag, ['charter'], {
      guiFactory: () => {
        factoryCalled++;
        return new GUI({ title: 'custom' });
      },
    });
    expect(factoryCalled).toBe(1);
    expect(panel.gui).toBeDefined();
  });
});
