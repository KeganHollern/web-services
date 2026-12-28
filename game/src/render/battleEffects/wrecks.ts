// Ships while they break up. The hull comes apart in a few large pieces that
// drift away from each other, glow where they were torn, cool, darken and fall to
// dust. The ship renderer drops a ship the moment it is destroyed, so its hull is
// drawn here from then on, with the same material and light.
//
// Like the particles, a wreck is written once and moved by the shader.

import {
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  type Mesh,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
} from 'three';
import type { ShipClassId } from '@core/types';
import { SHIP_RENDER_SCALE } from '../instancedShip';
import { loadShipSync } from '../loader';
import { MAX_PIECES, splitHull, type SplitHull } from './splitHull';

/** Of one class and side at the same time. When there are more, the oldest goes. */
export const MAX_WRECKS = 12;

export type WreckStyle = {
  /** How long it stays, in ticks. */
  readonly life: number;
  /** How far the outermost piece drifts, in world units per tick. */
  readonly spread: number;
  /** How fast the pieces turn, in radians per tick. */
  readonly spin: number;
};

export type Wreck = {
  readonly shipClass: ShipClassId;
  readonly side: string;
  readonly matrix: Matrix4;
  /** The ship's own movement, per tick. It goes on. */
  readonly velocity: { readonly x: number; readonly y: number; readonly z: number };
  readonly born: number;
  readonly style: WreckStyle;
  readonly seed: number;
};

export type HullShape = {
  readonly halfLength: number;
  readonly widthAt: SplitHull['widthAt'];
};
const NO_HULL: HullShape = { halfLength: 1, widthAt: () => 0.3 };

export type WreckRenderer = {
  readonly root: Group;
  add(wreck: Wreck): void;
  /** Cuts a class of ship ahead of time, so that its first loss doesn't cost a frame. */
  prepare(shipClass: ShipClassId, side: string): boolean;
  /** The size of a hull, in world units and shares of it. */
  shape(shipClass: ShipClassId, side: string): HullShape;
  update(time: number): void;
  dispose(): void;
};

const HEAD_VERTEX = /* glsl */ `
#include <common>
uniform float uTime;
uniform vec3 uCenters[${MAX_PIECES}];
uniform float uHalf;
attribute vec2 aPiece;
attribute vec4 aLoss; // born, life, spread, spin
attribute vec4 aFlight; // movement per tick, seed
varying vec3 vHull;
varying float vCut;
varying float vAge;

vec3 scatter3(float n) {
  return fract(sin(vec3(n, n + 1.7, n + 3.1) * 12.9898) * 43758.5453) - 0.5;
}
mat3 turned(vec3 axis, float angle) {
  float s = sin(angle), c = cos(angle), k = 1.0 - c;
  return mat3(
    c + axis.x * axis.x * k, axis.x * axis.y * k + axis.z * s, axis.x * axis.z * k - axis.y * s,
    axis.x * axis.y * k - axis.z * s, c + axis.y * axis.y * k, axis.y * axis.z * k + axis.x * s,
    axis.x * axis.z * k + axis.y * s, axis.y * axis.z * k - axis.x * s, c + axis.z * axis.z * k
  );
}
`;

// Before the normal is used: how this piece has turned by now.
const TURN_VERTEX = /* glsl */ `
float wTicks = max(uTime - aLoss.x, 0.0);
vec3 wCenter = uCenters[int(aPiece.x + 0.5)];
vec3 wRandom = scatter3(aFlight.w * 91.7 + aPiece.x * 7.13);
mat3 wTurn = turned(normalize(wRandom.zxy + vec3(0.0, 0.0, 0.35)), (0.5 + wRandom.x) * aLoss.w * wTicks);
#include <beginnormal_vertex>
objectNormal = wTurn * objectNormal;
`;

const MOVE_VERTEX = /* glsl */ `
#include <begin_vertex>
vHull = position;
vCut = aPiece.y;
vAge = wTicks / aLoss.y;
float wScale = dot(instanceMatrix[0].xyz, instanceMatrix[0].xyz);
// The spread is in world units, the piece in units of the model.
vec3 wAway = (wCenter / uHalf + wRandom * vec3(0.5, 0.45, 0.25)) * aLoss.z * wTicks / sqrt(wScale);
transformed = wTurn * (position - wCenter) + wCenter + wAway;
transformed += (aFlight.xyz * wTicks) * mat3(instanceMatrix) / wScale;
`;

