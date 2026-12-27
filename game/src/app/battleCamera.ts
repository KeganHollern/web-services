import { PerspectiveCamera, Vector3 } from 'three';

import {
  BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN,
  BATTLE_BACKGROUND_PLANE_HEIGHT,
  BATTLE_BACKGROUND_PLANE_WIDTH,
} from '@render/battleBackground';
import type { TargetBounds, ZoomConfig } from '@render/cameras';

// Battle-view camera tuning, shared by `?scene=battle` and the galaxy
// host's spectator camera. Sized for the 1000-unit `Bounds` cube
// (`defaultBattleBounds`, ±500 on each axis):
//   - FOV 45° matches the galaxy view so the two scenes feel identical.
//   - Camera at `target + (0, 900, 900)` (distance ≈ 1273) frames the full
//     1000-wide bounds at zoom=1 with ~5% margin under FOV 45°.
//   - Zoom min 0.15 brings the camera as close as ~190 units to the
//     look-at plane — close enough that the 0.30-unit projectile bolts
//     and 3×-scaled ships read clearly, and their sounds are near
//     (`BATTLE_PANNER_ATTR`, src/audio/battleSfx.ts).
//   - Zoom max 1.3 gives a touch of zoom-out room without losing the
//     action — a battle is intentionally bounded and zooming further
//     out into empty space wouldn't help the player.
//   - Target bounds pad the playfield by 100 units so the player can drag
//     a battle edge to the centre of the screen without the target snapping
//     mid-pan.
const BATTLE_CAMERA_FOV = 45;
// The closest zoom is about 190 units from the ships. A nearer plane costs depth precision, and the
// thin layers of a hull start to flicker.
const BATTLE_CAMERA_NEAR = 20;
// Far plane extends to 15 000 so the backdrop plane
// (`BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN = 5 000` in
// `src/render/battleBackground.ts`, camera-to-plane ≈ 6 300 at rest /
// ≈ 6 540 at max zoom-out) stays inside the frustum with healthy
// margin. The action itself uses < 2 000 units, so depth-buffer
// precision near the ships is unaffected.
const BATTLE_CAMERA_FAR = 15000;
const BATTLE_CAMERA_OFFSET = new Vector3(0, 900, 900);
export const BATTLE_TARGET_BOUNDS: TargetBounds = {
  minX: -600,
  maxX: 600,
  minZ: -600,
  maxZ: 600,
};
export const BATTLE_ZOOM_CONFIG: ZoomConfig = {
  sensitivity: 0.001,
  min: 0.15,
  max: 1.3,
  panFloor: 0.7,
};
// Initial zoom factor the battle controller spawns at. Mirrors
// `createPlanarCameraController`'s `initialZoom ?? 1` default — named
// here so `computeBackgroundFitZoomMax` can floor its dynamic cap
// against the same value without duplicating the literal.
const BATTLE_ZOOM_INITIAL = 1;

export function createBattleCamera(aspect: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(
    BATTLE_CAMERA_FOV,
    aspect,
    BATTLE_CAMERA_NEAR,
    BATTLE_CAMERA_FAR,
  );
  camera.position.copy(BATTLE_CAMERA_OFFSET);
  camera.lookAt(0, 0, 0);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

// Tightest zoom-out the battle camera can take before the background
// plane stops covering the frustum on either axis. Re-evaluated on every
// window resize so wider viewports (21:9, 32:9) clamp earlier than 16:9
// without the plane needing to be sized for the worst case.
//
// Geometry (mirrors battleBackground.ts): the plane sits at
// `BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN` behind the world origin along
// the rest-pose view direction, perpendicular to it. With the camera at
// `target + BATTLE_CAMERA_OFFSET * zoom`:
//
//   d_perp(zoom, tx, tz)
//     = offsetMag*zoom + behind + (tx*ox + tz*oz)/offsetMag
//
// where (ox, oy, oz) = BATTLE_CAMERA_OFFSET and (tx, tz) is the pan
// target. The frustum width at the plane is
// `2 * d_perp * tan(fov/2) * aspect`, height the same without the
// `* aspect`. The where-the-look-at-ray-hits-plane offset eats into
// available plane area:
//   hit_local_x = tx                       (plane local X = world X)
//   hit_local_y = -tz * |oy| / offsetMag   (world (0,0,tz) projected
//                                           onto the tilted plane's
//                                           local up axis)
// Solve the two "frustum fits remaining plane area" inequalities for
// `zoom`, take the tighter (smaller) one, and clamp against the
// configured `[min, max]` range so this never *opens up* zoom beyond
// the design ceiling.
export function computeBackgroundFitZoomMax(aspect: number): number {
  const ox = BATTLE_CAMERA_OFFSET.x;
  const oy = BATTLE_CAMERA_OFFSET.y;
  const oz = BATTLE_CAMERA_OFFSET.z;
  const offsetMag = BATTLE_CAMERA_OFFSET.length();
  const tanHalfFov = Math.tan((BATTLE_CAMERA_FOV * Math.PI) / 180 / 2);
  const panX = Math.max(Math.abs(BATTLE_TARGET_BOUNDS.minX), Math.abs(BATTLE_TARGET_BOUNDS.maxX));
  const panZ = Math.max(Math.abs(BATTLE_TARGET_BOUNDS.minZ), Math.abs(BATTLE_TARGET_BOUNDS.maxZ));

  // Worst-case (largest) perpendicular distance contributed by pan —
  // both axes' worst-case displacements add positively to d_perp because
  // they project onto the plane normal with sign-eating absolute values.
  const dPerpExtraFromPan = (panX * Math.abs(ox) + panZ * Math.abs(oz)) / offsetMag;

  // Plane area still available for the frustum after worst-case lateral
  // hit-offset eats into both edges.
  const lateralYPerTz = Math.abs(oy) / offsetMag;
  const availableW = BATTLE_BACKGROUND_PLANE_WIDTH - 2 * panX;
  const availableH = BATTLE_BACKGROUND_PLANE_HEIGHT - 2 * panZ * lateralYPerTz;

  // d_perp ceilings from "frustum size ≤ available plane size".
  const dPerpMaxVertical = availableH / (2 * tanHalfFov);
  const dPerpMaxHorizontal = availableW / (2 * tanHalfFov * aspect);
  const dPerpMax = Math.min(dPerpMaxVertical, dPerpMaxHorizontal);

  // Invert d_perp(zoom) to recover the tightest zoom that still fits.
  const zoomMaxFromFit =
    (dPerpMax - BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN - dPerpExtraFromPan) / offsetMag;

  // Floor the dynamic cap at the controller's initial zoom (1.0). Two
  // reasons:
  //   1. The controller spawns at zoom = 1.0; a cap below that would
  //      snap the camera inward the moment battle opens, which reads as
  //      a glitch.
  //   2. If the cap collapses all the way to BATTLE_ZOOM_CONFIG.min
  //      (extreme aspect ratios — devtools at the bottom, ultrawide
  //      monitors), the controller's wheel handler reads min === max
  //      and ignores scroll in both directions. Keeping headroom above
  //      min preserves zoom-in.
  // At extreme aspects this means the cap floors at 1.0 (or whatever
  // `BATTLE_ZOOM_CONFIG.max` is, whichever is smaller) and bars may
  // creep in near the cap with full pan applied — soft fallback rather
  // than freezing the camera.
  const dynamicCap = Math.min(BATTLE_ZOOM_CONFIG.max, zoomMaxFromFit);
  return Math.max(BATTLE_ZOOM_INITIAL, dynamicCap);
}
