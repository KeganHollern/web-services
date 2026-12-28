// @vitest-environment node
//
// Unit tests for the spatial-pan helper itself (audio/spatial.ts). Covers the
// camera transform math + the registry contract; the end-to-end "weapon fires,
// impact pans" path is in spatialFiringPair.test.ts.
//
// Coverage:
//   - `panToCamera` is a no-op when no active camera is registered (the
//     graceful-degradation contract: SFX still play, just unpanned).
//   - Identity-matrix camera passes world coords straight through.
//   - Translated camera produces world-pos minus camera-pos (because
//     `matrixWorldInverse` for a translate-only camera is a negative
//     translate).
//   - The same scratch `Vector3` is reused across calls — `panToCamera`
//     must not allocate a fresh `Vector3` per emit. We can't directly observe
//     the heap, but we *can* observe that the recorded `pos()` arguments are
//     plain numbers (the helper is reading `.x` / `.y` / `.z` off the scratch
//     and feeding them individually — no Vector3 leaks into Howler's call
//     site).
//   - sound id is forwarded when supplied.

import { Matrix4 } from 'three';
import { afterEach, describe, expect, test } from 'vitest';

import {
  getActiveAudioCamera,
  panToCamera,
  setActiveAudioCamera,
  type AudioCamera,
  type SpatialHowl,
} from '../spatial';

class RecordingHowl implements SpatialHowl {
  public calls: Array<{ x: number; y: number; z: number; id?: number }> = [];
  pos(x: number, y: number, z: number, id?: number): void {
    this.calls.push({ x, y, z, id });
  }
}

function identityCamera(): AudioCamera {
  return { matrixWorldInverse: new Matrix4() };
}

function translatedCamera(cx: number, cy: number, cz: number): AudioCamera {
  return {
    matrixWorldInverse: new Matrix4().makeTranslation(cx, cy, cz).invert(),
  };
}

afterEach(() => {
  // Module-scoped registry: clear so a test that registers does not bleed
  // into the next case.
  setActiveAudioCamera(null);
});

describe('panToCamera — no active camera', () => {
  test('is a no-op when no camera registered (SFX still play, just unpanned)', () => {
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 1, y: 2, z: 3 }, 42);
    expect(howl.calls).toEqual([]);
  });

  test('getActiveAudioCamera returns null until set', () => {
    expect(getActiveAudioCamera()).toBeNull();
  });
});

describe('panToCamera — identity camera', () => {
  test('passes world coords straight through to Howl.pos', () => {
    setActiveAudioCamera(identityCamera());
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 5, y: -3, z: 11 }, 7);
    expect(howl.calls).toHaveLength(1);
    expect(howl.calls[0]!.x).toBeCloseTo(5);
    expect(howl.calls[0]!.y).toBeCloseTo(-3);
    expect(howl.calls[0]!.z).toBeCloseTo(11);
    expect(howl.calls[0]!.id).toBe(7);
  });

  test('forwards pos call without sound id when soundId is omitted', () => {
    setActiveAudioCamera(identityCamera());
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 1, y: 0, z: 0 });
    expect(howl.calls).toHaveLength(1);
    expect(howl.calls[0]!.id).toBeUndefined();
  });
});

describe('panToCamera — translated camera', () => {
  test('camera at (10, 0, 0): world point (5, 0, 0) becomes camera-local (-5, 0, 0)', () => {
    setActiveAudioCamera(translatedCamera(10, 0, 0));
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 5, y: 0, z: 0 });
    expect(howl.calls).toHaveLength(1);
    expect(howl.calls[0]!.x).toBeCloseTo(-5);
    expect(howl.calls[0]!.y).toBeCloseTo(0);
    expect(howl.calls[0]!.z).toBeCloseTo(0);
  });

  test('camera at (0, 100, 0): world point (0, 0, 0) becomes camera-local (0, -100, 0)', () => {
    setActiveAudioCamera(translatedCamera(0, 100, 0));
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 0, y: 0, z: 0 });
    expect(howl.calls).toHaveLength(1);
    expect(howl.calls[0]!.x).toBeCloseTo(0);
    expect(howl.calls[0]!.y).toBeCloseTo(-100);
    expect(howl.calls[0]!.z).toBeCloseTo(0);
  });
});

describe('panToCamera — multiple calls share scratch (no allocation per call)', () => {
  test('successive calls produce independent recorded coords', () => {
    // The helper writes `.set(x, y, z).applyMatrix4(...)` into a
    // module-scoped `SCRATCH` Vector3. Two successive calls must not
    // bleed values from one into the next — i.e. the second call must
    // overwrite, not accumulate. A regression where SCRATCH is reused
    // without a clean `set()` would surface here as the second call
    // returning the first call's coords or some mixture.
    setActiveAudioCamera(identityCamera());
    const howl = new RecordingHowl();
    panToCamera(howl, { x: 1, y: 1, z: 1 });
    panToCamera(howl, { x: 2, y: 2, z: 2 });
    panToCamera(howl, { x: 3, y: 3, z: 3 });
    expect(howl.calls.map((c) => c.x)).toEqual([1, 2, 3]);
    expect(howl.calls.map((c) => c.y)).toEqual([1, 2, 3]);
    expect(howl.calls.map((c) => c.z)).toEqual([1, 2, 3]);
  });
});
