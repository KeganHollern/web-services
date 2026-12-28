// The ships, with the skin they need up close. The models are made to be seen
// from far away: their large plates are plain. Here every hull gets smaller
// plates, seams, wear and more lit windows, all from the place on the hull, so
// the model itself stays as it is in the game.

import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { mergeVertices, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import * as THREE from 'three';

import { flattenModel } from '@assets/models/normalize';
import { EXHAUSTS } from '@content/exhausts';
import { SHIPS } from '@content/ships';
import { ENGINE_LIGHT } from '@content/sideColors';
import { splitHull } from '@render/battleEffects/splitHull';

import { NOISE } from './noise.mjs';

export const MAX_WOUNDS = 6;

const loader = new GLTFLoader();
loader.setDRACOLoader(new DRACOLoader().setDecoderPath('/draco/'));
const loaded = new Map();

/** The model of a ship: its hull and its lights, as in the game. */
function model(side, shipClass) {
  const key = `${side}-${shipClass}`;
  if (!loaded.has(key)) loaded.set(key, load(side, shipClass));
  return loaded.get(key);
}

async function load(side, shipClass) {
  const { scene } = await loader.loadAsync(SHIPS[side][shipClass].model);
  const parts = flattenModel(scene).children;
  const hull = parts.find((m) => !m.material.transparent).geometry;
  const lights = parts.find((m) => m.material.transparent).geometry;
  // The files keep few steps for the direction of a surface. From close by they
  // show as stripes on curved hulls, so it is worked out again from the shape.
  const plain = hull.clone();
  plain.deleteAttribute('normal');
  const smooth = mergeVertices(toCreasedNormals(plain, THREE.MathUtils.degToRad(32)), 1e-3);
  return { hull: smooth, lights: brightLights(lights, side, shipClass) };
}

/** Windows and engine fires. The see-through exhaust of the model goes: pictures draw their own. */
function brightLights(source, side, shipClass) {
  const g = source.index ? source.toNonIndexed() : source.clone();
  const p = g.getAttribute('position');
  const c = g.getAttribute('color');
  const position = [];
  const color = [];
  for (let i = 0; i < p.count; i += 3) {
    let alpha = 1;
    for (let k = 0; k < 3; k++) alpha = Math.min(alpha, c.itemSize === 4 ? c.getW(i + k) : 1);
    if (alpha < 0.97) continue;
    for (let k = i; k < i + 3; k++) {
      const engine = EXHAUSTS[side][shipClass].some(
        ({ at, radius }) =>
          Math.hypot(p.getX(k) - at[0], p.getY(k) - at[1]) < radius * 2.2 &&
          Math.abs(p.getZ(k) - at[2]) < radius * 3,
      );
      // The big gun between the prongs glows all the way down its barrel.
      const gun = side === 'marshalate' && Math.abs(p.getX(k)) < 4.2 && p.getZ(k) < -6;
      position.push(p.getX(k), p.getY(k), p.getZ(k));
      color.push(c.getX(k), c.getY(k), c.getZ(k), engine ? 1 : gun ? 0.5 : 0);
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(color, 4));
  return out;
}

const SKIN = /* glsl */ `
varying vec3 vHullP;
varying vec3 vHullN;
#ifdef CUT
varying float vCut;
uniform float uTear;
#endif
uniform float uWear;
uniform float uWindows;
uniform vec3 uWindowLight;
uniform float uSkinSeed;
uniform float uGrime;
uniform vec4 uWounds[${MAX_WOUNDS}];
uniform float uHeat[${MAX_WOUNDS}];
uniform float uGloss;
uniform vec3 uHazeColor;
uniform float uHazeDepth;
uniform float uHazeFrom;
uniform float uHazeSky;
uniform float uHazeMost;
uniform sampler2D uBack;
uniform vec2 uSize;
vec2 gTilt;
vec3 gT, gB;
float gRough, gMetal, gSoot;
vec3 gGlow;

struct Plate { float id, edge; vec2 out_; };
// Rows of plates of uneven length, like a real skin.
// With aligned, three strips at a time share their joints: hatches and lockers
// in a field, where shifted rows would look like a brick wall.
Plate plates(vec2 uv, vec2 size, float seed, bool aligned) {
  // Two rows share a strip and split it unevenly.
  float strip = floor(uv.y / (size.y * 2.0));
  float in_ = uv.y - strip * size.y * 2.0;
  float cut = size.y * (0.5 + rand3(ivec3(int(strip), int(seed), 3)).x);
  bool upper = in_ > cut;
  float row = strip * 2.0 + (upper ? 1.0 : 0.0);
  float tall = upper ? size.y * 2.0 - cut : cut;
  float low = upper ? in_ - cut : in_;
  vec3 r = rand3(ivec3(int(aligned ? floor(strip / 3.0) : row), int(seed), 11));
  float w = size.x * (0.7 + 0.7 * r.x);
  float x = uv.x + r.y * w;
  float col = floor(x / w);
  vec2 f = vec2(x - col * w, low);
  vec2 far = vec2(w, tall) - f;
  vec2 d = min(f, far);
  Plate p;
  p.id = rand3(ivec3(int(row), int(col), int(seed) + 5)).x;
  p.edge = min(d.x, d.y);
  p.out_ = d.x < d.y ? vec2(f.x < far.x ? -1.0 : 1.0, 0.0) : vec2(0.0, f.y < far.y ? -1.0 : 1.0);
  return p;
}

vec3 fireColor(float t) {
  t = clamp(t, 0.0, 1.0);
  return vec3(pow(t, 1.1) * 1.5, pow(t, 2.0) * 0.62, pow(t, 3.6) * 0.3);
}

void skin(inout vec3 paint) {
  vec3 n = normalize(vHullN), a = abs(n);
  // Both halves of a ship are built alike.
  vec3 p = vec3(abs(vHullP.x), vHullP.yz);
  float flip = vHullP.x < 0.0 ? -1.0 : 1.0;
  vec2 uv;
  float face;
  if (a.y > a.x * 0.85 && a.y > a.z * 0.6) { uv = p.zx; gT = vec3(0, 0, 1); gB = vec3(flip, 0, 0); face = n.y > 0.0 ? 1.0 : 2.0; }
  else if (a.x > a.z * 0.6) { uv = p.zy; gT = vec3(0, 0, 1); gB = vec3(0, 1, 0); face = 3.0; }
  else { uv = p.xy; gT = vec3(flip, 0, 0); gB = vec3(0, 1, 0); face = 4.0; }
  gTilt = vec2(0.0);
  gGlow = vec3(0.0);
  gSoot = 0.0;
  float lum = dot(paint, vec3(0.3, 0.6, 0.1));
  float sat = (max(paint.r, max(paint.g, paint.b)) - min(paint.r, min(paint.g, paint.b))) / (lum + 0.02);
  float accent = smoothstep(0.9, 1.6, sat);
  float dark = 1.0 - smoothstep(0.012, 0.045, lum);
  float seed = uSkinSeed + face * 13.0;

  Plate big = plates(uv, vec2(9.0, 4.2), seed, false);
  Plate mid = plates(uv + 3.1, vec2(3.4, 1.4), seed + 31.0, false);
  Plate small = plates(uv + 1.7, vec2(1.15, 0.5), seed + 67.0, true);
  Plate tiny = plates(uv + 0.7, vec2(0.42, 0.21), seed + 91.0, true);
  // Only some of the big plates are divided further, so calm and busy areas alternate.
  float busy = smoothstep(0.45, 0.6, rand1(vec2(big.id * 977.0, 3.0)));
  float fine = busy * step(0.52, mid.id);
  float machine = max(dark, 0.0);
  fine = max(fine, machine);

  float tone = 1.0;
  tone *= 1.0 + 0.24 * (big.id - 0.5) - 0.2 * step(0.88, big.id);
  tone *= 1.0 + busy * 0.22 * (mid.id - 0.5) - busy * 0.16 * step(0.9, mid.id);
  // Repainted at different times: some plates are a little warmer, some cooler.
  paint *= mix(vec3(1.05, 1.0, 0.94), vec3(0.95, 1.0, 1.06), fract(big.id * 7.0));
  tone *= 1.0 + fine * 0.3 * (small.id - 0.5);
  tone *= 1.0 + machine * 0.5 * (tiny.id - 0.5);

  #define SEAM(q, w) (1.0 - smoothstep(w * 0.6, w, q.edge))
  float s1 = SEAM(big, 0.085), s2 = SEAM(mid, 0.05) * busy, s3 = SEAM(small, 0.04) * fine;
  tone *= (1.0 - 0.42 * s1) * (1.0 - 0.3 * s2) * (1.0 - 0.26 * s3);
  // Plates stand a hand's breadth apart in height, which catches a low sun.
  float lip = 0.14;
  gTilt += big.out_ * (1.0 - smoothstep(0.0, lip * 1.6, big.edge)) * 0.5;
  gTilt += mid.out_ * (1.0 - smoothstep(0.0, lip, mid.edge)) * 0.32 * busy;
  gTilt += small.out_ * (1.0 - smoothstep(0.0, lip * 0.8, small.edge)) * 0.3 * fine;
  gTilt += tiny.out_ * (1.0 - smoothstep(0.0, 0.05, tiny.edge)) * 0.4 * machine;
  // No plate lies perfectly flat.
  vec2 lean = vec2(rand1(vec2(big.id * 811.0, 1.0)), rand1(vec2(big.id * 811.0, 2.0))) - 0.5;
  gTilt += lean * 0.022;
  gTilt += busy * (vec2(rand1(vec2(mid.id * 811.0, 1.0)), rand1(vec2(mid.id * 811.0, 2.0))) - 0.5) * 0.03;

  // Wear: long streaks towards the stern, and patches.
  vec3 q = p + uSkinSeed;
  float streak = fbm(vec3(q.x * 1.3, q.y * 1.3, q.z * 0.07), 5, 0.6);
  float patches = fbm(q * 0.16, 6, 0.62);
  float grain = fbm(q * 3.1, 4, 0.65);
  float worn = clamp(0.5 + 0.9 * streak + 0.7 * patches, 0.0, 1.0);
  tone *= mix(1.0, 0.62 + 0.55 * worn, uWear);
  tone *= 1.0 + 0.1 * grain * uWear;
  // Dirt sits along the seams.
  tone *= 1.0 - uWear * 0.22 * exp(-big.edge * 3.5) * smoothstep(0.35, 0.8, worn);
  vec3 dirt = mix(vec3(1.0), vec3(1.05, 0.98, 0.9), uGrime * (1.0 - worn));
  paint *= tone * dirt;
  gRough = 0.16 * (big.id - 0.5) + busy * 0.2 * (mid.id - 0.5) + 0.14 * grain + 0.18 * (0.5 - worn);
  gMetal = 0.0;

  // Rows of small windows, a deck apart, in some stretches of the sides.
  if (uWindows > 0.0 && a.y < 0.8 && face > 2.5 && dark < 0.6 && accent < 0.5) {
    float deck = floor(uv.y / 0.62);
    float part = floor(uv.x / 9.0 + 0.37 * deck);
    // People live in a few quarters of the ship; the rest is armor and machines.
    float quarter = step(0.62, rand3(ivec3(int(floor(uv.x / 24.0)), int(floor(deck / 6.0)), int(seed) + 41)).x);
    float lived = quarter * step(0.45, rand3(ivec3(int(deck), int(part), int(seed) + 17)).x);
    vec2 f = vec2(fract(uv.x / 0.31), fract(uv.y / 0.62));
    float own = rand3(ivec3(int(deck), int(floor(uv.x / 0.31)), int(seed) + 23)).x;
    float pane = step(abs(f.x - 0.5), 0.26) * step(abs(f.y - 0.5), 0.1);
    float on = step(0.38, own) * (0.35 + 0.9 * fract(own * 57.0));
    paint = mix(paint, vec3(0.02), pane * lived * 0.85);
    gGlow += uWindowLight * pane * lived * on * uWindows;
  }

  // Damage: a hole with glowing edges, burnt paint around it.
  for (int i = 0; i < ${MAX_WOUNDS}; i++) {
    if (uWounds[i].w <= 0.0) continue;
    vec3 d = vHullP - uWounds[i].xyz;
    float r = length(d) / uWounds[i].w;
    if (r > 4.5) continue;
    float jag = 0.42 * fbm(vHullP * 0.55 / sqrt(uWounds[i].w * 0.2) + float(i) * 9.0, 5, 0.6) + 0.2 * fbm(vHullP * 2.1, 3, 0.6);
    float e = r + jag;
    if (e < 0.72) discard;
    float burnt = 1.0 - smoothstep(0.8, 2.6, r + jag * 1.6 + 0.35 * streak);
    // The burn trails off towards the stern.
    burnt = max(burnt, (1.0 - smoothstep(0.4, 1.5, length(d.xy) / uWounds[i].w + jag)) * smoothstep(0.0, 0.5, d.z / uWounds[i].w) * (1.0 - smoothstep(1.0, 4.4, d.z / uWounds[i].w)) * 0.8);
    gSoot = max(gSoot, burnt);
    float rim = (1.0 - smoothstep(0.72, 0.8, e)) * smoothstep(-0.1, 0.25, fbm(vHullP * 0.4 + 11.0, 3, 0.6));
    gGlow += fireColor(rim * (0.55 + 0.6 * grain + 0.25 * small.id)) * uHeat[i] * 2.4;
    gGlow += fireColor(0.5 * (1.0 - smoothstep(0.75, 1.15, e)) * step(0.8, small.id)) * uHeat[i];
  }
  #ifdef CUT
    float tear = uTear * (0.5 + 0.9 * fbm(vHullP * 0.33, 5, 0.62) + 0.5 * (small.id - 0.5) + 0.5 * (mid.id - 0.5));
    if (vCut < tear) discard;
    float near = (vCut - tear) / uTear;
    gSoot = max(gSoot, 0.95 * (1.0 - smoothstep(0.2, 3.2, near + 0.8 * patches)));
    // Most of the torn edge has gone cold; some of it still glows.
    float ember = smoothstep(0.0, 0.35, fbm(vHullP * 0.09 + 7.0, 4, 0.6) + 0.02);
    gGlow += fireColor((1.0 - smoothstep(0.0, 0.3, near)) * (0.6 + 0.5 * grain) * ember) * uHeat[0] * 2.0;
  #endif
  paint = mix(paint, vec3(0.012, 0.011, 0.011) * (1.0 + small.id), gSoot * 0.93);
  gRough = mix(gRough, 0.35, gSoot);

  if (!gl_FrontFacing) {
    // The inside, seen through a hole: decks and frames.
    float decks = smoothstep(0.12, 0.05, abs(fract(vHullP.y / 1.5) - 0.5)) + smoothstep(0.1, 0.04, abs(fract(vHullP.z / 3.4) - 0.5));
    paint = (vec3(0.07) + 0.07 * clamp(decks, 0.0, 1.0)) * (0.55 + 0.9 * small.id);
    gTilt = vec2(0.0);
    gGlow *= 0.6;
    float hot = 0.0;
    for (int i = 0; i < ${MAX_WOUNDS}; i++) {
      if (uWounds[i].w <= 0.0) continue;
      hot = max(hot, uHeat[i] * exp(-pow(length(vHullP - uWounds[i].xyz) / (uWounds[i].w * 1.5), 2.0)));
    }
    #ifdef CUT
      hot = max(hot, 0.75 * uHeat[0] * exp(-vCut / (uTear * 2.0)) * smoothstep(-0.05, 0.3, fbm(vHullP * 0.09 + 7.0, 4, 0.6)));
    #endif
    float flicker = clamp(0.35 + 0.9 * fbm(vHullP * 0.5 + 3.0, 5, 0.65), 0.0, 1.0);
    gGlow += fireColor(min(hot, 1.0) * flicker) * hot * 2.2 * (0.35 + 0.65 * decks);
  }
}
`;

function skinMaterial(options, shared, cut) {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    metalness: options.metal,
    roughness: options.rough,
    side: THREE.DoubleSide,
    shadowSide: THREE.DoubleSide,
  });
  material.color.set(options.tint);
  if (cut) material.defines.CUT = '';
  const wounds = Array.from({ length: MAX_WOUNDS }, (_, i) =>
    options.wounds[i]
      ? new THREE.Vector4(...options.wounds[i].at, options.wounds[i].size)
      : new THREE.Vector4(0, 0, 0, 0),
  );
  const heat = Array.from({ length: MAX_WOUNDS }, (_, i) => options.wounds[i]?.heat ?? 0);
  if (cut) heat[0] = options.heat ?? 1;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared, {
      uWear: { value: options.wear },
      uWindows: { value: options.windows },
      uWindowLight: { value: new THREE.Color(options.windowLight) },
      uSkinSeed: { value: options.seed },
      uGrime: { value: options.grime },
      uWounds: { value: wounds },
      uHeat: { value: heat },
      uTear: { value: options.tear ?? 3 },
      uGloss: { value: options.reflect },
    });
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vHullP; varying vec3 vHullN;
        #ifdef CUT
        attribute float aCut; varying float vCut;
        #endif`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vHullP = position; vHullN = normal;
        #ifdef CUT
        vCut = aCut;
        #endif`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${NOISE}\n${SKIN}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\nskin(diffuseColor.rgb);`)
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + gRough, 0.22, 0.95);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>\nmetalnessFactor *= 1.0 - 0.9 * gSoot;`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        normal = normalize(normal + (viewMatrix * vec4(uTurn * (gT * gTilt.x + gB * gTilt.y), 0.0)).xyz);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\ntotalEmissiveRadiance += gGlow;`,
      )
      .replace(
        '#include <lights_fragment_maps>',
        `#include <lights_fragment_maps>
        // The sky's light on matte paint comes from the lamps of the stage, which cast shadows.
        iblIrradiance *= 0.0;
        radiance *= uGloss;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>\ngl_FragColor.rgb = haze(gl_FragColor.rgb);`,
      )
      .replace(
        'void main() {',
        `uniform mat3 uTurn;
        vec3 haze(vec3 c) {
          float far = length(vViewPosition);
          float k = min(uHazeMost, 1.0 - exp(-max(0.0, far - uHazeFrom) / uHazeDepth));
          vec3 behind = textureLod(uBack, gl_FragCoord.xy / uSize, 6.0).rgb;
          return mix(c, uHazeColor + behind * uHazeSky, k);
        }
        void main() {`,
      );
    shader.uniforms.uTurn = material.userData.turn;
  };
  material.userData.turn = { value: new THREE.Matrix3() };
  material.customProgramCacheKey = () => `skin${cut ? '-cut' : ''}`;
  return material;
}

