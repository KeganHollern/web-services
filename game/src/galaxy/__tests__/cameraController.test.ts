// @vitest-environment node
//
// `GalaxyCameraController` coverage. The pure helpers (`clampTargetX/Z`,
// `clampZoom`, `applyZoomDelta`, `panSpeedForZoom`) are covered as math;
// the controller itself is exercised against a real `PerspectiveCamera` so
// the per-frame pose write is verified end-to-end without needing a DOM or
// a renderer.

import { describe, expect, test } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';

import {
  applyZoomDelta,
  clampTargetX,
  clampTargetZ,
  clampZoom,
  createGalaxyCameraController,
  DEFAULT_TARGET_BOUNDS,
  GALAXY_TARGET_MAX_X,
  GALAXY_TARGET_MAX_Z,
  GALAXY_TARGET_MIN_X,
  GALAXY_TARGET_MIN_Z,
  PAN_ZOOM_SCALE_MIN,
  panSpeedForZoom,
  ZOOM_MAX,
  ZOOM_MIN,
} from '../cameraController';

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

describe('cameraController — clampTargetX / clampTargetZ', () => {
  test('passes through values inside the bounds', () => {
    expect(clampTargetX(250, DEFAULT_TARGET_BOUNDS)).toBe(250);
    expect(clampTargetZ(200, DEFAULT_TARGET_BOUNDS)).toBe(200);
  });

  test('clamps below-min to min and above-max to max', () => {
    expect(clampTargetX(-9999, DEFAULT_TARGET_BOUNDS)).toBe(GALAXY_TARGET_MIN_X);
    expect(clampTargetX(9999, DEFAULT_TARGET_BOUNDS)).toBe(GALAXY_TARGET_MAX_X);
    expect(clampTargetZ(-9999, DEFAULT_TARGET_BOUNDS)).toBe(GALAXY_TARGET_MIN_Z);
    expect(clampTargetZ(9999, DEFAULT_TARGET_BOUNDS)).toBe(GALAXY_TARGET_MAX_Z);
  });

  test('honours custom bounds', () => {
    const tight = { minX: 0, maxX: 10, minZ: 0, maxZ: 10 };
    expect(clampTargetX(15, tight)).toBe(10);
    expect(clampTargetZ(-5, tight)).toBe(0);
  });
});

describe('cameraController — clampZoom', () => {
  test('passes through values inside the range', () => {
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(ZOOM_MIN)).toBe(ZOOM_MIN);
    expect(clampZoom(ZOOM_MAX)).toBe(ZOOM_MAX);
  });

  test('clamps below-min to min', () => {
    expect(clampZoom(0)).toBe(ZOOM_MIN);
    expect(clampZoom(-100)).toBe(ZOOM_MIN);
  });

  test('clamps above-max to max', () => {
    expect(clampZoom(99)).toBe(ZOOM_MAX);
  });
});

describe('cameraController — applyZoomDelta', () => {
  test('zero delta is a fixed point', () => {
    expect(applyZoomDelta(1, 0)).toBe(1);
  });

  test('positive delta zooms out (zoom factor grows)', () => {
    // Browser convention: WheelEvent.deltaY > 0 = scroll down = zoom out.
    const next = applyZoomDelta(1, 100);
    expect(next).toBeGreaterThan(1);
  });

  test('negative delta zooms in (zoom factor shrinks)', () => {
    const next = applyZoomDelta(1, -100);
    expect(next).toBeLessThan(1);
  });

  test('clamps at ZOOM_MAX even under runaway scroll', () => {
    expect(applyZoomDelta(2, 100000)).toBe(ZOOM_MAX);
  });

  test('clamps at ZOOM_MIN even when starting near the floor', () => {
    expect(applyZoomDelta(ZOOM_MIN, -100000)).toBe(ZOOM_MIN);
  });

  test('multiplicative — same fractional change at any zoom', () => {
    // 100 deltaY × 0.001 sensitivity = +10% zoom.
    const fromOne = applyZoomDelta(1, 100);
    const fromHalf = applyZoomDelta(0.5, 100);
    expect(fromOne / 1).toBeCloseTo(fromHalf / 0.5, 6);
  });
});

describe('cameraController — panSpeedForZoom', () => {
  test('returns zoom value in the normal range', () => {
    expect(panSpeedForZoom(1)).toBe(1);
    expect(panSpeedForZoom(2)).toBe(2);
  });

  test('floors at PAN_ZOOM_SCALE_MIN when zoomed in', () => {
    expect(panSpeedForZoom(0.1)).toBe(PAN_ZOOM_SCALE_MIN);
    expect(panSpeedForZoom(ZOOM_MIN)).toBe(PAN_ZOOM_SCALE_MIN);
  });
});

// -----------------------------------------------------------------------------
// Controller — wired against a real PerspectiveCamera
// -----------------------------------------------------------------------------

