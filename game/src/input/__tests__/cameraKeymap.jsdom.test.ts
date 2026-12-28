// @vitest-environment jsdom
//
// `createCameraKeymap` — coverage for the galaxy scene's camera additions
// (arrow-key pan, middle-mouse drag-pan). The original WASD pan + wheel zoom
// behaviour is exercised through `galaxyKeymap.jsdom.test.ts`; this file pins
// the new opt-gated paths directly on the shared factory.
//
// jsdom because the module wires keydown / mousemove / mousedown / wheel
// listeners. jsdom doesn't lay out elements, so `getBoundingClientRect` is
// stubbed where the drag geometry needs a real rect.

import { afterEach, describe, expect, test, vi } from 'vitest';

import { createCameraKeymap, type CameraKeymap } from '../cameraKeymap';

let active: CameraKeymap | null = null;
afterEach(() => {
  active?.dispose();
  active = null;
});

// A real div with a stubbed layout rect (jsdom returns all-zero rects).
function makeCanvas(width = 800, height = 600): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  el.getBoundingClientRect = (): DOMRect =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  return el;
}

function keydown(code: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { code, cancelable: true }));
}
function keyup(code: string): void {
  window.dispatchEvent(new KeyboardEvent('keyup', { code, cancelable: true }));
}
function mousemove(clientX: number, clientY: number): void {
  window.dispatchEvent(new MouseEvent('mousemove', { clientX, clientY }));
}

describe('createCameraKeymap — panKeySet: arrows', () => {
  test('arrow keys pan; WASD letters are inert', () => {
    const pan = vi.fn();
    let now = 0;
    active = createCameraKeymap({
      panKeySet: 'arrows',
      panSpeed: 100,
      dispatch: { pan, zoom: vi.fn() },
      now: () => now,
    });
    active.update(); // prime lastTime (dt = 0)

    // ArrowRight → +x.
    keydown('ArrowRight');
    now = 500;
    active.update();
    expect(pan).toHaveBeenCalledExactlyOnceWith(50, 0); // 100 u/s × 0.5 s
    keyup('ArrowRight');

    // KeyD must NOT pan under the arrows key set.
    pan.mockClear();
    keydown('KeyD');
    now = 1000;
    active.update();
    expect(pan).not.toHaveBeenCalled();
  });

  test('ArrowUp pans toward -z (north), like KeyW under WASD', () => {
    const pan = vi.fn();
    let now = 0;
    active = createCameraKeymap({
      panKeySet: 'arrows',
      panSpeed: 100,
      dispatch: { pan, zoom: vi.fn() },
      now: () => now,
    });
    active.update();
    keydown('ArrowUp');
    now = 1000;
    active.update();
    expect(pan).toHaveBeenCalledExactlyOnceWith(0, -100);
  });
});

describe('createCameraKeymap — middle-mouse drag-pan', () => {
  function mousedown(el: HTMLElement, button: number, x: number, y: number): void {
    el.dispatchEvent(
      new MouseEvent('mousedown', { button, clientX: x, clientY: y, cancelable: true }),
    );
  }

  test('MMB drag pans the target opposite the cursor (grab feel)', () => {
    const pan = vi.fn();
    const canvas = makeCanvas();
    active = createCameraKeymap({
      enableDragPan: true,
      dragPanFactor: 0.5,
      dispatch: { pan, zoom: vi.fn() },
      now: () => 0,
      canvas,
    });

    mousedown(canvas, 1, 100, 100);
    mousemove(150, 120); // +50x, +20y
    active.update();
    // Grab: dragging right pulls the map right → target moves left → negated.
    expect(pan).toHaveBeenCalledExactlyOnceWith(-25, -10); // -50×0.5, -20×0.5
  });

  test('left-button drag does NOT pan (marquee owns LMB)', () => {
    const pan = vi.fn();
    const canvas = makeCanvas();
    active = createCameraKeymap({
      enableDragPan: true,
      dispatch: { pan, zoom: vi.fn() },
      now: () => 0,
      canvas,
    });
    mousedown(canvas, 0, 100, 100);
    mousemove(150, 120);
    active.update();
    expect(pan).not.toHaveBeenCalled();
  });

  test('drag ends on mouseup; further motion does not pan', () => {
    const pan = vi.fn();
    const canvas = makeCanvas();
    active = createCameraKeymap({
      enableDragPan: true,
      dragPanFactor: 1,
      dispatch: { pan, zoom: vi.fn() },
      now: () => 0,
      canvas,
    });
    mousedown(canvas, 1, 100, 100);
    mousemove(110, 100);
    active.update();
    expect(pan).toHaveBeenCalledExactlyOnceWith(-10, 0);

    pan.mockClear();
    window.dispatchEvent(new MouseEvent('mouseup', { button: 1 }));
    mousemove(200, 100);
    active.update();
    expect(pan).not.toHaveBeenCalled();
  });

  test('drag-pan disabled by default', () => {
    const pan = vi.fn();
    const canvas = makeCanvas();
    active = createCameraKeymap({
      dispatch: { pan, zoom: vi.fn() },
      now: () => 0,
      canvas,
    });
    canvas.dispatchEvent(
      new MouseEvent('mousedown', { button: 1, clientX: 100, clientY: 100, cancelable: true }),
    );
    mousemove(150, 100);
    active.update();
    expect(pan).not.toHaveBeenCalled();
  });
});

describe('createCameraKeymap — dispose', () => {
  test('detaches drag listeners; subsequent input is inert', () => {
    const pan = vi.fn();
    let now = 0;
    const canvas = makeCanvas();
    const keymap = createCameraKeymap({
      panSpeed: 100,
      enableDragPan: true,
      dispatch: { pan, zoom: vi.fn() },
      now: () => now,
      canvas,
    });
    keymap.update();
    keymap.dispose();

    canvas.dispatchEvent(
      new MouseEvent('mousedown', { button: 1, clientX: 0, clientY: 0, cancelable: true }),
    );
    mousemove(50, 50);
    now = 5000;
    keymap.update();
    expect(pan).not.toHaveBeenCalled();
  });
});
