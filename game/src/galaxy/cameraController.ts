// `createGalaxyCameraController` — galaxy-specific defaults around the shared
// `createPlanarCameraController` (src/render/cameras/planarCamera.ts). The
// battle scene shares the same pan/zoom feel; this file is the
// galaxy-flavoured entry point (preset bounds, preset zoom range) so call
// sites that already import `@galaxy/cameraController` keep working
// unchanged.
//
// Galaxy camera mode: angled-perspective (45° FOV), not orthographic. The
// angled top-down reads better for procedural planet spheres (silhouette +
// lighting carry depth cues that help the player parse the map), and the
// starfield is parented to the camera and pinned to local -Z, which only
// works under perspective.
//
// Determinism: render-side. Camera position is never read into a reducer
// (galaxy-commands.md / src/core/README.md), so this module is allowed to use
// float trigonometry / division freely.

import { GALAXY_MAP } from '@content/map';
import {
  createPlanarCameraController,
  type PlanarCameraController,
  type TargetBounds,
  type ZoomAnchor,
  type ZoomConfig,
} from '@render/cameras/planarCamera';
import { type PerspectiveCamera, type Vector3 } from 'three';

// Re-export the shared types under their historical names so existing
// imports against `@galaxy/cameraController` continue to resolve.
export type { TargetBounds, ZoomAnchor };
export type GalaxyCameraController = PlanarCameraController;

// -----------------------------------------------------------------------------
// Galaxy tuning constants
// -----------------------------------------------------------------------------
//
// Pan: scales with the keymap's per-frame `(dx, dy)` (already in world units
// per frame at zoom=1) by the current zoom factor — so panning at 2× zoom-out
// covers 2× the world per second, keeping the apparent screen-space pan rate
// roughly constant.
export const PAN_ZOOM_SCALE_MIN = 0.7;
// Zoom: multiplicative `zoom *= 1 + delta * ZOOM_SENSITIVITY`. At default
// `zoomStep=1` and a typical `WheelEvent.deltaY=100` per notch, one notch
// nudges zoom by ~10% — comfortable for a coarse map.
export const ZOOM_SENSITIVITY = 0.001;
// Zoom clamps. 0.35 → camera ~190 units above the plane (close enough to
// read planet labels and pick individual fleets); 2.5 → ~1300 units up. At 1
// the whole map stands between the side panels of an ordinary window; a narrow
// or upright one needs about 2 for that, so 2.5 leaves some margin.
export const ZOOM_MIN = 0.35;
export const ZOOM_MAX = 2.5;
// Bounding box for target clamping: around the outermost worlds of the main map
// (the tutorial's few lie inside it), so moving a world never needs a change
// here. Padding gives the player headroom to frame edge planets without the
// target snapping mid-pan; clamping is on the look-at point, not the camera
// position, so the visible window naturally extends past the bounds.
export const TARGET_BOUNDS_PADDING = 100;
const WORLD_XS = GALAXY_MAP.map((s) => s.position.x);
const WORLD_ZS = GALAXY_MAP.map((s) => s.position.y);
export const GALAXY_TARGET_MIN_X = Math.min(...WORLD_XS) - TARGET_BOUNDS_PADDING;
export const GALAXY_TARGET_MAX_X = Math.max(...WORLD_XS) + TARGET_BOUNDS_PADDING;
export const GALAXY_TARGET_MIN_Z = Math.min(...WORLD_ZS) - TARGET_BOUNDS_PADDING;
export const GALAXY_TARGET_MAX_Z = Math.max(...WORLD_ZS) + TARGET_BOUNDS_PADDING;

export const DEFAULT_TARGET_BOUNDS: TargetBounds = {
  minX: GALAXY_TARGET_MIN_X,
  maxX: GALAXY_TARGET_MAX_X,
  minZ: GALAXY_TARGET_MIN_Z,
  maxZ: GALAXY_TARGET_MAX_Z,
};

export const GALAXY_ZOOM_CONFIG: ZoomConfig = {
  sensitivity: ZOOM_SENSITIVITY,
  min: ZOOM_MIN,
  max: ZOOM_MAX,
  panFloor: PAN_ZOOM_SCALE_MIN,
};

// -----------------------------------------------------------------------------
// Back-compat pure helpers — the original module exposed these for unit
// tests; downstream tests (src/galaxy/__tests__/cameraController.test.ts)
// still call them with the galaxy-flavoured defaults, so the wrappers stay.
// -----------------------------------------------------------------------------

export { clampTargetX, clampTargetZ } from '@render/cameras/planarCamera';

export function clampZoom(zoom: number, min: number = ZOOM_MIN, max: number = ZOOM_MAX): number {
  if (zoom < min) return min;
  if (zoom > max) return max;
  return zoom;
}

export function applyZoomDelta(
  zoom: number,
  delta: number,
  sensitivity: number = ZOOM_SENSITIVITY,
  min: number = ZOOM_MIN,
  max: number = ZOOM_MAX,
): number {
  const factor = 1 + delta * sensitivity;
  const safeFactor = factor < 0.1 ? 0.1 : factor;
  return clampZoom(zoom * safeFactor, min, max);
}

export function panSpeedForZoom(zoom: number): number {
  return zoom < PAN_ZOOM_SCALE_MIN ? PAN_ZOOM_SCALE_MIN : zoom;
}

// -----------------------------------------------------------------------------
// Galaxy factory — thin wrapper supplying galaxy defaults.
// -----------------------------------------------------------------------------

export type GalaxyCameraControllerOpts = {
  readonly camera: PerspectiveCamera;
  readonly initialTarget: Vector3;
  // Override the default galaxy bounds (e.g. for a different scenario or a
  // unit test). Defaults to the main map's footprint.
  readonly bounds?: TargetBounds;
};

export function createGalaxyCameraController(
  opts: GalaxyCameraControllerOpts,
): GalaxyCameraController {
  return createPlanarCameraController({
    camera: opts.camera,
    initialTarget: opts.initialTarget,
    bounds: opts.bounds ?? DEFAULT_TARGET_BOUNDS,
    zoom: GALAXY_ZOOM_CONFIG,
  });
}