function lightMaterial(shared, { engine, windows, gun, gunAt }) {
  return new THREE.ShaderMaterial({
    uniforms: {
      ...shared,
      uEngine: { value: engine },
      uGun: { value: gun },
      uGunAt: { value: gunAt },
      uWindow: { value: windows },
    },
    vertexShader: /* glsl */ `
      attribute vec4 color; varying vec4 vC; varying vec3 vViewPosition, vHullP;
      void main() {
        vC = color;
        vHullP = position;
        vec4 v = modelViewMatrix * vec4(position, 1.0);
        vViewPosition = -v.xyz;
        gl_Position = projectionMatrix * v;
      }`,
    fragmentShader: /* glsl */ `
      ${NOISE}
      varying vec4 vC; varying vec3 vViewPosition, vHullP;
      uniform float uEngine, uGun, uGunAt, uWindow, uHazeDepth, uHazeFrom, uHazeMost;
      void main() {
        vec3 c = vC.rgb;
        if (vC.a > 0.75) c *= uEngine * (0.2 + 1.3 * dot(c, vec3(0.333)));
        else if (vC.a > 0.25) {
          // Rings of the barrel, hottest in the middle.
          vec2 q = vHullP.xy - vec2(0.0, uGunAt);
          float r = length(q);
          float ring = 0.45 + 0.55 * smoothstep(0.35, 0.65, abs(fract(r * 0.9) - 0.5) * 2.0);
          c *= uGun * (0.18 + 2.2 * exp(-r * r * 0.22)) * ring;
        }
        else {
          // One window of the model stands for a whole row of cabins.
          vec2 uv = vec2(vHullP.z / 0.24, vHullP.y / 0.27), f = fract(uv);
          vec3 own = rand3(ivec3(int(floor(uv.x)), int(floor(uv.y)), int(sign(vHullP.x)) + 5));
          float pane = step(abs(f.x - 0.5), 0.3) * step(abs(f.y - 0.5), 0.27);
          c *= uWindow * pane * step(0.3, own.x) * (0.25 + 1.3 * own.y * own.y) * mix(vec3(1.0), vec3(1.0, 0.82, 0.6), own.z);
        }
        float k = min(uHazeMost, 1.0 - exp(-max(0.0, length(vViewPosition) - uHazeFrom) / uHazeDepth));
        gl_FragColor = vec4(c * (1.0 - k), 1.0);
      }`,
    side: THREE.DoubleSide,
  });
}

