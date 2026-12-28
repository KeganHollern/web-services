// Flashes, glowing fragments and clouds: one pool, one draw call.
//
// A particle is written once, when it is born, and never touched again. The
// shader works out where it is and how it looks from the time alone. That keeps
// the cost of a big fight off the processor, and makes pausing and fast forward
// work by themselves. When the pool is full, the oldest particle goes.

import {
  Color,
  CustomBlending,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  RedFormat,
  RepeatWrapping,
  ShaderMaterial,
} from 'three';
import { createStreakGeometry, updatePixelSize } from '@assets/procedural/glowStreak';
import { scatter } from './hash';

export const MAX_PARTICLES = 2048;

const KIND = { flash: 0, cloud: 1, spark: 2 } as const;
export type ParticleKind = keyof typeof KIND;

export type Particle = {
  readonly kind: ParticleKind;
  /** Place, and movement per tick. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  /** In ticks. `born` may lie ahead, for things that happen a moment later. */
  readonly born: number;
  readonly life: number;
  /** Radius at birth and at the end. For a spark: thickness and length. */
  readonly from: number;
  readonly to: number;
  /** Light of the side it comes from, as a screen color. */
  readonly tint: Color;
  /** 0 to 1: how strong it is. */
  readonly strength: number;
};

export type ParticlePool = {
  readonly root: Group;
  add(p: Particle): void;
  /** Draws the pool as it is at `time`. */
  update(time: number): void;
  dispose(): void;
};

const NOISE_SIZE = 128;

