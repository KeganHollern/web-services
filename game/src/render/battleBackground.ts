// Battle-scene backdrop — a large world-space plane positioned behind
// the action along the battle camera's rest-pose view direction,
// textured with either a real picture from `public/battle-bg/` or, when
// the asset is absent / fails to load, a procedurally-painted canvas that
// draws a top-down planet disc against a dark starfield.
//
// What this owns:
//   - A `THREE.Group` (`root`) the caller adds to the battle's
//     `renderRoot`.
//   - A single `Mesh` with `PlaneGeometry`. Plane position + orientation
//     are set ONCE at construction (no per-frame update): centered along
//     the canonical battle-camera view direction, far enough back to sit
//     outside the action and inside the camera's far clip, oriented to
//     face the rest-pose camera so at zero pan/zoom the image reads
//     centered and undistorted. As the player pans / zooms, the camera
//     moves but the plane stays put — perspective produces real parallax
//     (the image shifts slightly relative to the action), exactly the
//     skybox feel the design called for.
//   - The texture itself. Procedural fallback runs immediately so the
//     first frame has a backdrop; when the bundled image fetch resolves,
//     the texture swaps and the procedural canvas is disposed.
//
// Why a world-space plane and not `scene.background` or an inverted
// skybox sphere:
//   - `scene.background` is camera-locked: panning produces zero
//     parallax. The design called for a real skybox feel where the
//     backdrop shifts slightly with the camera.
//   - An equirectangular skybox sphere severely distorts the bottom of
//     the image (everything south of latitude ≈ 60° gets pinched toward
//     a single south-pole point), which mangles a top-down planet shot
//     into an unrecognizable smear. The world-space plane preserves the
//     image 1:1 at the rest pose and only mildly skews at extreme pan,
//     which reads as natural perspective.
//
// Design intent: the image is the *entire* battle backdrop — a top-down
// view of the planet against deep space. The 3D world (ships, projectiles)
// renders on top. No separate foreground planet sphere because the image
// already contains the planet.
//
// Picture selection: `@galaxy/systemBackground#pickBackdrop`, from the
// lists in `src/content/backdrops/`. Same system always gets the same
// backdrop.
//
// Asset swap path: the procedural fallback runs immediately; if the
// picture loads, the texture is swapped in and the canvas texture
// disposed. If the load fails (404, network), we keep the procedural
// texture and log nothing — silent fallback is the contract.
//
// Determinism: the procedural starfield uses `RngStream` seeded from the
// systemId, so the canvas image is bit-stable per system across reloads.
// The sim itself never reads anything from this module — the renderer
// runs entirely off render-side data and contributes zero to the
// determinism canary.

import {
  CanvasTexture,
  Color,
  FrontSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  Vector3,
} from 'three';

import { RngStream } from '@core/rng';
import type { EraId } from '@core/types';
import { type BiomeId } from '@assets/procedural';
import { publicUrl } from '@assets/url';
import { pickBackdrop } from '@galaxy/systemBackground';
import { getBiome } from '@galaxy/systemRegistry';

// Node-side tests construct BattleScenes with `attachRender: true` to
// exercise InstancedMesh lifecycle without a DOM (vitest `environment:
// 'node'`). `document` is undefined in that environment, so the
// procedural-canvas path needs a sentinel to bail. The plane simply
// renders with `map: null` (solid black) — fine for headless tests
// which never actually draw a frame.
const HAS_DOCUMENT =
  typeof document !== 'undefined' && typeof document.createElement === 'function';