function makeCamera() {
  // The framing of the map: target at (250, 0, 200), camera at (250,
  // 600, 800) looking at the target. The controller derives its
  // baseOffset from this initial pose.
  const camera = new PerspectiveCamera(45, 16 / 9, 1, 5000);
  const target = new Vector3(250, 0, 200);
  camera.position.set(250, 600, 800);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  return { camera, target };
}

describe('cameraController — pan', () => {
  test('zero delta is a no-op', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.pan(0, 0);
    expect(ctrl.state.target.x).toBe(target.x);
    expect(ctrl.state.target.z).toBe(target.z);
  });

  test('dx → world-X delta on the target, dy → world-Z delta', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.pan(10, 5);
    // panSpeedForZoom(1) = 1, so deltas land 1:1.
    expect(ctrl.state.target.x).toBe(target.x + 10);
    expect(ctrl.state.target.z).toBe(target.z + 5);
  });

  test('clamps target to galaxy bounds', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.pan(99999, 99999);
    expect(ctrl.state.target.x).toBe(GALAXY_TARGET_MAX_X);
    expect(ctrl.state.target.z).toBe(GALAXY_TARGET_MAX_Z);
    ctrl.pan(-99999, -99999);
    expect(ctrl.state.target.x).toBe(GALAXY_TARGET_MIN_X);
    expect(ctrl.state.target.z).toBe(GALAXY_TARGET_MIN_Z);
  });

  test('pan delta scales with current zoom (zoomed-out pans faster)', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    // Zoom out to 2× (well below ZOOM_MAX so the test is robust to clamp).
    // applyZoomDelta(1, +700) = 1 * 1.7 = 1.7 (close enough to 2 for a
    // qualitative test). Use a clean multiplicative path: just push enough
    // delta to cross 2.0 once, but stay below ZOOM_MAX = 2.5.
    let attempts = 0;
    while (ctrl.state.zoom < 2 && attempts < 50) {
      ctrl.zoom(100);
      attempts += 1;
    }
    expect(ctrl.state.zoom).toBeGreaterThanOrEqual(2);
    expect(ctrl.state.zoom).toBeLessThanOrEqual(ZOOM_MAX);

    const before = { x: ctrl.state.target.x, z: ctrl.state.target.z };
    ctrl.pan(10, 0);
    const dx = ctrl.state.target.x - before.x;
    expect(dx).toBeCloseTo(10 * ctrl.state.zoom, 4);
  });
});

describe('cameraController — zoom', () => {
  test('zero delta is a no-op', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.zoom(0);
    expect(ctrl.state.zoom).toBe(1);
  });

  test('positive delta zooms out, negative zooms in', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.zoom(100);
    expect(ctrl.state.zoom).toBeGreaterThan(1);
    ctrl.zoom(-200);
    expect(ctrl.state.zoom).toBeLessThan(1);
  });

  test('clamps at ZOOM_MIN / ZOOM_MAX', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    for (let i = 0; i < 200; i++) ctrl.zoom(1000);
    expect(ctrl.state.zoom).toBe(ZOOM_MAX);
    for (let i = 0; i < 200; i++) ctrl.zoom(-1000);
    expect(ctrl.state.zoom).toBe(ZOOM_MIN);
  });
});