/** How each side's hull takes light. */
const LOOK = {
  charter: {
    tint: '#b3bdcb',
    metal: 0.2,
    rough: 0.44,
    wear: 0.85,
    grime: 0.5,
    reflect: 0.8,
    windowLight: '#cfe6ff',
  },
  marshalate: {
    tint: '#b7b2ab',
    metal: 0.55,
    rough: 0.5,
    wear: 0.85,
    grime: 1,
    reflect: 1,
    windowLight: '#ffb958',
  },
};

/** Height of the barrel of the big gun. */
const GUN_HEIGHT = { destroyer: -6.2, cruiser: -1.6 };

/**
 * One ship, or what is left of it.
 *   at, yaw, pitch, roll: place, and turns in degrees. Yaw 0 points at -z, 90 at -x.
 *   thrust: 0 to 1. wounds: [{ at, size, heat }] in the ship's own units.
 *   broken: [{ move, turn }] for each piece the hull splits into; null leaves a piece out.
 */
export async function makeShip(spec, shared, index) {
  const { side, class: shipClass } = spec;
  const { hull, lights } = await model(side, shipClass);
  const group = new THREE.Group();
  group.position.set(...spec.at);
  group.rotation.set(
    ...[spec.pitch ?? 0, spec.yaw ?? 0, spec.roll ?? 0].map(THREE.MathUtils.degToRad),
    'YXZ',
  );
  const look = {
    ...LOOK[side],
    seed: (index * 37) % 101,
    windows: 1.6,
    wounds: spec.wounds ?? [],
    ...spec.look,
  };
  const engine = spec.dead ? 0 : 1.3 + 1.9 * (spec.thrust ?? 0.6);
  const add = (geometry, material, parent) => {
    const mesh = new THREE.Mesh(geometry, material);
    parent.add(mesh);
    return mesh;
  };
  if (spec.broken) {
    const split = splitHull(hull, shipClass);
    split.centers.forEach((center, piece) => {
      const place = spec.broken[piece];
      if (!place) return;
      const part = new THREE.Group();
      const c = center.clone();
      part.position.copy(c).add(new THREE.Vector3(...(place.move ?? [0, 0, 0])));
      part.rotation.set(...(place.turn ?? [0, 0, 0]).map(THREE.MathUtils.degToRad));
      const g = pieceOf(split.geometry, piece);
      const mesh = add(
        g,
        skinMaterial({ ...look, windows: 0, tear: spec.tear, heat: spec.heat }, shared, true),
        part,
      );
      mesh.position.copy(c).negate();
      mesh.castShadow = mesh.receiveShadow = true;
      group.add(part);
    });
  } else {
    const mesh = add(hull, skinMaterial(look, shared, false), group);
    mesh.castShadow = mesh.receiveShadow = true;
    if (!spec.dead)
      add(
        lights,
        lightMaterial(shared, {
          engine,
          windows: 2.2 * look.windows,
          gun: spec.gun ?? 2.5,
          gunAt: GUN_HEIGHT[shipClass] ?? 0,
        }),
        group,
      );
  }
  group.updateMatrixWorld(true);
  group.traverse((o) => {
    if (o.isMesh && o.material.userData.turn)
      o.material.userData.turn.value.setFromMatrix4(o.matrixWorld);
  });
  const plumes = spec.dead || spec.broken ? [] : EXHAUSTS[side][shipClass];
  return {
    group,
    plumes: plumes.map(({ at, radius }) => ({
      matrix: group.matrixWorld,
      at,
      radius,
      thrust: spec.thrust ?? 0.6,
      light: ENGINE_LIGHT[side],
    })),
  };
}

