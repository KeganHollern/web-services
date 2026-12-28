// @vitest-environment jsdom
//
// `createGalaxyKeymap` coverage. jsdom because the module wires keydown
// / keyup / wheel listeners onto a target (default `window`) and
// composes `createTimeControlHotkeys`.
//
// Pinned behaviours per docs/galaxy-commands.md:
//   - SPACE / `,` / `.` only fire when `timeControl` opts are passed AND
//     the `disabled` accessor is falsy. Non-host omits the opts entirely
//     OR passes `disabled: () => true`.
//   - `B` opens the build picker only when selection is a planet AND
//     that planet is owned by `localFactionId`.
//   - `Esc` priority chain pops ONE layer per press: modal close →
//     deselect → game menu.
//   - `1`-`9` and `R` are unbound in v1.
//   - WASD pan dispatches a unit-direction × speed × dt vector each
//     `update()`; diagonal pan is normalised so W+D doesn't travel √2x
//     faster than orthogonal pan.
//   - Wheel zoom accumulates between `update()` calls.
//   - `dispose()` detaches every listener; subsequent keypresses /
//     wheel events / `update()` calls are no-ops. This is the scene-swap
//     contract from galaxy-commands.md.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { FactionId, Fleet, GalaxyState, Planet, PlanetId, ShipInstanceId } from '@core/types';
import type { Selection } from '@galaxy/selectionStore';
import type { TimeControlMultiplier } from '@ui/timeControlBar';

import { createGalaxyKeymap, type GalaxyKeymap } from '../galaxyKeymap';

// -----------------------------------------------------------------------------
// Fixtures + helpers
// -----------------------------------------------------------------------------

const LOCAL_FACTION: FactionId = 'marshalate';
const ENEMY_FACTION: FactionId = 'charter';

