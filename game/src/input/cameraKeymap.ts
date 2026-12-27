// `createCameraKeymap` — shared keyboard-pan + wheel-zoom DOM input layer used
// by the galaxy scene (composed inside `createGalaxyKeymap`) and the battle
// scene. The keymap is camera-agnostic: it emits per-frame `pan(dx, dy)` and
// `zoom(delta, anchor)` deltas through a dispatch object the host wires to its
// `PlanarCameraController`.
//
// Bindings:
//   | Input                | Action                                          |
//   |----------------------|-------------------------------------------------|
//   | `WASD` or arrows     | Pan target on the look-at plane (`panKeySet`).  |
//   | `Wheel`              | Multiplicative zoom on the camera offset.       |
//   | `Shift` (hold)       | Speed multiplier on pan and wheel-zoom.         |
//   | middle-mouse drag    | Grab-pan the map (opt-in via `enableDragPan`).  |
//
// The galaxy scene opts into `panKeySet: 'arrows'` (which frees
// `S` / `D` / `G` for the fleet-command hotkeys) and middle-mouse drag-pan; the
// battle scene opts into the same `arrows` + drag-pan so the two views share one
// camera-control scheme. `'wasd'` (the factory default) is unused in-app today
// but kept as the default for the standalone module + its tests.
//
// `1`-`9`, ESC, SPACE, comma, period are intentionally NOT bound —
// scene-specific keymaps (galaxy: build picker, ESC chain, time-control, fleet
// commands; battle: future v2 control groups) layer their own listeners on top.
//
// Determinism: render-side. Reads `performance.now()` for the pan dt; no
// `Session.submit` payloads are timestamped here.
//
// Test seam: keyboard listeners default to `window` (a focused canvas isn't
// required; jsdom dispatches keydown to window first). The wheel listener
// attaches to the optional `canvas` so scrolling outside the game viewport
// doesn't zoom the camera; without a canvas the wheel path is skipped. The
// middle-mouse drag listeners track the cursor on `window` (so a drag that
// leaves the canvas keeps panning) but start the gesture from a `canvas`
// mousedown, so drag-pan also requires `canvas`.

// Pan: world-units per second at 1× shift. Sized for the galaxy's
// several-hundred-unit footprint (~3 s edge-to-edge at base speed). Battle
// bounds are a 1000³ cube so the same speed feels slightly slower edge-to-
// edge, which actually reads better at the tighter battle FOV.
const DEFAULT_PAN_SPEED = 200;
const DEFAULT_SHIFT_MULT = 4;
// Browsers normalise `WheelEvent.deltaY` to ~100 per notch, so a 1.0
// per-pixel multiplier yields ~100 units per notch on the controller side.
const DEFAULT_ZOOM_STEP = 1;
// Middle-mouse drag: world-units of pan target shift per pixel of cursor
// motion, before the controller's per-zoom pan scaling. Tuned so a drag feels
// like grabbing the map (roughly 1:1 with the cursor at zoom≈1); the exact
// value is a feel knob, overridable via `dragPanFactor`.
const DEFAULT_DRAG_PAN_FACTOR = 0.6;

// Direction → `KeyboardEvent.code` maps for the two pan key sets. `up` pans the
// look-at target away from the camera (−z), matching the original `KeyW`
// semantics; the controller's `pan(dx, dy)` takes (x, z) deltas.
type PanDirCodes = {
  readonly up: string;
  readonly down: string;
  readonly left: string;
  readonly right: string;
};
const WASD_DIR_CODES: PanDirCodes = {
  up: 'KeyW',
  down: 'KeyS',
  left: 'KeyA',
  right: 'KeyD',
};
const ARROW_DIR_CODES: PanDirCodes = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};
const SHIFT_CODES: readonly string[] = ['ShiftLeft', 'ShiftRight'];

// Which physical keys drive camera pan. `'wasd'` (default) preserves the
// original binding; `'arrows'` is the galaxy scene's binding, which frees the
// WASD letters for fleet-command hotkeys.
export type PanKeySet = 'wasd' | 'arrows';

// NDC anchor for cursor-locked zoom. Computed from the latest
// `WheelEvent.clientX/Y` minus the canvas's bounding rect. The host's
// controller uses it to keep the world point under the cursor pinned
// across the zoom step.
export type CameraZoomAnchor = {
  readonly ndcX: number;
  readonly ndcY: number;
};

export type CameraDispatch = {
  // Per-frame pan delta in world-units per second, integrated over the
  // host's `update()` call. The vector is unit-length × `panSpeed × dt`
  // (or zero if no WASD keys are held). The host applies it to the
  // camera's XZ position.
  readonly pan: (dxPerFrame: number, dyPerFrame: number) => void;
  // Wheel zoom delta in `WheelEvent.deltaY` units, scaled by `zoomStep`
  // (and `shiftMultiplier` when shift is held). Positive = zoom out
  // (browser convention: scroll-toward-user is positive deltaY). When the
  // wheel listener is attached to a canvas (the default wiring), `anchor`
  // carries the cursor's NDC at the *latest* wheel event of the batch —
  // accumulation across frames means the host gets one dispatch per
  // `update()` even with multiple wheel events queued, but the anchor
  // tracks the freshest cursor position so a player who scrolls while
  // moving the mouse sees the zoom track the cursor.
  readonly zoom: (delta: number, anchor?: CameraZoomAnchor | null) => void;
};

