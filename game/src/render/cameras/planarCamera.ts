// `PlanarCameraController` — shared angled-top-down pan/zoom controller used by
// both the galaxy view and the battle view. Pan moves the look-at target on a
// horizontal plane; wheel zoom is multiplicative and optionally
// cursor-anchored, like an online map.
//
// Battles lie on the same y=0 plane as the galaxy, so both scenes share the
// same control scheme — WASD pan, wheel zoom, shift modifier — and the player
// never has to relearn the camera across the galaxy↔battle swap.
//
// What this module owns:
//   - The pan target (a point on the look-at plane).
//   - The zoom factor (multiplier on the camera-to-target offset distance).
//   - Clamping: target stays inside the configured bounds rectangle; zoom
//     stays inside the configured `[min, max]` range.
//
// What this module does NOT own:
//   - Listener attachment. `createCameraKeymap` (src/input/cameraKeymap.ts)
//     attaches the WASD / wheel listeners and dispatches per-frame deltas
//     through this module's `pan` / `zoom` methods. Two-stage decoupling
//     keeps the controller Three-aware and the keymap Three-free.
//   - The `PerspectiveCamera` itself. The host constructs the camera at its
//     initial pose and hands it to the controller, which mutates
//     `camera.position` + `camera.lookAt(target)` per render frame.
//
// Determinism: render-side. The controller is stateful but pure-math per call
// and never reads `performance.now` / `Math.random` directly. Camera position
// is never read into a reducer, so this module is allowed to use float
// trigonometry / division freely.

import { Raycaster, Vector2, Vector3, type PerspectiveCamera } from 'three';

// -----------------------------------------------------------------------------
// Config types
// -----------------------------------------------------------------------------

export type TargetBounds = {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
};

export type ZoomConfig = {
  // Multiplicative `zoom *= 1 + delta * sensitivity`. Browsers normalise
  // `WheelEvent.deltaY` to ~100 per notch, so a `0.001` sensitivity yields
  // ~10% per notch — comfortable for a coarse map.
  readonly sensitivity: number;
  readonly min: number;
  readonly max: number;
  // Floor for `panSpeedForZoom`. Below this the close-zoom pan would crawl
  // (screen-space pan rate scales with world-units-per-pixel ratio), so we
  // clamp the pan multiplier from below.
  readonly panFloor: number;
};

export const DEFAULT_ZOOM_CONFIG: ZoomConfig = {
  sensitivity: 0.001,
  min: 0.35,
  max: 2.5,
  panFloor: 0.7,
};

// NDC anchor for cursor-locked zoom: the world point under (`ndcX`, `ndcY`)
// stays fixed under the cursor across the zoom step. NDC is `[-1, 1]` with
// +y up; the keymap derives it from `WheelEvent.clientX/Y` minus the canvas
// rect.
export type ZoomAnchor = {
  readonly ndcX: number;
  readonly ndcY: number;
};

// -----------------------------------------------------------------------------
// Pure helpers — exported for unit tests so the math is verifiable without
// constructing a Three.js camera or DOM.
// -----------------------------------------------------------------------------

export function clampTargetX(x: number, bounds: TargetBounds): number {
  if (x < bounds.minX) return bounds.minX;
  if (x > bounds.maxX) return bounds.maxX;
  return x;
}

export function clampTargetZ(z: number, bounds: TargetBounds): number {
  if (z < bounds.minZ) return bounds.minZ;
  if (z > bounds.maxZ) return bounds.maxZ;
  return z;
}

export function clampZoom(zoom: number, zoomCfg: ZoomConfig): number {
  if (zoom < zoomCfg.min) return zoomCfg.min;
  if (zoom > zoomCfg.max) return zoomCfg.max;
  return zoom;
}

// Multiplicative zoom step. `delta` is the keymap's already-scaled wheel
// delta (positive = scroll-toward-user = zoom out, negative = zoom in,
// browser convention). Multiplicative rather than additive so each notch
// covers the same *fraction* of the visible window — feels uniform across
// the zoom range.
export function applyZoomDelta(zoom: number, delta: number, zoomCfg: ZoomConfig): number {
  const factor = 1 + delta * zoomCfg.sensitivity;
  // Defensive: a runaway factor (huge wheel burst, e.g. high-precision
  // touchpad) could flip sign and put the camera through the plane. Clamp
  // factor to a positive lower bound before applying.
  const safeFactor = factor < 0.1 ? 0.1 : factor;
  return clampZoom(zoom * safeFactor, zoomCfg);
}