function pieceOf(geometry, piece) {
  const which = geometry.getAttribute('aPiece');
  const index = geometry.getIndex();
  const kept = [];
  for (let i = 0; i < index.count; i += 3)
    if (which.getX(index.getX(i)) === piece)
      kept.push(index.getX(i), index.getX(i + 1), index.getX(i + 2));
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color'])
    g.setAttribute(name, geometry.getAttribute(name));
  const cut = new Float32Array(which.count);
  for (let i = 0; i < cut.length; i++) cut[i] = which.getY(i);
  g.setAttribute('aCut', new THREE.Float32BufferAttribute(cut, 1));
  g.setIndex(kept);
  return g;
}

/** Torn pieces of real hull: small clusters of its own triangles. */
export async function makeScraps({ side, class: shipClass, count, size, seed }, shared, random) {
  const { hull } = await model(side, shipClass);
  const p = hull.getAttribute('position');
  const index = hull.getIndex();
  const out = [];
  for (let n = 0; n < count; n++) {
    const pick = index.getX(Math.floor((random() * index.count) / 3) * 3);
    const c = new THREE.Vector3().fromBufferAttribute(p, pick);
    const r = size[0] + (size[1] - size[0]) * random() ** 2;
    const kept = [];
    for (let i = 0; i < index.count; i += 3) {
      const a = index.getX(i);
      const d = Math.hypot(p.getX(a) - c.x, (p.getY(a) - c.y) * 1.4, p.getZ(a) - c.z);
      const b = index.getX(i + 1);
      const e = index.getX(i + 2);
      const long = Math.max(
        Math.hypot(p.getX(a) - p.getX(b), p.getY(a) - p.getY(b), p.getZ(a) - p.getZ(b)),
        Math.hypot(p.getX(a) - p.getX(e), p.getY(a) - p.getY(e), p.getZ(a) - p.getZ(e)),
      );
      if (d < r && long < r * 1.6) kept.push(a, b, e);
    }
    if (kept.length < 24) continue;
    // Rails, masts and flat plates would hang in space as thin lines.
    const box = new THREE.Box3();
    for (const i of kept) box.expandByPoint(new THREE.Vector3().fromBufferAttribute(p, i));
    const [thin, middle, longest] = box
      .getSize(new THREE.Vector3())
      .toArray()
      .sort((a, b) => a - b);
    if (middle < longest * 0.45 || thin < longest * 0.14) continue;
    const g = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'color'])
      g.setAttribute(name, hull.getAttribute(name));
    g.setIndex(kept);
    out.push({ geometry: g, center: c, radius: r });
  }
  const look = { ...LOOK[side], windows: 0, wounds: [], seed: seed ?? 5, wear: 1 };
  return { scraps: out, material: () => skinMaterial(look, shared, false) };
}