export type CameraKeymapOpts = {
  readonly dispatch: CameraDispatch;
  // World-units per second pan speed at 1× shift. Default 200.
  readonly panSpeed?: number;
  // Hold-shift multiplier on pan and wheel-zoom magnitudes.
  readonly shiftMultiplier?: number;
  // World-units per `WheelEvent.deltaY` unit. Default 1 ≈ 100 units per
  // notch on a typical mouse wheel.
  readonly zoomStep?: number;
  // Test seam — defaults to `performance.now`. Override to deterministic
  // counters in tests that exercise pan dt.
  readonly now?: () => number;
  // Which keys pan the camera. Default `'wasd'` (original binding); the galaxy
  // scene passes `'arrows'` so the WASD letters are free for fleet hotkeys.
  readonly panKeySet?: PanKeySet;
  // Enable middle-mouse (button 1) click-and-drag grab-pan. Default `false`.
  // Requires `canvas` (the drag is started by a mousedown on the canvas).
  readonly enableDragPan?: boolean;
  // World-units of target shift per drag pixel (before per-zoom scaling).
  // Default `DEFAULT_DRAG_PAN_FACTOR`. Only meaningful with `enableDragPan`.
  readonly dragPanFactor?: number;
  // Test seam for keyboard listeners. Defaults to `window`. The mouse
  // wheel listener attaches to `canvas` if provided (so scrolling
  // outside the game viewport doesn't zoom the camera).
  readonly target?: Window | Document | HTMLElement;
  readonly canvas?: HTMLElement;
};

export type CameraKeymap = {
  // Per-render-frame integration for WASD pan and accumulated wheel zoom.
  // Idempotent on consecutive calls with no inputs.
  update(): void;
  // Idempotent. Detaches every listener this module attached.
  dispose(): void;
};