function makePlanet(id: PlanetId, ownerId: FactionId | null = LOCAL_FACTION): Planet {
  return {
    id,
    systemId: `sys-${id}`,
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function pressKey(code: string, target: EventTarget = window): KeyboardEvent {
  const e = new KeyboardEvent('keydown', {
    code,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(e);
  return e;
}

function releaseKey(code: string, target: EventTarget = window): KeyboardEvent {
  const e = new KeyboardEvent('keyup', {
    code,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(e);
  return e;
}

let active: GalaxyKeymap | null;
beforeEach(() => {
  active = null;
});
afterEach(() => {
  active?.dispose();
  active = null;
});

// -----------------------------------------------------------------------------
// SPACE / `,` / `.` — composed time-control hotkeys
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — time-control hotkeys', () => {
  test('SPACE / Comma / Period fire dispatch when host opts are provided', () => {
    let current: TimeControlMultiplier = 1;
    const dispatched: TimeControlMultiplier[] = [];
    active = createGalaxyKeymap({
      timeControl: {
        getCurrent: () => current,
        dispatch: (next) => {
          dispatched.push(next);
          current = next;
        },
      },
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });

    pressKey('Space');
    pressKey('Period');
    pressKey('Comma');
    expect(dispatched).toEqual([0, 1, 0]);
  });

  test('Non-host (timeControl omitted) — SPACE / `,` / `.` are unbound', () => {
    // For a non-host SPACE / , / . are unbound and no command is emitted.
    // Omitting `timeControl` is the supported way to express "this client
    // never dispatches time-control" — the listener never attaches at
    // all.
    const onOpenGameMenu = vi.fn();
    const clearSelection = vi.fn();
    active = createGalaxyKeymap({
      // No timeControl opts → no SPACE/Comma/Period dispatch path.
      onOpenGameMenu,
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });
    pressKey('Space');
    pressKey('Comma');
    pressKey('Period');
    // No dispatch surface to assert against — the absence of a thrown
    // error or unexpected callback IS the contract. Cross-check that
    // unrelated bindings (e.g. ESC chain layer 3) still work to confirm
    // the keymap itself is alive.
    pressKey('Escape');
    expect(onOpenGameMenu).toHaveBeenCalledTimes(1);
  });

  test('Non-host (disabled accessor → true) — dispatch short-circuits', () => {
    // The other supported non-host expression: `disabled: () => true`.
    // Used when the host wiring keeps the keymap structure constant
    // across host-migration scenarios and toggles the accessor instead
    // of reconstructing.
    const dispatch = vi.fn();
    active = createGalaxyKeymap({
      timeControl: {
        getCurrent: () => 1 as TimeControlMultiplier,
        dispatch,
        disabled: () => true,
      },
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('Space');
    pressKey('Comma');
    pressKey('Period');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// `B` — open build picker
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — B (build picker)', () => {
  test('opens picker when planet selected AND owner is local faction', () => {
    const onOpenBuildPicker = vi.fn();
    const planet = makePlanet('p1');
    let selection: Selection = { kind: 'planet', planetId: 'p1' };
    active = createGalaxyKeymap({
      onOpenBuildPicker,
      getSelection: () => selection,
      getPlanet: (id) => (id === 'p1' ? planet : undefined),
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('KeyB');
    expect(onOpenBuildPicker).toHaveBeenCalledExactlyOnceWith('p1');

    // Switching to a fleet selection makes B a no-op
    // (galaxy-commands.md, Keys).
    selection = { kind: 'fleet', fleetIds: ['f1'] };
    pressKey('KeyB');
    expect(onOpenBuildPicker).toHaveBeenCalledTimes(1);

    // None selection — also no-op.
    selection = { kind: 'none' };
    pressKey('KeyB');
    expect(onOpenBuildPicker).toHaveBeenCalledTimes(1);
  });

  test('no-op when selected planet is enemy-owned', () => {
    const onOpenBuildPicker = vi.fn();
    const planet = makePlanet('p1', ENEMY_FACTION);
    active = createGalaxyKeymap({
      onOpenBuildPicker,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => planet,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('KeyB');
    expect(onOpenBuildPicker).not.toHaveBeenCalled();
  });

  test('no-op when selected planet is unowned', () => {
    const onOpenBuildPicker = vi.fn();
    const planet = makePlanet('p1', null);
    active = createGalaxyKeymap({
      onOpenBuildPicker,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => planet,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('KeyB');
    expect(onOpenBuildPicker).not.toHaveBeenCalled();
  });

  test('no-op when selected planet id is stale (lookup returns undefined)', () => {
    // Defensive: between a tick where the planet vanished (theoretically
    // — capture handles ownership, not destruction in v1) and the next
    // selection-reconcile run. The keymap should not throw.
    const onOpenBuildPicker = vi.fn();
    active = createGalaxyKeymap({
      onOpenBuildPicker,
      getSelection: () => ({ kind: 'planet', planetId: 'ghost' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('KeyB');
    expect(onOpenBuildPicker).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// `Esc` — priority chain
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — ESC priority chain', () => {
  test('layer 1: modal open → close modal, do not deselect or open menu', () => {
    let modalOpen = true;
    const onCloseModal = vi.fn(() => {
      const wasOpen = modalOpen;
      modalOpen = false;
      return wasOpen;
    });
    const clearSelection = vi.fn();
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onCloseModal,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => makePlanet('p1'),
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    expect(clearSelection).not.toHaveBeenCalled();
    expect(onOpenGameMenu).not.toHaveBeenCalled();
  });

  test('layer 2: no modal → deselect, do not open menu', () => {
    const onCloseModal = vi.fn(() => false);
    const clearSelection = vi.fn();
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onCloseModal,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => makePlanet('p1'),
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(onOpenGameMenu).not.toHaveBeenCalled();
  });

  test('layer 3: no modal, no selection → open game menu', () => {
    const onCloseModal = vi.fn(() => false);
    const clearSelection = vi.fn();
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onCloseModal,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    expect(clearSelection).not.toHaveBeenCalled();
    expect(onOpenGameMenu).toHaveBeenCalledTimes(1);
  });

  test('priority chain pops ONE layer per press across three presses', () => {
    // Three sequential presses, three sequential layers — ESC always
    // pops one layer (galaxy-commands.md, Keys).
    let modalOpen = true;
    let selection: Selection = { kind: 'planet', planetId: 'p1' };
    const onCloseModal = vi.fn(() => {
      if (!modalOpen) return false;
      modalOpen = false;
      return true;
    });
    const clearSelection = vi.fn(() => {
      selection = { kind: 'none' };
    });
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onCloseModal,
      onOpenGameMenu,
      getSelection: () => selection,
      getPlanet: () => makePlanet('p1'),
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });

    // Press 1 — modal close.
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(1);
    expect(clearSelection).not.toHaveBeenCalled();
    expect(onOpenGameMenu).not.toHaveBeenCalled();

    // Press 2 — modal already closed → deselect.
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(2);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(onOpenGameMenu).not.toHaveBeenCalled();

    // Press 3 — no modal, no selection → game menu.
    pressKey('Escape');
    expect(onCloseModal).toHaveBeenCalledTimes(3);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(onOpenGameMenu).toHaveBeenCalledTimes(1);
  });

  test('ESC inside a textbox is left alone — no menu, no deselect, no preventDefault', () => {
    // Esc inside a textbox doesn't open PauseMenu." The galaxy keymap
    // listens on `window`, so an ESC bubbling from a focused text input
    // must NOT trigger the priority chain — the field owns ESC.
    const onCloseModal = vi.fn(() => false);
    const onOpenGameMenu = vi.fn();
    const clearSelection = vi.fn();
    active = createGalaxyKeymap({
      onCloseModal,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });

    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    const e = pressKey('Escape', input);

    expect(onCloseModal).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
    expect(onOpenGameMenu).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);

    input.remove();
  });

  test('ESC over a range slider (non-text input) still runs the chain', () => {
    // A PauseMenu volume slider is `<input type="range">` — NOT editable
    // text — so ESC over it must still close the menu (open game-menu layer
    // here, since nothing else is in the chain).
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onOpenGameMenu,
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });

    const slider = document.createElement('input');
    slider.type = 'range';
    document.body.appendChild(slider);

    const e = pressKey('Escape', slider);

    expect(onOpenGameMenu).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);

    slider.remove();
  });

  test('preventDefault is called on every ESC press (any layer)', () => {
    // Browsers sometimes use ESC to close fullscreen / cancel form
    // inputs. The galaxy keymap owns ESC outright while the galaxy
    // scene is active.
    const onOpenGameMenu = vi.fn();
    active = createGalaxyKeymap({
      onOpenGameMenu,
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    const e = pressKey('Escape');
    expect(e.defaultPrevented).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// Reserved keys (1-9, R)
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — reserved keys', () => {
  test('1-9 and R are unbound in v1 (no callbacks fired)', () => {
    // Digits and R are unbound, so a later binding doesn't collide with
    // an existing handler.
    const onOpenBuildPicker = vi.fn();
    const onOpenGameMenu = vi.fn();
    const clearSelection = vi.fn();
    active = createGalaxyKeymap({
      onOpenBuildPicker,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => makePlanet('p1'),
      localFactionId: LOCAL_FACTION,
      clearSelection,
    });
    for (const code of [
      'Digit1',
      'Digit2',
      'Digit3',
      'Digit4',
      'Digit5',
      'Digit6',
      'Digit7',
      'Digit8',
      'Digit9',
      'KeyR',
    ]) {
      pressKey(code);
    }
    expect(onOpenBuildPicker).not.toHaveBeenCalled();
    expect(onOpenGameMenu).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// Camera — WASD pan + wheel zoom
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — camera pan / zoom', () => {
  test('WASD pan dispatches a unit-direction × speed × dt vector', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    let now = 0;
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        panSpeed: 100,
        dispatch: { pan, zoom },
        now: () => now,
      },
    });

    // First update primes lastTime; dt is 0, so no pan dispatch.
    active.update();
    expect(pan).not.toHaveBeenCalled();

    // Hold D for 0.5s.
    pressKey('KeyD');
    now = 500;
    active.update();
    expect(pan).toHaveBeenCalledExactlyOnceWith(50, 0); // 100 u/s × 0.5 s = 50

    // Release D, hold W for 0.5s.
    releaseKey('KeyD');
    pressKey('KeyW');
    pan.mockClear();
    now = 1000;
    active.update();
    expect(pan).toHaveBeenCalledExactlyOnceWith(0, -50);
  });

  test('diagonal pan is normalised so W+D travels at base speed, not √2x', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    let now = 0;
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        panSpeed: 100,
        dispatch: { pan, zoom },
        now: () => now,
      },
    });
    active.update(); // prime
    pressKey('KeyW');
    pressKey('KeyD');
    now = 1000;
    active.update();
    expect(pan).toHaveBeenCalledTimes(1);
    const [dx, dy] = pan.mock.calls[0]!;
    // Magnitude should be 100 u/s × 1 s = 100 (not 100 × √2 ≈ 141.4).
    expect(Math.hypot(dx as number, dy as number)).toBeCloseTo(100);
    // Direction: (+x, -y) — east + north.
    expect(dx as number).toBeGreaterThan(0);
    expect(dy as number).toBeLessThan(0);
  });

  test('shift multiplier applies to pan and wheel zoom', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    let now = 0;
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        panSpeed: 100,
        shiftMultiplier: 4,
        zoomStep: 1,
        dispatch: { pan, zoom },
        now: () => now,
      },
    });
    active.update();
    pressKey('ShiftLeft');
    pressKey('KeyD');
    now = 1000;
    active.update();
    // 100 u/s × 4 (shift) × 1 s = 400.
    expect(pan).toHaveBeenCalledExactlyOnceWith(400, 0);
  });

  test('wheel zoom accumulates between update() calls', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    const canvas = document.createElement('div');
    document.body.appendChild(canvas);
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        zoomStep: 1,
        dispatch: { pan, zoom },
        now: () => 0,
      },
      canvas,
    });

    // Two wheel events between updates accumulate.
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true }));
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, cancelable: true }));
    active.update();
    // Second arg is the cursor anchor (NDC). jsdom's getBoundingClientRect
    // returns a zero-size rect for unattached elements but the canvas was
    // appended to document.body — width/height come from a real layout box.
    // The exact NDC depends on jsdom's reported rect; assert the arg shape
    // rather than coordinates.
    expect(zoom).toHaveBeenCalledOnce();
    const [delta, anchor] = zoom.mock.calls[0]!;
    expect(delta).toBe(150);
    // jsdom canvas-as-div has a zero-size rect → keymap leaves anchor null.
    // (Real-browser canvas has nonzero dimensions; this branch covers the
    // tests' degenerate-layout case.)
    if (anchor !== null) {
      expect(typeof anchor.ndcX).toBe('number');
      expect(typeof anchor.ndcY).toBe('number');
    }

    // Subsequent update with no wheel events should not redispatch.
    zoom.mockClear();
    active.update();
    expect(zoom).not.toHaveBeenCalled();

    canvas.remove();
  });

  test('wheel events outside canvas are ignored (no zoom dispatch)', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    const canvas = document.createElement('div');
    document.body.appendChild(canvas);
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        dispatch: { pan, zoom },
        now: () => 0,
      },
      canvas,
    });
    // Wheel on body (outside canvas) — should not register.
    document.body.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true }));
    active.update();
    expect(zoom).not.toHaveBeenCalled();
    canvas.remove();
  });

  test('blur clears held keys (alt-tab safety)', () => {
    const pan = vi.fn();
    const zoom = vi.fn();
    let now = 0;
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      camera: {
        panSpeed: 100,
        dispatch: { pan, zoom },
        now: () => now,
      },
    });
    active.update();
    pressKey('KeyD');
    // Simulate alt-tab — window.blur fires, no keyup.
    window.dispatchEvent(new Event('blur'));
    now = 1000;
    active.update();
    // No pan dispatched: D was cleared by blur.
    expect(pan).not.toHaveBeenCalled();
  });

  test('camera opts omitted → update() and wheel are no-ops', () => {
    // Defensive: a host that wires camera elsewhere can omit `camera`
    // entirely. The keymap stays fully functional for hotkeys.
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    expect(() => active!.update()).not.toThrow();
    pressKey('KeyW');
    pressKey('KeyD');
    expect(() => active!.update()).not.toThrow();
  });
});

