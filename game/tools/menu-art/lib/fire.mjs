// Everything that shines and can be seen through: exhaust, shots, sparks and
// burning gas. Colors come from the two sides' engine light in
// src/content/sideColors.ts, like the effects of the battle. They are drawn
// after the ships and stop softly where they meet a hull.

import * as THREE from 'three';

import { ENGINE_LIGHT } from '@content/sideColors';

import { NOISE } from './noise.mjs';

const DEPTH = /* glsl */ `
uniform sampler2D uDepth;
uniform vec2 uSize;
uniform float uNear, uFar, uPass;
/** How far away the hull in this pixel is, straight ahead. */
float hullDepth() {
  float z = texture2D(uDepth, gl_FragCoord.xy / uSize).r * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
float dither() {
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uPass * 0.618034);
}
`;

const additive = {
  transparent: true,
  depthTest: false,
  depthWrite: false,
  blending: THREE.CustomBlending,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneMinusSrcAlphaFactor,
};

// A box or ball around the gas. The shader walks along each ray through it, in
// the space of the box.
const VOLUME_VERTEX = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const VOLUME = /* glsl */ `
varying vec3 vWorld;
uniform mat4 uInside;
uniform vec3 uForward;
${NOISE}
${DEPTH}
`;

const PLUME = /* glsl */ `
${VOLUME}
uniform vec3 uCore, uGlow, uEdge;
uniform float uPower, uSeed;
void main() {
  vec3 dir = normalize(vWorld - cameraPosition);
  vec3 o = (uInside * vec4(cameraPosition, 1.0)).xyz;
  vec3 d = (uInside * vec4(dir, 0.0)).xyz;
  // The box runs from -3 to 3 across and 0 to 1 along.
  vec3 lo = (vec3(-3.0, -3.0, -0.004) - o) / d, hi = (vec3(3.0, 3.0, 1.0) - o) / d;
  vec3 near = min(lo, hi), far = max(lo, hi);
  float a = max(max(near.x, near.y), max(near.z, 0.0)), b = min(min(far.x, far.y), far.z);
  b = min(b, hullDepth() / max(dot(dir, uForward), 1e-3));
  if (b <= a) discard;
  const int STEPS = 22;
  float dt = (b - a) / float(STEPS), t = a + dt * dither();
  float across = length(d.xy);
  vec3 sum = vec3(0.0);
  for (int i = 0; i < STEPS; i++, t += dt) {
    vec3 p = o + d * t;
    float r = length(p.xy), z = p.z;
    float w = 0.62 + 0.55 * sqrt(max(z, 0.0));
    float left = clamp(1.0 - z, 0.0, 1.0);
    float n = 1.0 + 0.35 * noise(vec3(p.xy * 1.1, z * 9.0 - uSeed));
    float body = exp(-r * r / (w * w) * 1.9) * pow(left, 3.4) * n;
    float hot = exp(-r * r * 3.4) * exp(-z * 6.5);
    // Rings where the stream tightens again.
    hot *= 1.0 + 0.5 * pow(0.5 + 0.5 * cos(z * 62.0), 5.0) * exp(-z * 5.0);
    sum += uEdge * body * 0.42 + uGlow * body * body * hot * 1.1 + uCore * hot * hot * 1.3;
  }
  gl_FragColor = vec4(sum * dt * max(across, 0.0) * uPower, 0.0);
}`;