/** Soft, seamless noise. The clouds are cut out of it. */
function createNoise(): DataTexture {
  const data = new Uint8Array(NOISE_SIZE * NOISE_SIZE);
  const sum = new Float32Array(data.length);
  const next = scatter(11);
  for (let cells = 4, weight = 0.5; cells <= 64; cells *= 2, weight *= 0.52) {
    const grid = Float32Array.from({ length: cells * cells }, next);
    for (let y = 0; y < NOISE_SIZE; y++) {
      const gy = (y / NOISE_SIZE) * cells;
      const y0 = Math.floor(gy);
      const fy = (gy - y0) * (gy - y0) * (3 - 2 * (gy - y0));
      const row0 = y0 * cells;
      const row1 = ((y0 + 1) % cells) * cells;
      for (let x = 0; x < NOISE_SIZE; x++) {
        const gx = (x / NOISE_SIZE) * cells;
        const x0 = Math.floor(gx);
        const fx = (gx - x0) * (gx - x0) * (3 - 2 * (gx - x0));
        const x1 = (x0 + 1) % cells;
        const top = grid[row0 + x0]! * (1 - fx) + grid[row0 + x1]! * fx;
        const low = grid[row1 + x0]! * (1 - fx) + grid[row1 + x1]! * fx;
        const i = y * NOISE_SIZE + x;
        sum[i] = sum[i]! + weight * (top * (1 - fy) + low * fy);
      }
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const v of sum) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  for (let i = 0; i < data.length; i++) data[i] = Math.round((255 * (sum[i]! - min)) / (max - min));
  const texture = new DataTexture(data, NOISE_SIZE, NOISE_SIZE, RedFormat);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

const VERTEX = /* glsl */ `
uniform float uTime;
uniform float uPixel;
attribute vec4 aPlace; // x, y, z, born
attribute vec4 aDrift; // per tick x, y, z, life
attribute vec4 aShape; // from, to, kind, seed
attribute vec4 aTint;  // color, strength
varying vec2 vUv;
varying float vAge;
varying vec3 vTint;
varying float vStrength;
varying float vKind;
varying float vSeed;

void main() {
  float ticks = uTime - aPlace.w;
  float age = ticks / aDrift.w;
  vAge = age;
  vTint = aTint.rgb;
  vStrength = aTint.a;
  vKind = aShape.z;
  vSeed = aShape.w;
  vUv = vec2(position.x, position.z * 2.0 - 1.0);
  if (age < 0.0 || age >= 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  if (vKind > 1.5) {
    // Spark: a short line along its path.
    vec4 head = modelViewMatrix * vec4(aPlace.xyz + aDrift.xyz * ticks, 1.0);
    vec3 way = mat3(modelViewMatrix) * normalize(aDrift.xyz + vec3(1e-5));
    float len = aShape.y * (1.0 - 0.5 * age);
    float wide = max(aShape.x * (1.0 - 0.4 * age), 0.9 * uPixel * -head.z) * 2.5;
    vec3 across = normalize(cross(way, normalize(-head.xyz)));
    vec3 p = head.xyz - way * (len + wide) * position.z + way * wide + across * position.x * wide;
    gl_Position = projectionMatrix * vec4(p, 1.0);
    return;
  }
  // Flash and cloud: a square towards the camera, turned by its seed. The gas
  // slows down as it spreads.
  float run = vKind > 0.5 ? (1.0 - exp(-2.2 * age)) / 2.2 * aDrift.w : ticks;
  float grow = vKind > 0.5 ? 1.0 - pow(1.0 - age, 2.5) : sqrt(age);
  float size = mix(aShape.x, aShape.y, grow);
  vec4 center = modelViewMatrix * vec4(aPlace.xyz + aDrift.xyz * run, 1.0);
  float turn = vSeed * 6.2832 + (vSeed - 0.5) * age * 0.8 * step(0.5, vKind);
  vec2 at = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * vUv * size;
  // Towards the camera, so the hull it sits on doesn't cut it off.
  vec3 nearer = normalize(-center.xyz) * min(size, 14.0);
  gl_Position = projectionMatrix * vec4(center.xyz + nearer + vec3(at, 0.0), 1.0);
}
`;

const FRAGMENT = /* glsl */ `
uniform sampler2D uNoise;
varying vec2 vUv;
varying float vAge;
varying vec3 vTint;
varying float vStrength;
varying float vKind;
varying float vSeed;

// Color of hot metal and gas while it cools: white, yellow, orange, dull red-brown.
vec3 heat(float t) {
  return vec3(min(1.0, t * 1.7), min(1.0, pow(t, 1.8) * 1.05), min(1.0, pow(t, 3.6) * 0.95));
}

void main() {
  float r = length(vUv);
  vec3 color;
  float a;
  if (vKind > 1.5) {
    float tail = vUv.y * 0.5 + 0.5;
    float line = exp(-vUv.x * vUv.x * 4.0) * (1.0 - smoothstep(0.4, 1.0, abs(vUv.y)));
    float t = 1.0 - vAge * vAge;
    color = mix(heat(0.3 + 0.7 * t * (1.0 - 0.4 * tail)), vTint, 0.4 * (1.0 - vAge) * (1.0 - vAge));
    a = min(1.0, line * 1.5) * (1.0 - 0.6 * tail) * smoothstep(0.0, 0.5, 1.0 - vAge);
  } else if (vKind > 0.5) {
    if (r > 1.0) discard;
    // Two layers of noise that slide over each other. The gas thins out into
    // shreds as the threshold rises.
    vec2 q = vUv * 0.16 + vSeed * vec2(7.3, 3.1);
    float n = texture2D(uNoise, q + vAge * 0.03).r * 0.62
            + texture2D(uNoise, q * 2.7 - vAge * 0.05).r * 0.38;
    float body = 1.0 - r * r;
    float cut = mix(0.3, 0.62, vAge);
    float thick = smoothstep(cut, cut + 0.42, n * (0.3 + 0.95 * body)) * smoothstep(0.0, 0.4, body);
    // It starts as glowing gas and ends as dust in the light of the sun.
    float hot = exp(-vAge * 5.0) * (0.35 + 0.95 * n);
    vec3 dust = vec3(0.30, 0.285, 0.28) * (0.35 + 0.95 * n);
    vec3 fire = mix(heat(clamp(hot, 0.0, 1.0)), vTint * 1.1, 0.3);
    color = mix(dust, fire, clamp(hot * 1.5, 0.0, 1.0));
    float veil = mix(0.34, 0.75, clamp(hot * 1.4, 0.0, 1.0));
    a = thick * veil * (1.0 - smoothstep(0.45, 1.0, vAge)) * smoothstep(0.0, 0.03, vAge);
  } else {
    if (r > 1.0) discard;
    // Not a perfect disc: the light leaves through torn openings.
    float angle = atan(vUv.y, vUv.x);
    float ray = texture2D(uNoise, vec2(angle * 0.3183, vSeed * 5.0)).r;
    float d = r * mix(1.35, 0.8, ray);
    float fade = (1.0 - vAge) * (1.0 - vAge);
    float hot = exp(-d * d * 26.0 / max(fade, 0.05));
    float halo = exp(-d * d * 7.0) * 0.75 + exp(-d * 5.0) * 0.35;
    color = mix(vTint, vec3(1.0, 0.985, 0.95), clamp(hot * 1.2, 0.0, 1.0));
    a = clamp(hot + halo * fade, 0.0, 1.0) * (1.0 - smoothstep(0.65, 1.0, r)) * min(1.0, fade * 2.5);
  }
  a *= vStrength;
  if (a < 0.004) discard;
  gl_FragColor = vec4(min(color, vec3(1.0)) * a, a);
}
`;

const STRIDE = 16;

export function createParticlePool(max = MAX_PARTICLES): ParticlePool {
  const root = new Group();
  root.name = 'BattleParticles';
  const values = new Float32Array(max * STRIDE);
  const buffer = new InstancedInterleavedBuffer(values, STRIDE, 1);
  buffer.setUsage(DynamicDrawUsage);

  // Made at the first update, so a battle nobody looks at costs no graphics memory.
  let mesh: Mesh<InstancedBufferGeometry, ShaderMaterial> | null = null;
  let next = 0;
  let used = 0;
  let count = 0;
  let lastEnd = -Infinity;
  // Slots written since the last frame.
  let written = 0;

  function createMesh(): Mesh<InstancedBufferGeometry, ShaderMaterial> {
    const quad = createStreakGeometry();
    const geometry = new InstancedBufferGeometry();
    geometry.setAttribute('position', quad.getAttribute('position'));
    geometry.setIndex(quad.getIndex());
    geometry.setAttribute('aPlace', new InterleavedBufferAttribute(buffer, 4, 0));
    geometry.setAttribute('aDrift', new InterleavedBufferAttribute(buffer, 4, 4));
    geometry.setAttribute('aShape', new InterleavedBufferAttribute(buffer, 4, 8));
    geometry.setAttribute('aTint', new InterleavedBufferAttribute(buffer, 4, 12));
    const material = new ShaderMaterial({
      name: 'BattleParticles',
      uniforms: {
        uTime: { value: 0 },
        uPixel: { value: 0.001 },
        uNoise: { value: createNoise() },
      },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      side: DoubleSide,
      transparent: true,
      depthWrite: false,
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
    });
    const m = new Mesh(geometry, material);
    m.name = 'BattleParticles';
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.onBeforeRender = updatePixelSize;
    root.add(m);
    return m;
  }

  return {
    root,
    add(p) {
      const seed = scatter(count++)();
      values.set(
        [
          p.x,
          p.y,
          p.z,
          p.born,
          p.vx,
          p.vy,
          p.vz,
          p.life,
          p.from,
          p.to,
          KIND[p.kind],
          seed,
          p.tint.r,
          p.tint.g,
          p.tint.b,
          p.strength,
        ],
        next * STRIDE,
      );
      next = (next + 1) % max;
      used = Math.min(max, used + 1);
      written = Math.min(max, written + 1);
      lastEnd = Math.max(lastEnd, p.born + p.life);
    },
    update(time) {
      mesh ??= createMesh();
      if (written > 0) {
        buffer.clearUpdateRanges();
        const from = next - written;
        if (from >= 0) buffer.addUpdateRange(from * STRIDE, written * STRIDE);
        else {
          buffer.addUpdateRange(0, next * STRIDE);
          buffer.addUpdateRange((max + from) * STRIDE, -from * STRIDE);
        }
        buffer.needsUpdate = true;
        written = 0;
      }
      // Stays in the scene while empty, so its shader is ready before the first shot lands.
      mesh.geometry.instanceCount = time < lastEnd ? used : 0;
      mesh.material.uniforms.uTime!.value = time;
    },
    dispose() {
      if (mesh !== null) {
        mesh.removeFromParent();
        mesh.geometry.dispose();
        (mesh.material.uniforms.uNoise!.value as DataTexture).dispose();
        mesh.material.dispose();
        mesh = null;
      }
      root.removeFromParent();
    },
  };
}