describe('cameraController — cursor-anchored zoom', () => {
  test('without anchor, zoom centers on current target (legacy behavior)', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    const startX = ctrl.state.target.x;
    const startZ = ctrl.state.target.z;
    ctrl.zoom(200);
    expect(ctrl.state.target.x).toBe(startX);
    expect(ctrl.state.target.z).toBe(startZ);
  });

  test('zoom-in toward cursor pulls target toward the cursor world point', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    // Cursor at upper-right quadrant of the canvas (NDC = +0.5, +0.5).
    // For our top-down-angled camera, that ray hits the XZ plane somewhere
    // forward-and-right of the target (+x, -z relative to target).
    // Zoom-in (negative delta) should pull the target in that direction.
    const startX = ctrl.state.target.x;
    const startZ = ctrl.state.target.z;
    ctrl.zoom(-200, { ndcX: 0.5, ndcY: 0.5 });
    expect(ctrl.state.target.x).toBeGreaterThan(startX);
    expect(ctrl.state.target.z).toBeLessThan(startZ);
  });

  test('zoom-out from cursor pushes target away from the cursor world point', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    const startX = ctrl.state.target.x;
    const startZ = ctrl.state.target.z;
    ctrl.zoom(200, { ndcX: 0.5, ndcY: 0.5 });
    expect(ctrl.state.target.x).toBeLessThan(startX);
    expect(ctrl.state.target.z).toBeGreaterThan(startZ);
  });

  test('cursor at NDC origin (screen center) keeps target unchanged', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    const startX = ctrl.state.target.x;
    const startZ = ctrl.state.target.z;
    // NDC (0, 0) = the camera's look-at axis = the target itself. So zooming
    // around that point should leave target unmoved (the world point under
    // the cursor IS the target).
    ctrl.zoom(-200, { ndcX: 0, ndcY: 0 });
    expect(ctrl.state.target.x).toBeCloseTo(startX, 4);
    expect(ctrl.state.target.z).toBeCloseTo(startZ, 4);
  });

  test('cursor world point stays pinned across the zoom step', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();

    // Probe the world point at NDC (0.3, 0.2) before zoom by reading the
    // camera's projection. We need to manually project NDC → world (the
    // controller doesn't expose its raycaster) — same plane intersection
    // math the controller uses internally.
    const projectNdcToPlane = (ndcX: number, ndcY: number) => {
      const v = new Vector3(ndcX, ndcY, -1).unproject(camera);
      const dir = v.sub(camera.position).normalize();
      const t = -camera.position.y / dir.y;
      return new Vector3().copy(camera.position).addScaledVector(dir, t);
    };

    const ndcX = 0.3;
    const ndcY = 0.2;
    const worldBefore = projectNdcToPlane(ndcX, ndcY);

    ctrl.zoom(-150, { ndcX, ndcY });
    // After zoom the controller has already re-applied the pose, so the
    // camera matrix is up-to-date.
    const worldAfter = projectNdcToPlane(ndcX, ndcY);

    // Within a small tolerance — the cursor world point survives the zoom.
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 3);
    expect(worldAfter.z).toBeCloseTo(worldBefore.z, 3);
  });

  test('clamp at galaxy bounds absorbs the cursor anchor (no NaN, no overshoot)', () => {
    // Start with target already at the +x edge so a zoom-out from a +x
    // cursor wants to push target *further* +x — which the clamp catches.
    // The expectation is graceful saturation, not perfect anchor pinning.
    const { camera } = makeCamera();
    const target = new Vector3(GALAXY_TARGET_MAX_X, 0, 200);
    camera.position.set(target.x, 600, target.z + 600);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);

    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    ctrl.zoom(200, { ndcX: -0.8, ndcY: 0 }); // zoom-out from a left-side cursor
    // No NaN, no overshoot beyond bounds.
    expect(Number.isFinite(ctrl.state.target.x)).toBe(true);
    expect(Number.isFinite(ctrl.state.target.z)).toBe(true);
    expect(ctrl.state.target.x).toBeLessThanOrEqual(GALAXY_TARGET_MAX_X);
    expect(ctrl.state.target.x).toBeGreaterThanOrEqual(GALAXY_TARGET_MIN_X);
  });

  test('zoom at clamped boundary (no zoom change) is a no-op', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    // Saturate at ZOOM_MAX.
    for (let i = 0; i < 200; i++) ctrl.zoom(1000);
    expect(ctrl.state.zoom).toBe(ZOOM_MAX);
    const targetX = ctrl.state.target.x;
    const targetZ = ctrl.state.target.z;
    // Further zoom-out at any anchor → no zoom change → target untouched.
    ctrl.zoom(1000, { ndcX: 0.5, ndcY: 0.5 });
    expect(ctrl.state.target.x).toBe(targetX);
    expect(ctrl.state.target.z).toBe(targetZ);
  });
});

describe('cameraController — update writes pose to camera', () => {
  test('initial pose matches the camera handed in', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    const before = camera.position.clone();
    ctrl.update();
    // First update is "dirty" by construction (the controller marks state
    // dirty at init) — applying it should reproduce the same pose because
    // zoom=1 and target hasn't moved.
    expect(camera.position.x).toBeCloseTo(before.x, 6);
    expect(camera.position.y).toBeCloseTo(before.y, 6);
    expect(camera.position.z).toBeCloseTo(before.z, 6);
  });

  test('pan moves camera position by the same target delta (XZ plane)', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update(); // settle
    const before = camera.position.clone();
    ctrl.pan(50, 30);
    ctrl.update();
    // Camera = target + baseOffset * zoom; target moved by (50, 0, 30) on the
    // XZ plane, so camera position translates by the same vector at zoom=1.
    expect(camera.position.x - before.x).toBeCloseTo(50, 6);
    expect(camera.position.z - before.z).toBeCloseTo(30, 6);
    // Y unchanged because target.y stays 0 and baseOffset is constant.
    expect(camera.position.y).toBeCloseTo(before.y, 6);
  });

  test('zoom-out moves camera position farther along the offset vector', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.update();
    const baseDistance = camera.position.distanceTo(ctrl.state.target);
    // Push zoom up; clamp is permissive so a 500-deltaY scroll is fine.
    ctrl.zoom(500);
    ctrl.update();
    const newDistance = camera.position.distanceTo(ctrl.state.target);
    expect(newDistance).toBeGreaterThan(baseDistance);
    expect(newDistance / baseDistance).toBeCloseTo(ctrl.state.zoom, 4);
  });

  test('idempotent on second call with no input', () => {
    const { camera, target } = makeCamera();
    const ctrl = createGalaxyCameraController({ camera, initialTarget: target });
    ctrl.pan(10, 10);
    ctrl.update();
    const after = camera.position.clone();
    // Second update with no changes — pose unchanged.
    ctrl.update();
    expect(camera.position.x).toBe(after.x);
    expect(camera.position.y).toBe(after.y);
    expect(camera.position.z).toBe(after.z);
  });
});