const HEAD_FRAGMENT = /* glsl */ `
#include <common>
uniform float uHalf;
varying vec3 vHull;
varying float vCut;
varying float vAge;

float cell(vec3 p) {
  return fract(sin(dot(floor(p), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
}
float grain(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(cell(i), cell(i + vec3(1, 0, 0)), f.x), mix(cell(i + vec3(0, 1, 0)), cell(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(cell(i + vec3(0, 0, 1)), cell(i + vec3(1, 0, 1)), f.x), mix(cell(i + vec3(0, 1, 1)), cell(i + vec3(1, 1, 1)), f.x), f.y),
    f.z
  );
}
vec3 glowing(float t) {
  return vec3(pow(t, 1.3) * 1.4, pow(t, 1.75) * 0.64, pow(t, 3.2) * 0.52) * 3.0;
}
`;

// Tears the edges, and later the hull itself, by leaving parts out.
const TEAR_FRAGMENT = /* glsl */ `
#include <clipping_planes_fragment>
float wCoarse = grain(vHull * 11.0 / uHalf);
float wFine = grain(vHull * 37.0 / uHalf);
float wNoise = wCoarse * 0.7 + wFine * 0.3;
float wDeep = vCut / uHalf; // how far from the nearest cut
float wEdge = wDeep - wNoise * 0.08;
// The pieces crumble from the cuts inwards.
float wLeft = grain(vHull * 6.0 / uHalf) * 0.6 + wNoise * 0.4 + 0.9 * min(wDeep, 0.6) - 1.5 * smoothstep(0.3, 1.0, vAge) + 0.04;
if (wEdge < 0.0 || wLeft < 0.0) discard;
`;

const SOOT_FRAGMENT = /* glsl */ `
#include <color_fragment>
float wBurnt = smoothstep(0.0, 0.3, vAge * 1.2 - wDeep * 0.35 + (0.5 - wCoarse) * 0.25);
diffuseColor.rgb *= mix(1.0, 0.24, wBurnt) * (1.0 - 0.75 * smoothstep(0.45, 0.95, vAge));
if (!gl_FrontFacing) diffuseColor.rgb *= 0.25;
`;

const HEAT_FRAGMENT = /* glsl */ `
#include <emissivemap_fragment>
// Torn metal glows along the cut and cools towards it.
float wHeat = exp(-wEdge * mix(14.0, 46.0, smoothstep(0.0, 0.3, vAge))) * (0.65 + 0.5 * wFine);
// A few cracks further in.
wHeat = max(wHeat, smoothstep(0.7, 0.86, wFine * 0.5 + wCoarse * 0.5) * exp(-wEdge * 5.0) * 0.7);
// Seen through the cuts, the inside is lit by the fire.
if (!gl_FrontFacing) wHeat = max(wHeat, 0.25 + 0.75 * exp(-wEdge * 4.0));
float wCool = exp(-vAge * 2.3);
// A faint rim where it crumbles.
float wRim = (1.0 - smoothstep(0.0, 0.05, wLeft)) * step(0.3, vAge) * 0.24 * (1.0 - vAge);
totalEmissiveRadiance += glowing(clamp(max(wHeat * wCool, wRim), 0.0, 1.0));
`;

type Uniforms = {
  readonly uTime: { value: number };
  readonly uCenters: { value: Vector3[] };
  readonly uHalf: { value: number };
};

function wreckMaterial(source: MeshStandardMaterial, uniforms: Uniforms): MeshStandardMaterial {
  const material = source.clone();
  material.side = DoubleSide;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', HEAD_VERTEX)
      .replace('#include <beginnormal_vertex>', TURN_VERTEX)
      .replace('#include <begin_vertex>', MOVE_VERTEX);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', HEAD_FRAGMENT)
      .replace('#include <clipping_planes_fragment>', TEAR_FRAGMENT)
      .replace('#include <color_fragment>', SOOT_FRAGMENT)
      .replace('#include <emissivemap_fragment>', HEAT_FRAGMENT);
  };
  material.customProgramCacheKey = () => 'battle-wreck';
  return material;
}

/** The solid part of a ship. Windows and engines go dark with it. */
function hullOf(ship: Group): Mesh | null {
  let hull: Mesh | null = null;
  ship.traverse((o) => {
    const mesh = o as Mesh;
    if (hull === null && mesh.isMesh && mesh.material instanceof MeshStandardMaterial) hull = mesh;
  });
  return hull;
}

type Variant = {
  readonly mesh: InstancedMesh;
  readonly loss: InstancedBufferAttribute;
  readonly flight: InstancedBufferAttribute;
  readonly uniforms: Uniforms;
  readonly shape: HullShape;
  wrecks: Wreck[];
  changed: boolean;
};

