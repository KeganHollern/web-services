// Spatial-pan helper: where a sound comes from, as seen from the camera
// (docs/audio.md, Sounds in a battle).
//
// What this module owns:
//   - A single "active audio camera" registry. The scene in view calls
//     `setActiveAudioCamera(camera)` each frame and
//     `setActiveAudioCamera(null)` on detach; SFX subscribers
//     (battleSfx.ts: weapon.fired / ship.destroyed / projectile.hit /
//     projectile.nearMiss) call `panToCamera(howl, position, soundId?)`
//     to transform the event's world-space position into camera-relative
//     coords and feed it to Howler's spatial panner via `Howl.pos()`.
//   - A scratch `Vector3` reused across every `panToCamera` call: a 200-ship
//     melee can fire and impact ~hundreds of voices in a single committed
//     tick, and none of those paths may allocate.
//
// What this module does NOT own:
//   - The camera itself (the render side / scene manager does).
//   - The Howl loading and channel registration (howl.ts / channels.ts).
//   - The decision of *which* event triggers a pan (battleSfx.ts).
//   - How fast sounds fade with distance (`BATTLE_PANNER_ATTR`, battleSfx.ts).
//
// Determinism boundary:
//   Pure render side. The sim never imports this module (the
//   import-graph test asserts the inverse). The active-camera registry
//   is process-global because Howler itself is — there is one panner
//   listener per AudioContext, one AudioContext per session.
//
// Why a registry rather than a parameter on every emit:
//   The audio bus carries `{ position }` payloads — there is no sim-side
//   knowledge of "the camera." With a registry only the audio side needs the
//   Three.js Camera reference.

import { Vector3 } from 'three';
import type { Camera } from 'three';

// Structural subset of Three.js `Camera`. Every Three camera (Perspective,
// Orthographic, ArrayCamera, …) carries `matrixWorldInverse` as a Matrix4 —
// declaring our own narrow interface lets the test harness pass a synthetic
// camera (e.g. an identity-matrix stub) without instantiating a real
// PerspectiveCamera. Production binds `Camera` from three.
export interface AudioCamera {
  readonly matrixWorldInverse: Camera['matrixWorldInverse'];
}

// Structural subset of `Howl` for the spatial-pan call. Declared narrow so
// the unit tests can pass a recording stub with just `pos` (the
// `WeaponFireHowl` / `ShipExplosionHowl` interfaces in `battleSfx.ts` do
// not need to extend; `panToCamera` accepts anything that has `pos`).
export interface SpatialHowl {
  pos(x: number, y: number, z: number, id?: number): unknown;
}

// World-space position payload — matches the `AudioEventPosition` shape on
// the audio bus (`bus.ts`). Not imported from `bus.ts` to keep the seam
// one-directional (bus is the producer; spatial is the consumer-side
// helper, and we don't want a cycle).
export interface PositionLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

// Module-scoped scratch vec — `applyMatrix4` writes in place, no Vector3
// allocation per call. Declared at module scope rather than function scope
// so the V8 hidden-class is fixed at module load and the same vec is
// reused across every emit on the hot path.
const SCRATCH = new Vector3();

let activeCamera: AudioCamera | null = null;

// Register the camera the spatial pan reads from. Called by:
//   - `BattleScene.renderUpdate`, every frame, with the camera of the host.
//   - The same scene on detach with `null` so a torn-down battle does not
//     leave a dangling camera reference (pointing at a disposed camera
//     would mean Howl.pos() reads a stale matrixWorldInverse).
//
// Setting the camera is idempotent and safe even when no SFX have been
// emitted yet.
export function setActiveAudioCamera(camera: AudioCamera | null): void {
  activeCamera = camera;
}

export function getActiveAudioCamera(): AudioCamera | null {
  return activeCamera;
}

// Transform `worldPosition` into camera-local coords and feed to
// `howl.pos(x, y, z, soundId?)`. When `soundId` is supplied, Howler pans
// that specific voice (the multi-voice weapon-fire path in battleSfx.ts);
// when it is omitted, Howler applies the pan to every voice on the Howl
// (the single-voice ship-destroyed / projectile-impact / near-miss paths).
//
// No-op when no active camera is registered. Render-side scenes that
// don't have a meaningful spatial axis (the lobby, the galaxy view) simply
// leave the camera unset; SFX still play, just unpanned.
export function panToCamera(
  howl: SpatialHowl,
  worldPosition: PositionLike,
  soundId?: number,
): void {
  const camera = activeCamera;
  if (camera === null) return;
  // `applyMatrix4` writes into SCRATCH in place. We .set() first to seed
  // the world-space coords; the matrix multiply then leaves SCRATCH in
  // camera-local coords (the +X / +Y / +Z axes of the camera's local
  // frame — Howler's panner consumes these directly as the listener-
  // relative position).
  SCRATCH.set(worldPosition.x, worldPosition.y, worldPosition.z);
  SCRATCH.applyMatrix4(camera.matrixWorldInverse);
  if (soundId !== undefined) {
    howl.pos(SCRATCH.x, SCRATCH.y, SCRATCH.z, soundId);
  } else {
    howl.pos(SCRATCH.x, SCRATCH.y, SCRATCH.z);
  }
}