// Pan-with-zoom-scaling: at zoom=1 the keymap's per-frame deltas land 1:1
// on the target; at zoom=2 (zoomed out) they land 2× as far. Floor at
// `panFloor` so the close-zoom pan doesn't crawl when the player is
// following something — the screen-space pan rate would otherwise scale
// with the world-units-per-pixel ratio.
export function panSpeedForZoom(zoom: number, zoomCfg: ZoomConfig): number {
  return zoom < zoomCfg.panFloor ? zoomCfg.panFloor : zoom;
}

// -----------------------------------------------------------------------------
// Controller
// -----------------------------------------------------------------------------

export type PlanarCameraControllerOpts = {
  // The PerspectiveCamera owned by the host. The controller reads its
  // initial position to derive `baseOffset` (the camera-to-target vector at
  // zoom=1) and writes back per-frame poses via `update()`.
  readonly camera: PerspectiveCamera;
  // The world point the camera initially looks at. Cloned internally; the
  // host's copy is not mutated.
  readonly initialTarget: Vector3;
  // Target clamp rectangle on the look-at plane.
  readonly bounds: TargetBounds;
  // Y value of the look-at plane used by cursor-anchored zoom raycasts.
  // Defaults to `initialTarget.y`. Battle and galaxy both use y=0, but the
  // option exists for future scenes (lobby flyovers, etc.) that may not.
  readonly planeY?: number;
  // Zoom range + sensitivity. Defaults to `DEFAULT_ZOOM_CONFIG`.
  readonly zoom?: ZoomConfig;
  // Initial zoom factor — useful for framing a scene whose `baseOffset`
  // alone would over- or under-fill the viewport. Defaults to 1.
  readonly initialZoom?: number;
};

export type PlanarCameraController = {
  // Add per-frame pan delta (in world-units per frame at base zoom). The
  // controller scales by current zoom and updates the pan target. Idempotent
  // when called with (0, 0).
  pan(dx: number, dy: number): void;
  // Reframe a selected unit without bypassing the controller's bounds/zoom.
  focus(position: { readonly x: number; readonly z: number }, zoom?: number): void;
  // Wheel zoom delta — see `applyZoomDelta` for sign convention. When
  // `anchor` is provided the pan target is shifted so the world point under
  // (`ndcX`, `ndcY`) stays under the cursor across the zoom step. Without
  // an anchor (e.g. a future keyboard-driven zoom), the zoom centers on
  // the current target.
  zoom(delta: number, anchor?: ZoomAnchor | null): void;
  // Replace `zoom.max` at runtime and re-clamp the current zoom factor
  // against the new ceiling. Used by the battle host to tighten the
  // zoom-out limit on window resize so the background plane keeps
  // covering the frustum (see `computeBackgroundFitZoomMax` in main.ts).
  // No-op if `nextMax === currentMax`. Caller is responsible for
  // keeping `nextMax >= zoom.min` — a smaller max snaps zoom to that
  // tighter ceiling but the configured min still wins on the floor.
  setZoomMax(nextMax: number): void;
  // Apply current state to the Three camera. Call once per render frame
  // *after* the keymap's `update()` (which dispatches accumulated WASD /
  // wheel deltas). No-op if neither pan nor zoom has changed since last
  // call.
  update(): void;
  // Read-only state introspection. Useful for tests and HUD overlays.
  readonly state: {
    readonly target: Vector3;
    readonly zoom: number;
  };
};