// -----------------------------------------------------------------------------
// Scene-swap contract — dispose detaches everything
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — dispose / scene swap', () => {
  test('dispose detaches every binding (time-control, B, ESC, WASD, wheel)', () => {
    // galaxy-commands.md: switching from galaxy to battle swaps the
    // keybinding map. The host calls dispose on scene exit; subsequent
    // input must NOT trigger any callback this keymap registered.
    const dispatch = vi.fn();
    const onOpenBuildPicker = vi.fn();
    const onOpenGameMenu = vi.fn();
    const clearSelection = vi.fn();
    const pan = vi.fn();
    const zoom = vi.fn();
    const canvas = document.createElement('div');
    document.body.appendChild(canvas);
    let now = 0;
    let current: TimeControlMultiplier = 1;
    const keymap = createGalaxyKeymap({
      timeControl: {
        getCurrent: () => current,
        dispatch: (next) => {
          dispatch(next);
          current = next;
        },
      },
      onOpenBuildPicker,
      onOpenGameMenu,
      getSelection: () => ({ kind: 'planet', planetId: 'p1' }),
      getPlanet: () => makePlanet('p1'),
      localFactionId: LOCAL_FACTION,
      clearSelection,
      camera: {
        panSpeed: 100,
        dispatch: { pan, zoom },
        now: () => now,
      },
      canvas,
    });

    keymap.dispose();

    // After dispose, every binding is silent.
    pressKey('Space');
    pressKey('Comma');
    pressKey('Period');
    pressKey('KeyB');
    pressKey('Escape');
    pressKey('KeyD');
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true }));
    now = 1000;
    keymap.update();

    expect(dispatch).not.toHaveBeenCalled();
    expect(onOpenBuildPicker).not.toHaveBeenCalled();
    expect(onOpenGameMenu).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
    expect(pan).not.toHaveBeenCalled();
    expect(zoom).not.toHaveBeenCalled();

    canvas.remove();
  });

  test('dispose is idempotent', () => {
    const keymap = createGalaxyKeymap({
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    keymap.dispose();
    expect(() => keymap.dispose()).not.toThrow();
  });

  test('after dispose, a freshly-attached keymap (battle scene analogue) works', () => {
    // Models the galaxy → battle scene swap: dispose galaxy keymap,
    // attach a new keymap. The new keymap's bindings should fire even
    // though the old keymap's listeners were on the same `target`
    // (default window). Verifies that dispose really does detach
    // (a leaked listener would clobber state from the first instance).
    const dispatchOld = vi.fn();
    const dispatchNew = vi.fn();
    let currentOld: TimeControlMultiplier = 1;
    let currentNew: TimeControlMultiplier = 1;
    const oldKeymap = createGalaxyKeymap({
      timeControl: {
        getCurrent: () => currentOld,
        dispatch: (next) => {
          dispatchOld(next);
          currentOld = next;
        },
      },
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    oldKeymap.dispose();
    active = createGalaxyKeymap({
      timeControl: {
        getCurrent: () => currentNew,
        dispatch: (next) => {
          dispatchNew(next);
          currentNew = next;
        },
      },
      getSelection: () => ({ kind: 'none' }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('Space');
    expect(dispatchOld).not.toHaveBeenCalled();
    expect(dispatchNew).toHaveBeenCalledExactlyOnceWith(0);
  });
});

// -----------------------------------------------------------------------------
// Composed fleet-command hotkeys (G / D / S / Delete / F)
// -----------------------------------------------------------------------------

describe('createGalaxyKeymap — composed fleet-action hotkeys', () => {
  function dockedFleet(id: string, systemId: string, ships: string[]): Fleet {
    return {
      id,
      ownerFactionId: LOCAL_FACTION,
      location: { kind: 'docked', systemId },
      ships: ships.map((s) => ({
        id: s,
        shipClass: 'frigate',
        hp: { current: 80, max: 80 },
        xp: 0,
      })),
    };
  }

  test('fleetActions opts wire the G/S bindings through this keymap', () => {
    const submit = vi.fn();
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b']), dockedFleet('f2', 'sysA', ['c', 'd'])];
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'fleet', fleetIds: ['f1', 'f2'] }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      fleetActions: {
        getGalaxy: () => ({ fleets }) as unknown as GalaxyState,
        getSelectedShipIds: () => new Set<ShipInstanceId>(),
        mintFleetId: () => 'new-0',
        submit,
      },
    });
    pressKey('KeyG');
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      scope: { kind: 'galaxy' },
      type: 'merge-fleets',
      payload: { fleetIds: ['f1', 'f2'] },
    });
  });

  test('omitting fleetActions attaches no fleet bindings', () => {
    const submit = vi.fn();
    active = createGalaxyKeymap({
      getSelection: () => ({ kind: 'fleet', fleetIds: ['f1'] }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
    });
    pressKey('KeyG');
    pressKey('KeyS');
    expect(submit).not.toHaveBeenCalled();
  });

  test('dispose() detaches the fleet bindings', () => {
    const submit = vi.fn();
    const fleets = [dockedFleet('f1', 'sysA', ['a', 'b', 'c', 'd'])];
    const keymap = createGalaxyKeymap({
      getSelection: () => ({ kind: 'fleet', fleetIds: ['f1'] }),
      getPlanet: () => undefined,
      localFactionId: LOCAL_FACTION,
      clearSelection: vi.fn(),
      fleetActions: {
        getGalaxy: () => ({ fleets }) as unknown as GalaxyState,
        getSelectedShipIds: () => new Set<ShipInstanceId>(),
        mintFleetId: () => 'new-0',
        submit,
      },
    });
    keymap.dispose();
    pressKey('KeyS');
    expect(submit).not.toHaveBeenCalled();
  });
});