// Canonical battle-camera rest pose. Mirrors `BATTLE_CAMERA_OFFSET` in
// `src/main.ts` (`createBattleCamera`). The planar controller only pans
// (xz) and zooms (along this same offset vector) — it never re-pitches
// the camera — so this fixed reference is enough to orient the backdrop
// plane perpendicular to the rest-pose view direction.
const REST_CAMERA_POSITION = new Vector3(0, 900, 900);
// Distance from world origin along the rest-pose view direction at which
// the backdrop plane sits. Tuned so the parallax ratio between
// background and action reads "natural" — not "wallpapered to the
// screen" (the 30 000 distance the previous tuning used produced a
// 1/25 ratio that felt glued in place) and not "background is right
// next to the action" (the 2 500 tuning produced obvious zoom-in on
// forward pan). At 5 000 the rest-pose camera sits ~6 300 units from
// the plane vs ~1 300 units from the action plane — about a 1/5
// parallax ratio, so a 600-unit camera pan shifts the background by
// roughly 5° (12 % of viewport width) while forward pan changes the
// camera-to-plane distance by ~9 % (visible but reads as natural
// perspective, not "zooming toward the planet").
// Re-exported so the host (`src/main.ts`) can derive the
// background-fit zoom cap from the same geometry the plane uses —
// see `computeBackgroundFitZoomMax`. Bumping these here automatically
// loosens that cap; no second source of truth.
export const BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN = 5000;
// 16:9 plane edge lengths. The bundled pictures are 16:9 (2752×1504);
// matching the plane's aspect here keeps the texture undistorted
// (planet stays round, stars stay round). Sizing math: at
// `BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN = 5 000` the worst-case
// camera (zoom-out 1.3× at (0, 1170, 1170)) sits ~6 540 units from
// the plane; with FOV 45° vertical that's a frustum slice ≈ 5 420
// tall / ≈ 9 640 wide on a 16:9 viewport.
//
// `PLANE_WIDTH = 20 000` (and matching 16:9 `PLANE_HEIGHT = 11 250`)
// covers the frustum at the configured max zoom + full ±600 pan
// envelope on viewports up to ~3.1 aspect — i.e. browser windows with
// devtools docked at the bottom and 21:9 ultra-wides comfortably,
// 32:9 ultra-wides at the edge. The earlier 14 000 × 7 875 plane only
// covered to ~2.0 aspect, which left black bars on either side
// whenever the player zoomed all the way out and panned to the bounds
// on a wider viewport. Widening the plane costs a proportional drop
// in texture pixels per world unit (the 2752×1504 bundled pictures and
// 2048×1152 procedural canvas stretch over more world area) but the
// art is detailed enough that rest-pose framing still reads fine.
//
// Aspects past ~3.1 still get a dynamic zoom cap from
// `computeBackgroundFitZoomMax` in main.ts as a safety net; that cap
// is floored at the controller's initial zoom so the wheel never
// freezes outright even when the plane physically can't cover the
// frustum.
export const BATTLE_BACKGROUND_PLANE_WIDTH = 20000;
export const BATTLE_BACKGROUND_PLANE_HEIGHT = 11250; // 20000 * 9 / 16

type Variant = {
  readonly skyTop: string;
  readonly skyBottom: string;
  readonly accent: string;
  readonly planetCore: string;
  readonly planetEdge: string;
  readonly planetRim: string;
};