export function createCameraKeymap(opts: CameraKeymapOpts): CameraKeymap {
  const target = opts.target ?? window;
  const canvas = opts.canvas;
  const panSpeed = opts.panSpeed ?? DEFAULT_PAN_SPEED;
  const shiftMult = opts.shiftMultiplier ?? DEFAULT_SHIFT_MULT;
  const zoomStep = opts.zoomStep ?? DEFAULT_ZOOM_STEP;
  const now = opts.now ?? ((): number => performance.now());
  const dirCodes = opts.panKeySet === 'arrows' ? ARROW_DIR_CODES : WASD_DIR_CODES;
  const dragPanEnabled = opts.enableDragPan ?? false;
  const dragPanFactor = opts.dragPanFactor ?? DEFAULT_DRAG_PAN_FACTOR;
  // Pan + shift codes this instance tracks, derived from the chosen key set.
  const panKeyCodes: ReadonlySet<string> = new Set([
    dirCodes.up,
    dirCodes.down,
    dirCodes.left,
    dirCodes.right,
    ...SHIFT_CODES,
  ]);

  const heldKeys = new Set<string>();
  let pendingWheel = 0;
  // Latest cursor NDC seen on a wheel event. Updated per-event; flushed at
  // `update()` time alongside the accumulated `pendingWheel`. `null` means
  // we haven't seen a wheel event yet OR the canvas had zero size, so the
  // host falls back to target-centered zoom.
  let lastWheelAnchor: CameraZoomAnchor | null = null;
  let lastTime: number | null = null;
  // Middle-mouse drag state. `pendingDrag*` accumulate raw pixel deltas
  // between `update()` calls; flushed (and zeroed) each frame.
  let dragging = false;
  let lastDragX = 0;
  let lastDragY = 0;
  let pendingDragDx = 0;
  let pendingDragDy = 0;

  const onKeyDown = (e: KeyboardEvent): void => {
    if (panKeyCodes.has(e.code)) {
      // Arrow keys scroll the page by default — claim them so edge cases
      // (a non-full-window canvas, a focused scroll container) don't jump.
      if (opts.panKeySet === 'arrows' && e.code !== 'ShiftLeft' && e.code !== 'ShiftRight') {
        e.preventDefault();
      }
      heldKeys.add(e.code);
    }
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (panKeyCodes.has(e.code)) {
      heldKeys.delete(e.code);
    }
  };

  const onBlur = (): void => {
    // Held key whose keyup we never see (alt-tab, focus loss) would stick
    // the camera in a directional pan forever. Same hazard for an in-flight
    // middle-mouse drag whose mouseup lands outside the window.
    heldKeys.clear();
    dragging = false;
    pendingDragDx = 0;
    pendingDragDy = 0;
  };

  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    pendingWheel += e.deltaY;
    // Capture cursor NDC for cursor-anchored zoom. The wheel listener is
    // attached to the canvas so `e.clientX/Y` minus the canvas rect gives
    // a faithful NDC even when the canvas isn't full-window.
    if (canvas !== undefined) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        lastWheelAnchor = {
          ndcX: ((e.clientX - rect.left) / rect.width) * 2 - 1,
          ndcY: -(((e.clientY - rect.top) / rect.height) * 2 - 1),
        };
      }
    }
  };

  // Middle-mouse press on the canvas starts a grab-drag. preventDefault stops
  // the browser's middle-click autoscroll widget from hijacking the gesture.
  const onMouseDown = (e: MouseEvent): void => {
    if (!dragPanEnabled || e.button !== 1) return;
    e.preventDefault();
    dragging = true;
    lastDragX = e.clientX;
    lastDragY = e.clientY;
  };

  // Cursor tracking lives on `window` so a drag that wanders off the canvas
  // keeps panning.
  const onMouseMove = (e: MouseEvent): void => {
    if (dragging) {
      pendingDragDx += e.clientX - lastDragX;
      pendingDragDy += e.clientY - lastDragY;
      lastDragX = e.clientX;
      lastDragY = e.clientY;
    }
  };

  const onMouseUp = (e: MouseEvent): void => {
    if (e.button === 1) dragging = false;
  };

  target.addEventListener('keydown', onKeyDown as EventListener);
  target.addEventListener('keyup', onKeyUp as EventListener);
  // `blur` only fires meaningfully on Window. Attach to window directly so
  // the sticky-key clear runs even when `target` is a Document or a stub
  // EventTarget in a test.
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onBlur);
  }
  if (canvas !== undefined) {
    canvas.addEventListener('wheel', onWheel, { passive: false });
  }
  // Middle-mouse drag-pan: a canvas mousedown starts the gesture; cursor
  // tracking + mouseup live on `window` so a drag that wanders off the canvas
  // keeps panning and still releases cleanly.
  const mouseTrackingActive = canvas !== undefined && dragPanEnabled;
  if (mouseTrackingActive && canvas !== undefined) {
    canvas.addEventListener('mousedown', onMouseDown as EventListener);
    if (typeof window !== 'undefined') {
      window.addEventListener('mousemove', onMouseMove as EventListener);
      window.addEventListener('mouseup', onMouseUp as EventListener);
    }
  }

  function update(): void {
    const t = now();
    // First-frame dt of 0 avoids a giant pan jump on entering the scene
    // after an arbitrary wall-clock gap (e.g. the player just spent 30 s
    // in another scene).
    const dt = lastTime === null ? 0 : (t - lastTime) / 1000;
    lastTime = t;

    const shiftHeld = heldKeys.has('ShiftLeft') || heldKeys.has('ShiftRight');
    const speedMult = shiftHeld ? shiftMult : 1;

    // Keyboard pan contributes integer direction components composed into one
    // normalised vector so diagonal pan doesn't travel faster than orthogonal.
    let dx = 0;
    let dy = 0;
    if (heldKeys.has(dirCodes.right)) dx += 1;
    if (heldKeys.has(dirCodes.left)) dx -= 1;
    if (heldKeys.has(dirCodes.down)) dy += 1;
    if (heldKeys.has(dirCodes.up)) dy -= 1;

    // Keyboard contribution (speed × dt, normalised) plus the middle-mouse
    // drag contribution (raw pixels × factor, frame-based).
    let panX = 0;
    let panY = 0;
    if (dx !== 0 || dy !== 0) {
      // Normalise the input vector so diagonal pan (e.g. up+right) doesn't
      // travel √2 faster than orthogonal pan.
      const len = Math.hypot(dx, dy);
      const speed = panSpeed * speedMult * dt;
      panX += (dx / len) * speed;
      panY += (dy / len) * speed;
    }
    if (pendingDragDx !== 0 || pendingDragDy !== 0) {
      // Grab feel: dragging the cursor right pulls the map right, i.e. the
      // look-at target moves left — hence the negation.
      panX += -pendingDragDx * dragPanFactor;
      panY += -pendingDragDy * dragPanFactor;
      pendingDragDx = 0;
      pendingDragDy = 0;
    }
    if (panX !== 0 || panY !== 0) {
      opts.dispatch.pan(panX, panY);
    }

    if (pendingWheel !== 0) {
      opts.dispatch.zoom(pendingWheel * zoomStep * speedMult, lastWheelAnchor);
      pendingWheel = 0;
    }
  }

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    target.removeEventListener('keydown', onKeyDown as EventListener);
    target.removeEventListener('keyup', onKeyUp as EventListener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', onBlur);
    }
    if (canvas !== undefined) {
      canvas.removeEventListener('wheel', onWheel);
    }
    if (mouseTrackingActive && canvas !== undefined) {
      canvas.removeEventListener('mousedown', onMouseDown as EventListener);
      if (typeof window !== 'undefined') {
        window.removeEventListener('mousemove', onMouseMove as EventListener);
        window.removeEventListener('mouseup', onMouseUp as EventListener);
      }
    }
    heldKeys.clear();
    pendingWheel = 0;
    lastWheelAnchor = null;
    dragging = false;
    pendingDragDx = 0;
    pendingDragDy = 0;
  }

  return { update, dispose };
}
