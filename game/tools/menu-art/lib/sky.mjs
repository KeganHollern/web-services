// Everything behind the ships: stars, thin gas, the sun and a planet. It is
// painted once, a few times over for smooth edges, and then lies still behind
// the many passes of the ships.

import { NOISE } from './noise.mjs';
import { PLANET, planetUniforms } from './planet.mjs';

const FRAGMENT = /* glsl */ `
precision highp float;
precision highp int;
uniform vec2 uSize;
uniform vec2 uJitter;
uniform mat4 uUnproject;
uniform float uPixel;      // width of a pixel, as an angle
uniform vec3 uSun;
uniform vec3 uSunLight;
uniform float uSunSize;    // radius as an angle, 0 when it isn't shown
uniform float uStars;
uniform float uStarSeed;
uniform vec3 uBase;
struct Gas {
  float strength, scale, seed, width, dust, contrast;
  vec3 axis;               // the band of gas lies around this axis
  vec3 center;             // and is thickest here
  float spread;
  vec3 thin, thick, hot;
};
uniform Gas gas;
out vec4 result;
${NOISE}
${PLANET}

vec3 stars(vec3 d) {
  vec3 sum = vec3(0.0);
  float density = 15.0;
  for (int k = 0; k < 3; k++) {
    vec3 p = d * density;
    vec3 i = floor(p);
    for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
      ivec3 c = ivec3(i) + ivec3(x, y, z);
      vec3 r = rand3(c + int(uStarSeed) * 71 + k * 1009);
      vec3 at = vec3(c) + r;
      float l = length(at);
      if (abs(l - density) > 0.5) continue;
      vec3 e = at / l - d;
      float a2 = dot(e, e) / (uPixel * uPixel);
      if (a2 > 60.0) continue;
      vec3 q = rand3(c.zxy + 913 + k * 77);
      float level = pow(q.x, 30.0) * 1.2 + 0.02 * pow(q.x, 4.0);
      vec3 tone = mix(vec3(1.0, 0.78, 0.56), vec3(0.66, 0.8, 1.0), smoothstep(0.1, 0.8, q.y));
      tone = mix(tone, vec3(1.0), 0.35);
      sum += tone * level * (exp(-a2 * 1.7) + 0.006 * level * exp(-a2 * 0.12));
    }
    density *= 1.8;
  }
  return sum * uStars;
}

vec3 cloudOfGas(vec3 d, out float hidden) {
  hidden = 0.0;
  if (gas.strength <= 0.0) return vec3(0.0);
  vec3 p = d * gas.scale + gas.seed;
  vec3 q = p + 0.55 * warp(p * 0.9, 5, 0.55);
  q += 0.16 * warp(q * 3.1 + 5.0, 4, 0.55);
  float lane = dot(d, gas.axis);
  float band = exp(-pow((lane + 0.10 * fbm(p * 0.8, 3, 0.5)) / gas.width, 2.0));
  float near = exp(-pow(acos(clamp(dot(d, gas.center), -1.0, 1.0)) / gas.spread, 2.0));
  float body = 0.5 + 0.85 * fbm(q * 1.15, 9, 0.56);
  float thread = ridged(q * 1.9 + 3.0, 8, 0.55);
  float v = pow(clamp(body, 0.0, 1.0), gas.contrast) * (0.45 + 0.85 * thread * thread);
  float where_ = band * (0.12 + 0.88 * near);
  float dust = smoothstep(0.42, 0.85, 0.5 + 0.8 * fbm(q * 1.5 - 7.0, 9, 0.6) + 0.12 * thread) * band;
  hidden = clamp(dust * gas.dust + v * where_ * 0.3, 0.0, 0.96);
  vec3 c = mix(gas.thin, gas.thick, smoothstep(0.15, 0.75, v + 0.3 * near - 0.15));
  c = mix(c, gas.hot, smoothstep(0.35, 1.0, v * near) * 0.85);
  return c * v * where_ * gas.strength * (1.0 - 0.9 * dust * gas.dust);
}

void main() {
  vec2 uv = (gl_FragCoord.xy + uJitter) / uSize * 2.0 - 1.0;
  vec4 far = uUnproject * vec4(uv, 1.0, 1.0);
  vec3 d = normalize(far.xyz / far.w);
  float hidden;
  vec3 g = cloudOfGas(d, hidden);
  vec3 color = uBase + stars(d) * (1.0 - hidden) + g;
  if (uSunSize > 0.0) {
    float a = acos(clamp(dot(d, uSun), -1.0, 1.0));
    color += uSunLight * 60.0 * smoothstep(uSunSize * 1.04, uSunSize * 0.96, a);
  }
  color = paintPlanet(color, d, uSun, uSunLight);
  result = vec4(min(color, vec3(400.0)), 1.0);
}
`;