// Per-biome palette pool. Each row is a complete look (sky gradient + accent +
// planet core/edge/rim) so the procedural fallback for a system reads as the
// same "feel" its biome's pictures have, until the image has loaded or in
// case it is absent. Sky stays near-black across biomes: space here is dark with
// pinpoint stars, not nebula-lit. Keyed by the authored `GalaxyBiome` so every
// system's backdrop matches the sphere it was fighting over.
const BIOME_VARIANTS: Record<BiomeId, Variant> = {
  // Bands of gold + ochre + cream.
  'gas-giant': {
    skyTop: '#02030a',
    skyBottom: '#050608',
    accent: '#d4a45a',
    planetCore: '#c89a5e',
    planetEdge: '#5a3f1c',
    planetRim: '#ffd9a0',
  },
  // Green continental world.
  forest: {
    skyTop: '#020306',
    skyBottom: '#040508',
    accent: '#2a8b4d',
    planetCore: '#3a9c5a',
    planetEdge: '#0a3320',
    planetRim: '#a5e8c0',
  },
  // Rocky lava world, dark with molten cracks.
  lava: {
    skyTop: '#020203',
    skyBottom: '#050304',
    accent: '#ff6020',
    planetCore: '#3a2018',
    planetEdge: '#0c0604',
    planetRim: '#ff7030',
  },
  // Desert, warm tans.
  desert: {
    skyTop: '#070501',
    skyBottom: '#050403',
    accent: '#d9b06a',
    planetCore: '#c9a464',
    planetEdge: '#6b4a22',
    planetRim: '#ffe0a8',
  },
  // Ice world, cold blue-white.
  ice: {
    skyTop: '#03060c',
    skyBottom: '#050709',
    accent: '#bcdcf2',
    planetCore: '#cfe2f2',
    planetEdge: '#4a6a86',
    planetRim: '#ffffff',
  },
  // Ocean world, deep teal.
  ocean: {
    skyTop: '#02050a',
    skyBottom: '#040608',
    accent: '#2a8aa8',
    planetCore: '#1d6a8a',
    planetEdge: '#0a2c3e',
    planetRim: '#9fe0f0',
  },
  // Planet-wide city, dark plates lit by city glow.
  city: {
    skyTop: '#04060a',
    skyBottom: '#050608',
    accent: '#ffd98a',
    planetCore: '#394a60',
    planetEdge: '#10161f',
    planetRim: '#ffe7b0',
  },
  // Barren rock, cool grey.
  barren: {
    skyTop: '#040406',
    skyBottom: '#050506',
    accent: '#9a9aa2',
    planetCore: '#6f6f74',
    planetEdge: '#26262c',
    planetRim: '#c8c8d0',
  },
  // Swamp, murky green-brown.
  swamp: {
    skyTop: '#040603',
    skyBottom: '#050604',
    accent: '#6b7a3a',
    planetCore: '#4a5230',
    planetEdge: '#1c2210',
    planetRim: '#aebd7a',
  },
};

export type BattleBackground = {
  readonly root: Group;
  // Idempotent. Disposes every GPU resource this module allocated.
  dispose(): void;
};

export type BattleBackgroundOptions = {
  // The system this battle takes place in. Drives picture selection and
  // procedural-starfield seeding. Caller passes `'unknown'` when the
  // systemId is genuinely missing (e.g. legacy headless tests).
  readonly systemId: string;
  // The era being played. The tutorial's worlds share their ids with worlds
  // on the main map, so without this they show the main map's pictures.
  readonly era?: EraId;
  // Optional override for the image load path. Defaults to the picked
  // picture in `public/battle-bg/`. Tests can pass `null` to skip the
  // network entirely.
  readonly imageUrl?: string | null;
};