export function createPlanarCameraController(
  opts: PlanarCameraControllerOpts,
): PlanarCameraController {
  const bounds = opts.bounds;
  const target = opts.initialTarget.clone();
  const planeY = opts.planeY ?? opts.initialTarget.y;
  // The `max` field is rewritten by `setZoomMax`, so we hold a mutable
  // copy rather than the caller's frozen config. `min`, `sensitivity`,
  // and `panFloor` stay pinned to the host's intent.
  let zoomCfg: ZoomConfig = { ...(opts.zoom ?? DEFAULT_ZOOM_CONFIG) };
  // Derive base offset from the camera's existing pose so the controller
  // doesn't need to know the host's framing constants — the camera's
  // initial position IS the source of truth.
  const baseOffset = opts.camera.position.clone().sub(target);
  let zoomFactor = opts.initialZoom ?? 1;
  let dirty = true;

  // Scratch vector reused across `update()` calls so the per-frame pose
  // application doesn't allocate. The raycaster + ndcVec are reserved for
  // cursor-anchored zoom; both are stateful across calls but expose pure
  // input via `setFromCamera` so reuse is safe.
  const scratch = new Vector3();
  const raycaster = new Raycaster();
  const ndcVec = new Vector2();
  const worldA = new Vector3();
  const worldB = new Vector3();

  // Apply (target, zoom) to the Three camera in-place. Used both by the
  // per-frame `update()` and the cursor-anchored zoom path (which needs to
  // resolve two raycasts at different camera positions in a single call).
  const applyPose = (zoom: number): void => {
    scratch.copy(baseOffset).multiplyScalar(zoom);
    opts.camera.position.copy(target).add(scratch);
    opts.camera.lookAt(target);
    opts.camera.updateMatrixWorld();
  };

  // Raycast from the camera through (`ndcX`, `ndcY`) and intersect with the
  // configured `planeY` horizontal plane. Returns the world-space hit point
  // or `null` if the ray runs parallel to the plane / behind the camera.
  const rayHitsPlane = (ndcX: number, ndcY: number, out: Vector3): boolean => {
    ndcVec.set(ndcX, ndcY);
    raycaster.setFromCamera(ndcVec, opts.camera);
    const ray = raycaster.ray;
    const dy = ray.direction.y;
    // Near-parallel rays would yield huge `t` and place the anchor at
    // infinity. Bail rather than emit a NaN/giant translation that would
    // pin the target to the bounds clamp on the next zoom step.
    if (Math.abs(dy) < 1e-6) return false;
    const t = (planeY - ray.origin.y) / dy;
    if (t < 0) return false;
    out.copy(ray.origin).addScaledVector(ray.direction, t);
    return true;
  };

  return {
    focus(position, zoom): void {
      target.x = clampTargetX(position.x, bounds);
      target.z = clampTargetZ(position.z, bounds);
      if (zoom !== undefined) zoomFactor = clampZoom(zoom, zoomCfg);
      dirty = true;
    },
    pan(dx: number, dy: number): void {
      if (dx === 0 && dy === 0) return;
      const scale = panSpeedForZoom(zoomFactor, zoomCfg);
      target.x = clampTargetX(target.x + dx * scale, bounds);
      target.z = clampTargetZ(target.z + dy * scale, bounds);
      dirty = true;
    },
    zoom(delta: number, anchor?: ZoomAnchor | null): void {
      if (delta === 0) return;
      const next = applyZoomDelta(zoomFactor, delta, zoomCfg);
      if (next === zoomFactor) return;

      if (anchor !== undefined && anchor !== null) {
        // Cursor-anchored zoom, like an online map. Probe the world
        // point under the cursor before AND after the zoom; the difference
        // is the target shift that keeps the cursor pinned to its world
        // point. Both raycasts need the camera's matrix to reflect the
        // zoom they're sampling, so we mutate `opts.camera` twice — `dirty`
        // would normally flag a single `update()` write, but the cursor-
        // anchored path is its own flush, so we bypass the dirty bit.
        applyPose(zoomFactor);
        const hitA = rayHitsPlane(anchor.ndcX, anchor.ndcY, worldA);
        applyPose(next);
        const hitB = rayHitsPlane(anchor.ndcX, anchor.ndcY, worldB);
        zoomFactor = next;
        if (hitA && hitB) {
          // Clamps may "absorb" some of the shift at the bounds — the
          // cursor anchor stops being pixel-perfect once the target hits a
          // wall: the zoom slides along the edge rather than dragging the
          // camera off-map.
          target.x = clampTargetX(target.x + worldA.x - worldB.x, bounds);
          target.z = clampTargetZ(target.z + worldA.z - worldB.z, bounds);
        }
        // Re-apply with the (possibly adjusted) target so the camera is
        // immediately consistent with controller state.
        applyPose(zoomFactor);
        dirty = false;
        return;
      }

      // No anchor: zoom centers on current target (the pre-cursor-anchor
      // behavior).
      zoomFactor = next;
      dirty = true;
    },
    setZoomMax(nextMax: number): void {
      if (nextMax === zoomCfg.max) return;
      zoomCfg = { ...zoomCfg, max: nextMax };
      const clamped = clampZoom(zoomFactor, zoomCfg);
      if (clamped !== zoomFactor) {
        zoomFactor = clamped;
        dirty = true;
      }
    },
    update(): void {
      if (!dirty) return;
      dirty = false;
      applyPose(zoomFactor);
    },
    get state() {
      return { target, zoom: zoomFactor };
    },
  };
}
