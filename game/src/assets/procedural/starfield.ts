// Procedural starfield for the galaxy scene background. The result is a
// Group containing a large dark plane (so coverage is solid even where
// stars are sparse) plus a Points cloud of pinpoint stars in front of it.
// Both pieces use renderOrder = -2 / -1 with depthWrite:false, so they
// draw before everything else AND never write z-values that could occlude
// later-drawn meshes — the galaxy scene parents this group to the camera
// (or pushes it far back) and trusts the renderOrder + depthWrite-off
// combo to keep it behind ships, fleet icons, and planets regardless of
// physical distance. With depthWrite:true the plane would hide every mesh
// that is farther from the camera than the plane.
//
// Star positions are drawn from a seeded LCG so the same seed always yields
// the same starfield. Asset code isn't on the determinism contract path
// (determinism.md — that applies to core/ and sim layers), but identical
// input → identical output is the right discipline for a content pipeline
// and lets the GalaxyScene snapshot test a fixed seed if it wants to.

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Points,
  PointsMaterial,
} from 'three';
import { registerAsset } from '../registry';

export type StarfieldOpts = {
  size?: number;
  starCount?: number;
  seed?: number;
};

const DEFAULTS: Required<StarfieldOpts> = {
  size: 200,
  starCount: 1500,
  seed: 7,
};

function lcg(seed: number): () => number {
  let s = (seed | 0) || 1;
  return () => {
    s = Math.imul(s, 1664525) + 1013904223;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

export function createStarfield(opts: StarfieldOpts = {}): Group {
  const o = { ...DEFAULTS, ...opts };
  const group = new Group();

  // Backdrop plane — near-black (not pure black) so a cleared frame isn't
  // identical to the starfield void; gives a tonemapped baseline for the
  // additive star points to sit on.
  const planeGeo = new PlaneGeometry(o.size, o.size);
  const planeMat = new MeshBasicMaterial({
    color: new Color(0x05060a),
    depthWrite: false,
  });
  const plane = new Mesh(planeGeo, planeMat);
  plane.renderOrder = -2;
  group.add(plane);

  const positions = new Float32Array(o.starCount * 3);
  const colors = new Float32Array(o.starCount * 3);
  const rand = lcg(o.seed);
  const tmpColor = new Color();

  for (let i = 0; i < o.starCount; i++) {
    positions[i * 3] = (rand() - 0.5) * o.size;
    positions[i * 3 + 1] = (rand() - 0.5) * o.size;
    // Push points slightly toward camera-side of the backdrop so they don't
    // z-fight with the plane under any reasonable camera distance.
    positions[i * 3 + 2] = 0.5;

    // Hue ranges over a narrow band centered on cool white — cyan-leaning
    // dwarfs through neutral white through a touch of warm. Keeps the
    // starfield vivid without veering into rainbow territory.
    const hue = 0.55 + (rand() - 0.5) * 0.2;
    const lum = 0.55 + rand() * 0.4;
    tmpColor.setHSL(hue, 0.25, lum);
    colors[i * 3] = tmpColor.r;
    colors[i * 3 + 1] = tmpColor.g;
    colors[i * 3 + 2] = tmpColor.b;
  }

  const starGeo = new BufferGeometry();
  starGeo.setAttribute('position', new BufferAttribute(positions, 3));
  starGeo.setAttribute('color', new BufferAttribute(colors, 3));

  const starMat = new PointsMaterial({
    size: 0.6,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    blending: AdditiveBlending,
    depthWrite: false,
  });

  const stars = new Points(starGeo, starMat);
  stars.renderOrder = -1;
  group.add(stars);

  return group;
}

export const STARFIELD_ASSET_ID = 'starfield:default';

export function registerStarfieldAssets(): void {
  registerAsset(STARFIELD_ASSET_ID, () => createStarfield());
}
