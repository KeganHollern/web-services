// From light to picture: glow around what is bright, exposure, the curve of
// film, a little grain.

import * as THREE from 'three';

const VERTEX = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
quad.frustumCulled = false;
const flat = new THREE.Scene().add(quad);
const still = new THREE.Camera();

export function pass(uniforms, fragmentShader, extra = {}) {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERTEX,
    fragmentShader: `varying vec2 vUv;\n${fragmentShader}`,
    depthTest: false,
    depthWrite: false,
    ...extra,
  });
}

export function run(renderer, material, target, clear = true) {
  quad.material = material;
  const before = renderer.autoClear;
  renderer.autoClear = clear;
  renderer.setRenderTarget(target);
  renderer.render(flat, still);
  renderer.autoClear = before;
}

const half = (w, h, mips = false) =>
  new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    generateMipmaps: mips,
    minFilter: mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
  });

/** A sum of passes as an ordinary texture with smaller copies of itself. */
export function average(renderer, source, passes, mips = false) {
  const { width, height } = source;
  const out = half(width, height, mips);
  const material = pass(
    { t: { value: source.texture }, k: { value: 1 / passes } },
    `uniform sampler2D t; uniform float k; void main() { gl_FragColor = vec4(min(texture2D(t, vUv).rgb * k, vec3(3000.0)), 1.0); }`,
  );
  run(renderer, material, out);
  material.dispose();
  return out;
}

const DOWN = `uniform sampler2D t; uniform vec2 px;
vec3 at(float x, float y) { return texture2D(t, vUv + px * vec2(x, y)).rgb; }
void main() {
  vec3 c = at(0.0, 0.0) * 0.125 + (at(-2.0, -2.0) + at(2.0, -2.0) + at(-2.0, 2.0) + at(2.0, 2.0)) * 0.03125
    + (at(0.0, -2.0) + at(-2.0, 0.0) + at(2.0, 0.0) + at(0.0, 2.0)) * 0.0625
    + (at(-1.0, -1.0) + at(1.0, -1.0) + at(-1.0, 1.0) + at(1.0, 1.0)) * 0.125;
  gl_FragColor = vec4(c, 1.0);
}`;
const UP = `uniform sampler2D t, own; uniform vec2 px; uniform float mixIn;
vec3 at(float x, float y) { return texture2D(t, vUv + px * vec2(x, y)).rgb; }
void main() {
  vec3 c = at(0.0, 0.0) * 4.0 + (at(-1.0, 0.0) + at(1.0, 0.0) + at(0.0, -1.0) + at(0.0, 1.0)) * 2.0
    + at(-1.0, -1.0) + at(1.0, -1.0) + at(-1.0, 1.0) + at(1.0, 1.0);
  gl_FragColor = vec4(mix(texture2D(own, vUv).rgb, c / 16.0, mixIn), 1.0);
}`;

const GRADE = /* glsl */ `
uniform sampler2D uImage, uBloom;
uniform vec2 uSize;
uniform float uExposure, uBloomPower, uContrast, uSaturation, uGrain, uVignette;
uniform vec3 uShadow, uLight;
// The curve the game uses (ACES), so fire runs from red through orange to yellow.
vec3 curve(vec3 c) {
  const mat3 enter = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 leave = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  c = enter * c;
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  c = clamp(leave * c, 0.0, 1.0);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = l + (c - l) * uSaturation;
  return pow(clamp(c, 0.0, 1.0), vec3(uContrast));
}
float rnd(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
void main() {
  vec3 c = mix(texture2D(uImage, vUv).rgb, texture2D(uBloom, vUv).rgb, uBloomPower);
  vec2 d = (vUv - 0.5) * vec2(uSize.x / uSize.y, 1.0);
  c *= 1.0 - uVignette * smoothstep(0.35, 1.15, length(d));
  c = curve(c * uExposure);
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c *= mix(uShadow, uLight, smoothstep(0.0, 0.5, l));
  c = mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  vec2 g = gl_FragCoord.xy;
  float n = (rnd(g) + rnd(g + 71.3) - 1.0) * 0.7 + (rnd(floor(g / 2.0) + 9.1) - 0.5) * 0.6;
  c += n * uGrain * (0.35 + 0.65 * sqrt(max(l, 0.0))) * (1.0 - l * 0.6);
  gl_FragColor = vec4(c, 1.0);
}`;

/** Develops the sum of the passes onto the canvas. */
export function develop(renderer, sum, passes, film = {}) {
  const f = {
    exposure: 1,
    bloom: 0.06,
    spread: 0.62,
    contrast: 1.06,
    saturation: 0.95,
    grain: 0.018,
    vignette: 0.25,
    shadow: '#eef3ff',
    light: '#fffaf2',
    ...film,
  };
  const image = average(renderer, sum, passes);
  const levels = [image];
  for (let i = 0; i < 8; i++) {
    const from = levels[i];
    const w = Math.max(2, from.width >> 1);
    const h = Math.max(2, from.height >> 1);
    const to = half(w, h);
    const m = pass(
      {
        t: { value: from.texture },
        px: { value: new THREE.Vector2(1 / from.width, 1 / from.height) },
      },
      DOWN,
    );
    run(renderer, m, to);
    m.dispose();
    levels.push(to);
  }
  let low = levels.at(-1);
  for (let i = levels.length - 2; i >= 1; i--) {
    const own = levels[i];
    const to = half(own.width, own.height);
    const m = pass(
      {
        t: { value: low.texture },
        own: { value: own.texture },
        px: { value: new THREE.Vector2(1 / low.width, 1 / low.height) },
        mixIn: { value: f.spread },
      },
      UP,
    );
    run(renderer, m, to);
    m.dispose();
    low = to;
  }
  const color = (hex) => {
    const c = new THREE.Color().setStyle(hex, THREE.LinearSRGBColorSpace);
    return new THREE.Vector3(c.r, c.g, c.b);
  };
  const m = pass(
    {
      uImage: { value: image.texture },
      uBloom: { value: low.texture },
      uSize: { value: new THREE.Vector2(image.width, image.height) },
      uExposure: { value: f.exposure },
      uBloomPower: { value: f.bloom },
      uContrast: { value: f.contrast },
      uSaturation: { value: f.saturation },
      uGrain: { value: f.grain },
      uVignette: { value: f.vignette },
      uShadow: { value: color(f.shadow) },
      uLight: { value: color(f.light) },
    },
    GRADE,
  );
  run(renderer, m, null);
  for (const t of levels) t.dispose();
}