export function createWreckRenderer(): WreckRenderer {
  const root = new Group();
  root.name = 'BattleWrecks';
  const variants = new Map<string, Variant | null>();
  // Losses since the last frame. Their graphics are made in `update`.
  let waiting: Wreck[] = [];

  function variantFor(shipClass: ShipClassId, side: string): Variant | null {
    const key = `${shipClass}:${side}`;
    const known = variants.get(key);
    if (known !== undefined) return known;
    const hull = hullOf(loadShipSync(`ship:${key}`));
    if (hull === null) {
      variants.set(key, null);
      return null;
    }
    const { geometry, centers, halfLength, widthAt } = splitHull(hull.geometry, shipClass);
    const loss = new InstancedBufferAttribute(new Float32Array(MAX_WRECKS * 4), 4);
    const flight = new InstancedBufferAttribute(new Float32Array(MAX_WRECKS * 4), 4);
    loss.setUsage(DynamicDrawUsage);
    flight.setUsage(DynamicDrawUsage);
    geometry.setAttribute('aLoss', loss);
    geometry.setAttribute('aFlight', flight);
    const uniforms: Uniforms = {
      uTime: { value: 0 },
      uCenters: {
        value: Array.from({ length: MAX_PIECES }, (_, i) => centers[i] ?? new Vector3()),
      },
      uHalf: { value: halfLength },
    };
    const material = wreckMaterial(hull.material as MeshStandardMaterial, uniforms);
    const mesh = new InstancedMesh(geometry, material, MAX_WRECKS);
    mesh.name = `Wreck:${key}`;
    mesh.frustumCulled = false;
    // Stays in the scene while empty, so its shader is ready before the first loss.
    mesh.count = 0;
    root.add(mesh);
    const shape = { halfLength: halfLength * SHIP_RENDER_SCALE, widthAt };
    const variant: Variant = { mesh, loss, flight, uniforms, shape, wrecks: [], changed: false };
    variants.set(key, variant);
    return variant;
  }

  return {
    root,
    add(wreck) {
      waiting.push(wreck);
      // A battle nobody looks at must not collect them forever.
      if (waiting.length > 128) waiting = waiting.slice(-64);
    },
    prepare(shipClass, side) {
      if (variants.has(`${shipClass}:${side}`)) return false;
      variantFor(shipClass, side);
      return true;
    },
    shape: (shipClass, side) => variantFor(shipClass, side)?.shape ?? NO_HULL,
    update(time) {
      for (const wreck of waiting) {
        if (time >= wreck.born + wreck.style.life) continue;
        const variant = variantFor(wreck.shipClass, wreck.side);
        if (variant === null) continue;
        variant.wrecks.push(wreck);
        if (variant.wrecks.length > MAX_WRECKS) variant.wrecks.shift();
        variant.changed = true;
      }
      waiting = [];
      for (const variant of variants.values()) {
        if (variant === null || variant.wrecks.length === 0) continue;
        const left = variant.wrecks.filter((w) => time < w.born + w.style.life);
        if (left.length !== variant.wrecks.length) {
          variant.wrecks = left;
          variant.changed = true;
        }
        variant.uniforms.uTime.value = time;
        if (!variant.changed) continue;
        variant.changed = false;
        left.forEach((w, i) => {
          variant.mesh.setMatrixAt(i, w.matrix);
          variant.loss.setXYZW(i, w.born, w.style.life, w.style.spread, w.style.spin);
          variant.flight.setXYZW(i, w.velocity.x, w.velocity.y, w.velocity.z, w.seed);
        });
        variant.mesh.count = left.length;
        variant.mesh.instanceMatrix.needsUpdate = true;
        variant.loss.needsUpdate = true;
        variant.flight.needsUpdate = true;
      }
    },
    dispose() {
      for (const variant of variants.values()) {
        if (variant === null) continue;
        variant.mesh.removeFromParent();
        variant.mesh.dispose();
        variant.mesh.geometry.dispose();
        (variant.mesh.material as MeshStandardMaterial).dispose();
      }
      variants.clear();
      waiting = [];
      root.removeFromParent();
    },
  };
}

const UP = new Vector3(0, 1, 0);

/** Place, direction and size of a ship, as the ship renderer draws it. */
export function shipMatrix(
  position: { x: number; y: number; z: number },
  heading: { x: number; y: number; z: number },
): Matrix4 {
  const back = new Vector3(-heading.x, -heading.y, -heading.z);
  if (back.lengthSq() === 0) back.set(0, 0, 1);
  const turn = new Quaternion().setFromRotationMatrix(
    new Matrix4().lookAt(back, new Vector3(), UP),
  );
  return new Matrix4().compose(
    new Vector3(position.x, position.y, position.z),
    turn,
    new Vector3().setScalar(SHIP_RENDER_SCALE),
  );
}
