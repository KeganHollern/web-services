// A streak of light that always faces the camera: shots and exhaust.
//
// The geometry is one flat quad. Its local +Z runs from the head (z = 0) to the
// end of the tail (z = 1), like the stern of a ship; x runs across. The matrix of
// the mesh or instance gives it place, direction, length (scale z) and the half
// width of its core (scale x). The shader turns the quad towards the camera and
// keeps the core at least a pixel wide, so shots stay visible from far away.
//
// Colors go to the screen as they are, without lights and tone mapping. The
// streak also covers what is behind it instead of only adding light. Added light
// would vanish in front of a bright planet; the saturated rim keeps it visible.

import {
  BufferGeometry,
  type Camera,
  Color,
  CustomBlending,
  DoubleSide,
  Float32BufferAttribute,
  type Material,
  OneFactor,
  OneMinusSrcAlphaFactor,
  type Scene,
  ShaderMaterial,
  SRGBColorSpace,
  Vector2,
  type WebGLRenderer,
} from 'three';
import type { EngineLight } from '@content/sideColors';

/** How far the quad reaches past the core on each side, in half widths of the core. */
const REACH = 7;

/** A color as the screen shows it, for shaders that skip color management. */
export function screenColor(hex: number): Color {
  const color = new Color(hex);
  const { r, g, b } = color.getRGB({ r: 0, g: 0, b: 0 }, SRGBColorSpace);
  return color.setRGB(r, g, b);
}

export function createStreakGeometry(): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 0, 1, 1, 0, 1], 3),
  );
  geometry.setIndex([0, 1, 2, 2, 1, 3]);
  return geometry;
}

const bufferSize = new Vector2();

/** Tells the shader how big a pixel is. Use as `mesh.onBeforeRender`. */
export function updatePixelSize(
  renderer: WebGLRenderer,
  _scene: Scene,
  camera: Camera,
  _geometry: BufferGeometry,
  material: Material,
): void {
  const m = material as ShaderMaterial;
  const height = Math.max(1, renderer.getDrawingBufferSize(bufferSize).y);
  // At distance 1. `elements[5]` is the height of the view as a scale.
  m.uniforms.uPixel!.value = 2 / (camera.projectionMatrix.elements[5]! * height);
  m.uniformsNeedUpdate = true;
}

const VERTEX = /* glsl */ `
uniform float uPixel;
varying vec2 vPlace; // x: across, in half widths of the core; y: along, 0 at the head
varying float vRound; // half width of the core as a share of the length

void main() {
  mat4 m = modelViewMatrix;
  #ifdef USE_INSTANCING
    m = m * instanceMatrix;
  #endif
  vec3 head = m[3].xyz;
  vec3 tail = head + m[2].xyz;
  float len = max(length(m[2].xyz), 1e-4);
  float core = max(length(m[0].xyz), 0.75 * uPixel * -head.z);
  vec3 along = (tail - head) / len;
  vec3 across = normalize(cross(along, normalize(-head)));
  float cap = core * ${REACH.toFixed(1)};
  float s = mix(-cap, len + cap, position.z);
  vec3 p = head + along * s + across * position.x * cap;
  vPlace = vec2(position.x * ${REACH.toFixed(1)}, s / len);
  vRound = core / len;
  gl_Position = projectionMatrix * vec4(p, 1.0);
}
`;

const FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uGlow;
uniform vec3 uEdge;
varying vec2 vPlace;
varying float vRound;

void main() {
  float t = clamp(vPlace.y, 0.0, 1.0);
  // Distance from the axis, and past the ends from the end points.
  float beyond = max(-vPlace.y, vPlace.y - 1.0) / vRound;
  float d = length(vec2(vPlace.x, max(beyond, 0.0)));
  float left = 1.0 - t;
  #ifdef EXHAUST
    // No hard core: widest and brightest at the nozzle, gone before the end.
    float w = mix(1.6, 3.4, sqrt(t));
    float body = exp(-d * d / (w * w)) * left * left;
    float hot = exp(-d * d * 1.4) * left * left * left * left;
    vec3 color = mix(uEdge, uGlow, clamp(body * 1.6, 0.0, 1.0));
    color = mix(color, uCore, hot * 0.8);
    float a = clamp(body * 0.7 + hot * 0.3, 0.0, 1.0);
  #else
    // A hot needle, pointed at both ends and thickest a little behind the head, in a
    // glow that is widest there and fades along the tail.
    float thin = smoothstep(-0.05, 0.14, vPlace.y) * pow(left, 0.75);
    float core = 1.0 - smoothstep(0.5, 1.2, d / max(thin, 0.02));
    core *= smoothstep(0.0, 0.3, left);
    float spread = mix(0.55, 1.0, smoothstep(-0.02, 0.2, vPlace.y));
    float halo = exp(-d * d * 0.2 / (spread * spread)) * pow(left, 1.3);
    float haze = exp(-d * 0.6) * left * left * 0.5;
    vec3 color = mix(uEdge, uGlow, clamp(halo * 1.15 - 0.15, 0.0, 1.0));
    color = mix(color, mix(uGlow, uCore, smoothstep(0.1, 0.55, left)), core);
    float a = clamp(max(core, halo * 0.72 + haze * 0.35), 0.0, 1.0);
  #endif
  // Down to nothing at the rim of the quad.
  a *= 1.0 - smoothstep(0.75, 1.0, abs(vPlace.x) / ${REACH.toFixed(1)});
  if (a < 0.004) discard;
  gl_FragColor = vec4(color * a, a);
}
`;

export function createStreakMaterial(light: EngineLight, kind: 'shot' | 'exhaust'): ShaderMaterial {
  return new ShaderMaterial({
    name: `Streak:${kind}`,
    uniforms: {
      uPixel: { value: 0.001 },
      uCore: { value: screenColor(light.core) },
      uGlow: { value: screenColor(light.glow) },
      uEdge: { value: screenColor(light.edge) },
    },
    defines: kind === 'exhaust' ? { EXHAUST: '' } : {},
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: CustomBlending,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
  });
}
