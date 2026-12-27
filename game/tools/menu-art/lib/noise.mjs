// Noise for the shaders. No textures: every value comes from a hash, so a
// picture has as much detail as it has pixels, and the same seed looks the same.

export const NOISE = /* glsl */ `
uvec3 hash3(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
/** Three random numbers from 0 to 1 for a cell. */
vec3 rand3(ivec3 c) {
  return vec3(hash3(uvec3(c + 32768)) >> 8u) / 16777216.0;
}
float rand1(vec2 c) {
  return rand3(ivec3(floor(c), 7)).x;
}
/** Gradient noise, about -1 to 1. */
float noise(vec3 p) {
  vec3 i = floor(p), f = p - i;
  ivec3 c = ivec3(i);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  #define G(o) dot(rand3(c + ivec3 o) * 2.0 - 1.0, f - vec3 o)
  return 1.15 * mix(
    mix(mix(G((0,0,0)), G((1,0,0)), u.x), mix(G((0,1,0)), G((1,1,0)), u.x), u.y),
    mix(mix(G((0,0,1)), G((1,0,1)), u.x), mix(G((0,1,1)), G((1,1,1)), u.x), u.y), u.z);
  #undef G
}
/** Layers of noise, each finer and weaker. */
float fbm(vec3 p, int octaves, float gain) {
  float sum = 0.0, amp = 1.0, total = 0.0;
  for (int o = 0; o < octaves; o++) {
    sum += amp * noise(p);
    total += amp;
    amp *= gain;
    p = p * 2.03 + vec3(17.1, -9.7, 4.3);
  }
  return sum / total;
}
/** Noise with sharp crests, 0 to 1. */
float ridged(vec3 p, int octaves, float gain) {
  float sum = 0.0, amp = 1.0, total = 0.0, w = 1.0;
  for (int o = 0; o < octaves; o++) {
    float n = 1.0 - abs(noise(p));
    n *= n * w;
    w = clamp(n * 1.8, 0.0, 1.0);
    sum += amp * n;
    total += amp;
    amp *= gain;
    p = p * 2.03 + vec3(11.3, 23.9, -7.7);
  }
  return sum / total;
}
vec3 noise3(vec3 p) {
  return vec3(noise(p), noise(p + vec3(31.4, 7.7, 2.1)), noise(p + vec3(-9.2, 44.1, 13.6)));
}
vec3 warp(vec3 p, int octaves, float gain) {
  return vec3(fbm(p, octaves, gain), fbm(p + vec3(31.4, 7.7, 2.1), octaves, gain), fbm(p + vec3(-9.2, 44.1, 13.6), octaves, gain));
}
/** Nearest and second nearest scattered point, and a number of its own for the nearest. */
vec3 cells(vec3 p, out vec3 at) {
  vec3 i = floor(p), f = p - i;
  float d1 = 9.0, d2 = 9.0, own = 0.0;
  for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
    vec3 o = vec3(x, y, z);
    vec3 r = rand3(ivec3(i + o));
    vec3 d = o + r - f;
    float l = dot(d, d);
    if (l < d1) { d2 = d1; d1 = l; at = d; own = fract(r.x * 17.0 + r.y * 7.0); }
    else if (l < d2) d2 = l;
  }
  return vec3(sqrt(d1), sqrt(d2), own);
}
`;