const BURST = /* glsl */ `
${VOLUME}
uniform float uSeed, uAge, uHeat, uSmoke, uTorn;
uniform vec3 uTint, uSunLit, uSunFrom;
vec3 burning(float t) {
  t = max(t, 0.0);
  return vec3(pow(t, 1.5), 0.4 * pow(t, 2.6), 0.08 * pow(t, 4.2)) * 2.2;
}
// How thick the gas is at a place in the ball, and how hot.
vec2 gasAt(vec3 p) {
  float r = length(p);
  vec3 way = p / max(r, 1e-3);
  // It flew apart unevenly: far in some directions, hardly at all in others.
  float uneven = fbm(way * 1.25 + uSeed * 2.3, 3, 0.6);
  vec3 u = way * pow(r, 0.72);
  vec3 q = u * 2.3 + uSeed;
  q += 0.62 * warp(q * 0.8, 4, 0.55);
  float lumps = ridged(q * 0.85, 6, 0.55);
  float fine = 0.5 + 0.9 * fbm(q * 3.4 + 2.0, 5, 0.62);
  float reach = mix(0.85, clamp(0.55 + 0.75 * uneven, 0.2, 0.95), uTorn) * (0.4 + 0.62 * lumps + 0.35 * fine);
  float d = smoothstep(0.0, 0.3, reach - r);
  float gaps = mix(0.2, 0.5, uAge);
  d *= smoothstep(gaps, gaps + 0.32, lumps * 0.75 + 0.35 * fine + 0.25 * (reach - r));
  // The inside is hot; it shows where the outer lumps leave gaps.
  float deep = clamp((reach - r) / max(reach, 0.1), 0.0, 1.0);
  float hot = deep * (1.7 - 0.8 * uAge) + 0.9 * (fine - 0.5) - 0.5 * (lumps - 0.45) - 0.04 - 0.24 * uAge;
  return vec2(d, hot);
}
void main() {
  vec3 dir = normalize(vWorld - cameraPosition);
  vec3 o = (uInside * vec4(cameraPosition, 1.0)).xyz;
  vec3 d = (uInside * vec4(dir, 0.0)).xyz;
  float s = length(d);
  d /= s;
  float b = dot(o, d), h = b * b - dot(o, o) + 1.0;
  if (h <= 0.0) discard;
  h = sqrt(h);
  float from = max(-b - h, 0.0), to = min(-b + h, hullDepth() / max(dot(dir, uForward), 1e-3) * s);
  if (to <= from) discard;
  const int STEPS = 20;
  float dt = (to - from) / float(STEPS), t = from + dt * dither();
  vec3 sum = vec3(0.0);
  float clear = 1.0;
  for (int i = 0; i < STEPS; i++, t += dt) {
    if (clear < 0.02) break;
    vec3 p = o + d * t;
    vec2 g = gasAt(p);
    if (g.x <= 0.002) continue;
    float core = exp(-dot(p, p) * mix(9.0, 30.0, min(uAge * 3.0, 1.0))) * (1.0 - uAge);
    vec3 fire = burning(clamp(g.y, 0.0, 1.5)) * uHeat + mix(vec3(1.0, 0.8, 0.55), uTint, 0.4) * core * uHeat * 5.0;
    // Smoke lies in the light of the sun, and behind itself in the dark.
    float shade = clamp(1.0 - 1.2 * gasAt(p + uSunFrom * 0.16).x, 0.08, 1.0);
    vec3 dust = vec3(0.02, 0.018, 0.017) * uSunLit * shade + burning(0.55) * 0.02 * uHeat;
    float cover = 1.0 - exp(-g.x * dt * (3.0 + 13.0 * uSmoke));
    sum += clear * cover * (fire + dust * uSmoke);
    clear *= 1.0 - cover;
  }
  gl_FragColor = vec4(sum, 1.0 - clear);
}`;

