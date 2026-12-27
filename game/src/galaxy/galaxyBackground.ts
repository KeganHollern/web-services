// Galaxy-scene backdrop — a camera-parented plane textured with a
// procedurally-painted starfield: a near-black deep-space void with a dense
// pinpoint starfield and nothing else. The galactic *structure* (the spiral
// arms, the warm core glow) is rendered separately by `galaxyDisc.ts` and the
// in-scene procedural stars; this backdrop is purely the distant star vista
// behind it. It deliberately carries no baked core-glow or dust bands — those
// made the frame too bright and washed out lanes, labels, and the disc.
//
// What this owns:
//   - A `THREE.Group` (`root`) the galaxy scene parents to its camera. The
//     scene positions `root` along the camera's local -Z (see
//     `GALAXY_BACKGROUND_LOCAL_Z`); the plane itself sits at `root`'s local
//     origin with no rotation, so its textured +Z face points back at the
//     camera. Being a child of the camera, the backdrop tracks the view —
//     it always fills the frame and never parallaxes as the galaxy camera
//     pans/zooms. This is the same camera-pinned-backdrop trick the old
//     procedural starfield used.
//   - A single `Mesh` with `PlaneGeometry`, sized to cover the 45° FOV at
//     the fixed camera-to-plane distance with margin for ultrawide aspects.
//   - The starfield texture itself, painted once at construction.
//
// Why camera-parented (and not a world-space plane like the battle backdrop):
//   The battle backdrop sits in world space so panning/zooming produces real
//   parallax — and it needs a zoom-fit cap (`computeBackgroundFitZoomMax`)
//   because zooming out widens the frustum at the plane. The galaxy backdrop
//   is a child of the camera, so it stays a constant distance from the camera
//   at every zoom factor and pan target; the frustum slice at the plane is
//   invariant, so a single fixed plane size covers the whole zoom/pan
//   envelope with no cap. The design intent for the galaxy map is a backdrop
//   that tracks the view, exactly like the starfield it replaces.
//
// Determinism: render-only. The procedural canvas uses `RngStream` seeded from
// a fixed string so the starfield is bit-stable across reloads. Nothing in this
// module is read by the sim, so it contributes zero to the determinism canary.

import {
  CanvasTexture,
  Color,
  FrontSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace,
} from 'three';

import { RngStream } from '@core/rng';

// Node-side tests construct galaxy scenes without a DOM (vitest
// `environment: 'node'`). `document` is undefined there, so the
// procedural-canvas path needs a sentinel to bail; the plane simply renders
// with `map: null` (solid near-black) — fine for headless tests which never
// draw a frame. Mirrors `src/render/battleBackground.ts`.
const HAS_DOCUMENT =
  typeof document !== 'undefined' && typeof document.createElement === 'function';

// Distance (camera-local -Z) at which the backdrop plane sits. The galaxy
// camera has FOV 45° and far clip 5000 (`src/galaxy/scene.ts`), so 900 keeps
// the plane well inside the far clip. Because the texture fills the whole
// plane but the camera only sees the frustum slice at this distance, the
// distance is also the vista "zoom": the farther the plane, the larger the
// visible frustum slice, so more of the texture shows. At 600 the frame saw
// only the center ~37% of the texture (too zoomed in); 900 widens that to
// ~55%, showing more of the vista. Because the plane is camera-parented this
// distance is constant across the entire zoom/pan envelope — no zoom-fit cap
// is required.
export const GALAXY_BACKGROUND_LOCAL_Z = -900;
// 16:9 plane edge lengths matching the 2k 16:9 generated art (and the 2048×1152
// procedural canvas), so the texture stays undistorted. Frustum coverage at
// FOV 45° and distance 900: height ≈ 2·900·tan(22.5°) ≈ 746, so width ≈ 1325 at
// 16:9 up to ≈ 1740 at 21:9. A 2400-wide plane covers past 21:9 (to ≈ 29:9)
// with margin at every zoom level (the distance is fixed, so coverage never
// shrinks on zoom-out the way the world-space battle plane's does). Only
// extreme 32:9 super-ultrawide would reveal the plane's left/right edges.
export const GALAXY_BACKGROUND_PLANE_WIDTH = 2400;
export const GALAXY_BACKGROUND_PLANE_HEIGHT = 1350; // 2400 * 9 / 16

// Deep-space palette. Near-black baseline (space has no atmospheric
// scattering) with a barely-there vertical gradient so the void isn't a flat
// fill. No core glow, no dust bands — the disc and in-scene stars carry the
// galactic structure; this layer is just the dark vista behind them.
const SKY_TOP = '#010206';
const SKY_BOTTOM = '#02030a';

// Procedural canvas resolution — 2k 16:9, matching the plane's 16:9 aspect so
// stars stay square and read at a consistent on-plane scale.
const CANVAS_WIDTH = 2048;
const CANVAS_HEIGHT = 1152;

const PROCEDURAL_SEED = 'galaxy-bg::vista';

export type GalaxyBackground = {
  readonly root: Group;
  // Idempotent. Disposes every GPU resource this module allocated and detaches
  // `root` from its parent (the galaxy camera).
  dispose(): void;
};