/** The full picture behind the ships, `passes` times over. Returns its target. */
export function paintSky(THREE, renderer, scene, camera, { width, height, passes, tiles = 5 }) {
  const { sun, sky = {} } = scene;
  const vec = (v) => new THREE.Vector3(...v);
  const color = (hex) => new THREE.Color(hex);
  const g = {
    strength: 0,
    scale: 1.6,
    seed: 0,
    width: 0.4,
    dust: 0.6,
    contrast: 2,
    axis: [0, 1, 0],
    center: [0, 0, -1],
    spread: 0.8,
    thin: '#1b2c4a',
    thick: '#3d5678',
    hot: '#9fb4cc',
    ...sky.gas,
  };
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uSize: { value: new THREE.Vector2(width, height) },
      uJitter: { value: new THREE.Vector2() },
      uUnproject: { value: new THREE.Matrix4() },
      uPixel: {
        value: (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / height,
      },
      uSun: { value: vec(sun.from).normalize() },
      uSunLight: { value: color(sun.color ?? '#ffffff').multiplyScalar(sun.onPlanet ?? 1.6) },
      uSunSize: { value: sun.size ?? 0 },
      uStars: { value: sky.stars ?? 1 },
      uStarSeed: { value: sky.seed ?? 1 },
      uBase: { value: color(sky.base ?? '#020306') },
      gas: {
        value: {
          ...g,
          axis: vec(g.axis).normalize(),
          center: vec(g.center).normalize(),
          thin: color(g.thin),
          thick: color(g.thick),
          hot: color(g.hot),
        },
      },
      planet: { value: planetUniforms(THREE, scene, camera) },
    },
    vertexShader: `in vec3 position; void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: FRAGMENT,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
  // The direction of each pixel, without the place of the camera.
  const turn = camera.matrixWorld.clone().setPosition(0, 0, 0);
  material.uniforms.uUnproject.value.multiplyMatrices(turn, camera.projectionMatrixInverse);

  const target = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.FloatType,
    depthBuffer: false,
  });
  const flat = new THREE.Scene();
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  flat.add(quad);
  const still = new THREE.Camera();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  const before = renderer.autoClear;
  renderer.autoClear = false;
  // In small pieces, so the computer's screen never waits for one long shader.
  target.scissorTest = true;
  for (let p = 0; p < passes; p++) {
    material.uniforms.uJitter.value.set(halton(p + 1, 2) - 0.5, halton(p + 1, 3) - 0.5);
    for (let t = 0; t < tiles * tiles; t++) {
      const col = t % tiles;
      const row = Math.floor(t / tiles);
      const x = Math.floor((col * width) / tiles);
      const y = Math.floor((row * height) / tiles);
      const right = Math.floor(((col + 1) * width) / tiles);
      const top = Math.floor(((row + 1) * height) / tiles);
      target.scissor.set(x, y, right - x, top - y);
      renderer.setRenderTarget(target);
      renderer.render(flat, still);
      renderer.getContext().flush();
    }
  }
  renderer.autoClear = before;
  renderer.setRenderTarget(null);
  material.dispose();
  return { target, passes };
}

export function halton(i, base) {
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}