export function createBattleBackground(opts: BattleBackgroundOptions): BattleBackground {
  // The palette follows the picture, so the drawn planet that shows until the
  // picture has loaded is of the same kind.
  const picture = pickBackdrop(opts.systemId, opts.era);
  const variant = BIOME_VARIANTS[picture?.kind ?? getBiome(opts.systemId, opts.era)];

  const root = new Group();
  root.name = 'BattleBackground';

  // ---- Plane mesh -------------------------------------------------------
  // `proceduralTexture` is null in headless Node tests where the canvas
  // API is unavailable — the plane falls back to a solid `skyBottom`
  // color until the async image swap (also a no-op in tests) would
  // resolve.
  const proceduralTexture: CanvasTexture | null = HAS_DOCUMENT
    ? createProceduralBackdropTexture(opts.systemId, variant)
    : null;
  const planeMaterial = new MeshBasicMaterial({
    map: proceduralTexture,
    color: proceduralTexture === null ? new Color(variant.skyBottom) : 0xffffff,
    side: FrontSide,
    // Plane sits at world depth (behind the action) — depth-write off so
    // we don't pollute the depth buffer the InstancedShipRenderer reads,
    // but depth-test ON so it occludes correctly behind anything closer
    // to the camera. renderOrder=-1000 keeps it drawing first regardless.
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const planeGeometry = new PlaneGeometry(
    BATTLE_BACKGROUND_PLANE_WIDTH,
    BATTLE_BACKGROUND_PLANE_HEIGHT,
  );
  const planeMesh = new Mesh(planeGeometry, planeMaterial);
  planeMesh.name = 'BattleBackground.Plane';
  planeMesh.renderOrder = -1000;
  // Don't frustum-cull. The mesh is intentionally large; Three.js's AABB
  // culling occasionally trips false negatives near the screen edge at
  // extreme aspect ratios.
  planeMesh.frustumCulled = false;

  // Position once: along the rest-pose view direction, behind the action.
  // The world origin sits at the centre of the battle bounds, so placing
  // the plane "behind the origin" along the view direction keeps it
  // centred under the camera even as the player pans the controller
  // target inside `BATTLE_TARGET_BOUNDS`.
  const viewDirection = new Vector3()
    .subVectors(new Vector3(0, 0, 0), REST_CAMERA_POSITION)
    .normalize();
  planeMesh.position.copy(viewDirection).multiplyScalar(BATTLE_BACKGROUND_PLANE_BEHIND_ORIGIN);
  // Orient the plane so its textured face (+Z in PlaneGeometry's local
  // frame) points back at the rest-pose camera. Three.js `lookAt`
  // rotates +Z toward the target, which is exactly the contract we want.
  planeMesh.lookAt(REST_CAMERA_POSITION);
  root.add(planeMesh);

  // ---- Async image swap ------------------------------------------------
  // Procedural texture is mounted right now so the first frame is never
  // blank. If the image fetch resolves, we swap; if it rejects (404 / no
  // network) we silently keep the procedural fallback. Skipped in
  // headless environments — `TextureLoader` would need a browser image
  // decoder that doesn't exist under `vitest` Node.
  let activeMapTexture: Texture | null = proceduralTexture;
  let disposed = false;
  const pictureUrl = picture === null ? null : publicUrl(`battle-bg/${picture.file}`);
  const imageUrl = opts.imageUrl !== undefined ? opts.imageUrl : pictureUrl;
  if (imageUrl !== null && HAS_DOCUMENT) {
    const loader = new TextureLoader();
    loader.load(
      imageUrl,
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        // The pictures are authored in sRGB; without this tag the renderer
        // (`outputColorSpace = SRGBColorSpace` in `src/render/renderer.ts`)
        // treats the texture as linear and double-encodes it on output,
        // which visibly brightens the image vs how it reads on disk.
        loaded.colorSpace = SRGBColorSpace;
        const previous = activeMapTexture;
        planeMaterial.map = loaded;
        planeMaterial.color = new Color(0xffffff);
        planeMaterial.needsUpdate = true;
        activeMapTexture = loaded;
        previous?.dispose();
      },
      undefined,
      () => {
        // Silent fallback per module-header contract.
      },
    );
  }

  return {
    root,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      planeGeometry.dispose();
      planeMaterial.dispose();
      activeMapTexture?.dispose();
      activeMapTexture = null;
      root.removeFromParent();
    },
  };
}

// 16:9 procedural backdrop: deterministic starfield + a small off-center
// procedural planet disc. Used as the immediate-mount fallback so the
// first frame is never blank when the bundled picture hasn't decoded yet
// (and as the permanent backdrop if its fetch fails). 16:9 like the
// pictures, so both read at the same on-plane scale.
function createProceduralBackdropTexture(systemId: string, variant: Variant): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1152;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return canvasToTexture(canvas);
  }

  paintStarfieldBackdrop(ctx, canvas.width, canvas.height, systemId, variant);

  // Procedural planet — small (radius ~ 1/10 of canvas width) and
  // off-center, matching the "planet in the distance, off to one side"
  // framing the bundled pictures have.
  const cx = canvas.width * 0.72;
  const cy = canvas.height * 0.38;
  const planetRadius = canvas.width * 0.1;
  paintProceduralPlanet(ctx, cx, cy, planetRadius, variant, systemId);

  return canvasToTexture(canvas);
}

function canvasToTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  // Pictures and authored sRGB canvases both need the sRGB tag against the
  // renderer's `outputColorSpace = SRGBColorSpace`; otherwise output
  // double-encodes the texture and visibly brightens the image vs how
  // it reads on disk.
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function paintStarfieldBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  systemId: string,
  variant: Variant,
): void {
  // 1) Near-black void — space has no atmospheric scattering, so the
  // baseline reads almost true black. The subtle vertical gradient
  // hints at a far nebula band without faking sky-glow.
  const skyGrad = ctx.createLinearGradient(0, 0, 0, height);
  skyGrad.addColorStop(0, variant.skyTop);
  skyGrad.addColorStop(1, variant.skyBottom);
  ctx.fillStyle = skyGrad;
  ctx.fillRect(0, 0, width, height);

  // 2) Sparse starfield — pure-white dots with size + alpha jitter.
  // Deterministic per systemId so reloads paint identical stars.
  // Density scales with canvas area to keep stars-per-pixel roughly
  // constant across canvas sizes; tuned so the 3072² canvas reads as
  // populated-but-not-busy at battle-view zoom.
  const starRng = new RngStream(`battle-bg-stars::${systemId}`);
  const starCount = Math.round((width * height) / 4096);
  for (let i = 0; i < starCount; i++) {
    const x = starRng.int(0, width - 1);
    const y = starRng.int(0, height - 1);
    const r = starRng.next();
    const size = r < 0.94 ? 2 : r < 0.995 ? 3 : 4;
    const alpha = 0.3 + starRng.next() * 0.7;
    ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
    ctx.fillRect(x, y, size, size);
  }
}

function paintProceduralPlanet(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  variant: Variant,
  systemId: string,
): void {
  // Radial gradient core→edge to fake spherical shading.
  const planetGrad = ctx.createRadialGradient(
    cx - radius * 0.3,
    cy - radius * 0.3,
    radius * 0.1,
    cx,
    cy,
    radius,
  );
  planetGrad.addColorStop(0, variant.planetCore);
  planetGrad.addColorStop(0.7, variant.planetEdge);
  planetGrad.addColorStop(1, '#000000');
  ctx.fillStyle = planetGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();

  // Surface noise — accent flecks clipped to the planet disc, breaking
  // up the smooth gradient.
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();
  const surfaceRng = new RngStream(`battle-bg-surface::${systemId}`);
  const surfaceCount = 220;
  for (let i = 0; i < surfaceCount; i++) {
    const angle = surfaceRng.next() * Math.PI * 2;
    const dist = Math.sqrt(surfaceRng.next()) * radius;
    const x = cx + Math.cos(angle) * dist;
    const y = cy + Math.sin(angle) * dist;
    const size = 2 + surfaceRng.int(0, 6);
    const alpha = 0.06 + surfaceRng.next() * 0.18;
    ctx.fillStyle = hexToRgba(variant.accent, alpha);
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Thin atmospheric rim on the lit edge — limb of the planet, not a
  // halo, so it doesn't contradict "no atmospheric scattering in space".
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx - radius * 0.05, cy - radius * 0.05, radius * 1.005, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = hexToRgba(variant.planetRim, 0.45);
  ctx.stroke();
  ctx.restore();
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (m === null) return `rgba(255, 255, 255, ${alpha})`;
  const r = parseInt(m[1]!, 16);
  const g = parseInt(m[2]!, 16);
  const b = parseInt(m[3]!, 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const __testing = {
  BIOME_VARIANTS,
};