export function createGalaxyBackground(): GalaxyBackground {
  const root = new Group();
  root.name = 'GalaxyBackground';

  // `starfieldTexture` is null in headless Node tests where the canvas API is
  // unavailable — the plane then renders a solid near-black color, which is all
  // a headless test (which never draws a frame) needs.
  const starfieldTexture: CanvasTexture | null = HAS_DOCUMENT
    ? createProceduralVistaTexture()
    : null;
  const planeMaterial = new MeshBasicMaterial({
    map: starfieldTexture,
    color: starfieldTexture === null ? new Color(SKY_BOTTOM) : 0xffffff,
    side: FrontSide,
    // Backdrop sits behind everything — depth-write off so it never pollutes
    // the depth buffer planets/lanes/icons read, and renderOrder=-1000 keeps
    // it drawing first regardless of physical distance.
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const planeGeometry = new PlaneGeometry(
    GALAXY_BACKGROUND_PLANE_WIDTH,
    GALAXY_BACKGROUND_PLANE_HEIGHT,
  );
  const planeMesh = new Mesh(planeGeometry, planeMaterial);
  planeMesh.name = 'GalaxyBackground.Plane';
  planeMesh.renderOrder = -1000;
  // Don't frustum-cull. The mesh is intentionally large; Three's AABB culling
  // occasionally trips false negatives near the screen edge at extreme aspects.
  planeMesh.frustumCulled = false;
  // Plane at root's local origin, no rotation: PlaneGeometry's textured +Z face
  // points down the camera's local +Z (back toward the camera) once the scene
  // parents `root` to the camera and offsets it along local -Z. The scene owns
  // the -Z placement (see GALAXY_BACKGROUND_LOCAL_Z) so the camera's direct
  // child carries the offset.
  root.add(planeMesh);

  let disposed = false;
  return {
    root,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      planeGeometry.dispose();
      planeMaterial.dispose();
      starfieldTexture?.dispose();
      root.removeFromParent();
    },
  };
}

// 16:9 procedural deep-space starfield: a near-black vertical gradient with a
// dense pinpoint starfield on top, and nothing else. No core glow or dust
// bands — the spiral disc and in-scene stars own the galactic structure, so
// this layer stays dark to keep lanes and labels legible over it.
function createProceduralVistaTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return canvasToTexture(canvas);
  }

  const w = canvas.width;
  const h = canvas.height;
  const rng = new RngStream(PROCEDURAL_SEED);

  // 1) Near-black void with a barely-there vertical gradient.
  const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
  skyGrad.addColorStop(0, SKY_TOP);
  skyGrad.addColorStop(1, SKY_BOTTOM);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, w, h);

  // 2) Pinpoint starfield — a uniform field plus a denser diagonal sprinkle
  // that reads as a subtle band of distant stars (no painted glow behind it).
  paintStars(ctx, w, h, rng);

  return canvasToTexture(canvas);
}

function paintStars(ctx: CanvasRenderingContext2D, w: number, h: number, rng: RngStream): void {
  // Uniform field — density scales with area to keep stars-per-pixel roughly
  // constant; same tuning as the battle backdrop's starfield.
  const uniformCount = Math.round((w * h) / 4096);
  for (let i = 0; i < uniformCount; i++) {
    drawStar(ctx, rng, rng.int(0, w - 1), rng.int(0, h - 1));
  }
  // Denser sprinkle along a diagonal strip through the centre, so a faint band
  // of distant stars suggests the galactic plane without any painted glow.
  // Sample along the diagonal with a perpendicular jitter.
  const angle = -0.42;
  const dirX = Math.cos(angle);
  const dirY = Math.sin(angle);
  const normX = -dirY;
  const normY = dirX;
  const bandCount = Math.round((w * h) / 8192);
  const spread = h * 0.22;
  for (let i = 0; i < bandCount; i++) {
    const t = (rng.next() - 0.5) * w * 1.4; // along the band
    const s = (rng.next() - 0.5) * spread; // perpendicular jitter
    const x = w / 2 + dirX * t + normX * s;
    const y = h / 2 + dirY * t + normY * s;
    if (x < 0 || x >= w || y < 0 || y >= h) continue;
    drawStar(ctx, rng, x, y);
  }
}

function drawStar(ctx: CanvasRenderingContext2D, rng: RngStream, x: number, y: number): void {
  const r = rng.next();
  const radius = r < 0.94 ? 1 : r < 0.995 ? 1.5 : 2.2;
  const alpha = 0.3 + rng.next() * 0.7;
  // A touch of colour variation — most white, a few warm/cool — so the field
  // isn't a flat grey dust.
  const tint = rng.next();
  const rgb = tint < 0.85 ? '255, 255, 255' : tint < 0.93 ? '200, 215, 255' : '255, 226, 196';
  ctx.fillStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
  // Round dots, not squares — square fillRect stars read as pixel confetti.
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

function canvasToTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  // sRGB tag against the renderer's `outputColorSpace = SRGBColorSpace`,
  // matching the JPG path; otherwise output double-encodes and brightens.
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}