const LINE_VERTEX = /* glsl */ `
attribute vec3 aHead, aTail;
attribute vec4 aLook;  // half width, power, glow, kind
attribute vec3 aCore, aGlow, aEdge;
uniform float uPixel;
varying vec2 vAt;
varying float vLong, vPower, vSoft, vDepth;
varying vec3 vCore, vGlow, vEdge;
void main() {
  vec3 head = (viewMatrix * vec4(aHead, 1.0)).xyz, tail = (viewMatrix * vec4(aTail, 1.0)).xyz;
  // Nothing behind the camera.
  float zMax = -2.0;
  if (tail.z > zMax && head.z < zMax) tail = mix(head, tail, (zMax - head.z) / (tail.z - head.z));
  if (head.z > zMax && tail.z < zMax) head = mix(tail, head, (zMax - tail.z) / (head.z - tail.z));
  vec3 mid = mix(head, tail, position.y);
  float wide = aLook.x, least = uPixel * 0.7 * -mid.z;
  float w = max(wide, least);
  vec3 along = normalize(tail - head), across = normalize(cross(along, normalize(-mid)));
  float reach = w * aLook.z;
  vec3 p = mid + across * position.x * reach + along * (position.y * 2.0 - 1.0) * reach;
  float len = length(tail - head);
  vAt = vec2(position.x * aLook.z, (position.y * (len + 2.0 * reach) - reach) / w);
  vLong = len / w;
  vPower = aLook.y * wide / w;
  vSoft = aLook.w;
  vDepth = -p.z;
  vCore = aCore; vGlow = aGlow; vEdge = aEdge;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;

const LINE = /* glsl */ `
${DEPTH}
varying vec2 vAt;
varying float vLong, vPower, vSoft, vDepth;
varying vec3 vCore, vGlow, vEdge;
void main() {
  float beyond = max(-vAt.y, vAt.y - vLong);
  float d = length(vec2(vAt.x, max(beyond, 0.0)));
  float t = clamp(vAt.y / vLong, 0.0, 1.0);
  float left = 1.0 - t;
  float body = pow(left, vSoft);
  // Pointed at the tail, full a little behind the head.
  float w = 0.25 + 0.75 * pow(left, 0.7);
  float core = exp(-d * d * 1.3 / (w * w)), glow = exp(-d * d * 0.16 / w), edge = exp(-d * 0.55 / w);
  vec3 c = vCore * core * 1.6 + vGlow * glow * 0.32 + vEdge * edge * 0.08;
  float cut = smoothstep(0.0, 0.6, (hullDepth() - vDepth) + 0.3);
  gl_FragColor = vec4(c * body * vPower * cut, 0.0);
}`;

const lightColor = (hex) => new THREE.Color(hex);

export function makePlume(plume, shared, index) {
  const { at, radius, thrust, light, matrix } = plume;
  const long = radius * (5 + 17 * thrust);
  const material = new THREE.ShaderMaterial({
    ...additive,
    side: THREE.BackSide,
    uniforms: {
      ...shared,
      uInside: { value: new THREE.Matrix4() },
      uCore: { value: lightColor(light.core) },
      uGlow: { value: lightColor(light.glow) },
      uEdge: { value: lightColor(light.edge) },
      uPower: { value: (plume.power ?? 1) * (0.5 + 1.4 * thrust) },
      uSeed: { value: index * 3.7 },
    },
    vertexShader: VOLUME_VERTEX,
    fragmentShader: PLUME,
  });
  const box = new THREE.BoxGeometry(6, 6, 1).translate(0, 0, 0.5);
  const mesh = new THREE.Mesh(box, material);
  mesh.matrixAutoUpdate = false;
  mesh.matrix
    .copy(matrix)
    .multiply(new THREE.Matrix4().makeScale(radius, radius, long).setPosition(...at));
  material.uniforms.uInside.value.copy(mesh.matrix).invert();
  mesh.frustumCulled = false;
  return mesh;
}

/** Burning gas. age: 0 just now, 1 long ago. heat: how bright. smoke: how much it hides. */
export function makeBurst(burst, shared, index) {
  const { at, size, age = 0.3, heat = 6, smoke = 0.8, torn = 0.8, side = 'marshalate' } = burst;
  const material = new THREE.ShaderMaterial({
    ...additive,
    side: THREE.BackSide,
    uniforms: {
      ...shared,
      uInside: { value: new THREE.Matrix4() },
      uSeed: { value: burst.seed ?? index * 5.3 + 1.7 },
      uAge: { value: age },
      uHeat: { value: heat },
      uSmoke: { value: smoke },
      uTorn: { value: torn },
      uTint: { value: lightColor(ENGINE_LIGHT[side].glow) },
    },
    vertexShader: VOLUME_VERTEX,
    fragmentShader: BURST,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1.03, 32, 20), material);
  mesh.position.set(...at);
  mesh.scale.setScalar(size).multiply(new THREE.Vector3(...(burst.stretch ?? [1, 1, 1])));
  mesh.updateMatrixWorld();
  material.uniforms.uInside.value.copy(mesh.matrixWorld).invert();
  mesh.frustumCulled = false;
  return mesh;
}

/** Shots and sparks, all in one draw. Each: { head, tail, width, power, soft, light }. */
export function makeLines(lines, shared, pixel) {
  const quad = new THREE.InstancedBufferGeometry();
  quad.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0], 3),
  );
  quad.setIndex([0, 1, 2, 2, 1, 3]);
  const put = (name, size, of) =>
    quad.setAttribute(
      name,
      new THREE.InstancedBufferAttribute(Float32Array.from(lines.flatMap(of)), size),
    );
  const rgb = (hex) => lightColor(hex).toArray();
  put('aHead', 3, (l) => l.head);
  put('aTail', 3, (l) => l.tail);
  put('aLook', 4, (l) => [l.width, l.power, l.glow ?? 7, l.soft ?? 1]);
  put('aCore', 3, (l) => rgb(l.light.core));
  put('aGlow', 3, (l) => rgb(l.light.glow));
  put('aEdge', 3, (l) => rgb(l.light.edge));
  quad.instanceCount = lines.length;
  const mesh = new THREE.Mesh(
    quad,
    new THREE.ShaderMaterial({
      ...additive,
      side: THREE.DoubleSide,
      uniforms: { ...shared, uPixel: { value: pixel } },
      vertexShader: LINE_VERTEX,
      fragmentShader: LINE,
    }),
  );
  mesh.frustumCulled = false;
  return mesh;
}

const HOT = { core: 0xffe2b0, glow: 0xffa040, edge: 0xe04810 };

/** Glowing splinters thrown out of a place. */
export function sparksOf({ at, count, reach, size = 0.035, power = 10, way }, random) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const v = new THREE.Vector3(random() - 0.5, random() - 0.5, random() - 0.5).normalize();
    if (way) v.addScaledVector(new THREE.Vector3(...way), 0.9).normalize();
    const far = reach * (0.12 + 0.88 * random() ** 1.6);
    const head = new THREE.Vector3(...at).addScaledVector(v, far);
    const tail = head.clone().addScaledVector(v, -far * (0.02 + 0.09 * random() ** 2));
    out.push({
      head: head.toArray(),
      tail: tail.toArray(),
      width: size * (0.4 + random()),
      power: power * (0.25 + 1.2 * random() ** 3) * (1.15 - far / reach),
      soft: 1,
      glow: 5,
      light: HOT,
    });
  }
  return out;
}
