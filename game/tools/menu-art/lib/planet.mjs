// A world up close. The backdrops in public/battle-bg/ show whole globes 600
// pixels wide; a picture that stands at a planet's edge needs far more detail,
// so the ground, weather and air are worked out here for every pixel. The
// palettes are those of the same worlds in scripts/backdrops/worlds.mjs.

export const PLANET = /* glsl */ `
struct Planet {
  int kind;          // 0 none, 1 living, 2 rock, 3 gas, 4 ice, 5 lava, 6 desert
  vec3 center;       // from the camera
  float radius;
  mat3 turn;
  float seed;
  float sea;         // share of water
  float cloud;       // cover
  float lights;      // cities at night
  vec3 a, b, c, d;   // the ground, from low to high; for gas its bands
  vec3 airColor;     // how strongly each color is scattered
  float air;         // thickness, 0 for none
  float airHigh;     // scale height, in radii
  float glow;        // lava
};
uniform Planet planet;

float sphereHit(vec3 o, vec3 d, float r, out float far) {
  float b = dot(o, d), h = b * b - dot(o, o) + r * r;
  if (h < 0.0) { far = -1.0; return -1.0; }
  h = sqrt(h);
  far = -b + h;
  return -b - h;
}

// Craters of one size: a bowl with a raised rim, one for each cell.
float craters(vec3 p, float size, float share) {
  vec3 at;
  vec3 c = cells(p / size, at);
  if (c.z > share) return 0.0;
  float r = c.x / (0.22 + 0.26 * fract(c.z * 91.7));
  float bowl = r < 1.0 ? (r * r - 1.0) * 0.85 : 0.0;
  float rim = 0.38 * exp(-pow((r - 1.0) / 0.2, 2.0));
  // It ends before the next cell begins, or the border would show as a line.
  return (bowl + rim) * size * 0.16 * smoothstep(0.0, 0.12, c.y - c.x);
}

// Long cracks in ice, in two sizes.
float iceCracks(vec3 p) {
  vec3 q = p + 0.16 * warp(p * 1.6, 4, 0.5);
  float wide = 1.0 - smoothstep(0.0, 0.035, abs(fbm(q * 1.7 + 4.0, 5, 0.42)));
  float thin = 1.0 - smoothstep(0.0, 0.05, abs(fbm(q * 5.3 + 9.0, 5, 0.45)));
  return max(wide, 0.6 * thin);
}

float groundHeight(vec3 p, float fine) {
  if (planet.kind == 2 || planet.kind == 4) {
    float h = 0.05 * fbm(p * 1.8, 6, 0.5);
    float size = 0.42;
    for (int i = 0; i < 7; i++) {
      h += craters(p + float(i) * 3.7, size, planet.kind == 2 ? 0.55 : 0.05);
      size *= 0.52;
    }
    h += 0.006 * fbm(p * 30.0, 6, 0.6) * fine;
    if (planet.kind == 4) h += 0.008 * ridged(p * 9.0 + 0.5 * warp(p * 6.0, 3, 0.5), 7, 0.55) - 0.007 * iceCracks(p);
    return h;
  }
  vec3 q = p + 0.32 * warp(p * 1.3, 4, 0.5);
  float base = fbm(q * 1.35, 9, 0.54);
  float hills = ridged(q * 4.2, 8, 0.52);
  float up = smoothstep(-0.05, 0.4, base);
  if (planet.kind == 6) return 0.07 * base + 0.045 * up * hills + 0.004 * fbm(q * 40.0, 5, 0.6);
  return 0.07 * base + 0.05 * up * hills;
}

// Air that has been stirred: noise looked up along its own whirls.
float cloudCover(vec3 p, out float high) {
  vec3 q = p;
  q += 0.20 * warp(p * 1.7, 3, 0.5);
  q += 0.075 * warp(q * 5.0 + 3.0, 3, 0.55);
  q += 0.02 * warp(q * 17.0, 2, 0.55);
  float wide = fbm(q * 2.1 + 11.0, 4, 0.52);
  float body = fbm(q * 6.5, 10, 0.58);
  float streak = fbm(q * vec3(9.0, 26.0, 9.0), 6, 0.6);
  float v = 0.55 * body + 0.9 * wide + 0.18 * streak + planet.cloud - 0.5;
  high = clamp(v, 0.0, 1.0);
  return smoothstep(0.0, 0.42, v);
}

vec3 gasColor(vec3 p, out float relief) {
  // Winds blow along the bands and roll up where they meet.
  vec3 q = p;
  float lat = p.y;
  for (int i = 0; i < 5; i++) {
    float f = 3.5 * pow(1.9, float(i));
    vec3 n = noise3(q * vec3(f * 0.45, f * 1.6, f * 0.45) + float(i) * 7.1);
    q += vec3(0.32, 0.055, 0.32) * n / f * 2.6;
  }
  float l = q.y * 9.0;
  float wide = noise(vec3(l * 0.55, planet.seed, 2.0));
  float band = 0.5 + 0.55 * noise(vec3(l, planet.seed, 5.0)) + 0.35 * wide;
  float thin = fbm(vec3(q.x * 3.0, q.y * 95.0, q.z * 3.0), 6, 0.6);
  float curl = fbm(q * vec3(11.0, 34.0, 11.0), 8, 0.6);
  float t = clamp(band + 0.16 * thin + 0.22 * curl, 0.0, 1.0);
  relief = 0.16 * thin + 0.3 * curl;
  vec3 c = mix(planet.a, planet.b, smoothstep(0.0, 0.42, t));
  c = mix(c, planet.c, smoothstep(0.38, 0.68, t));
  c = mix(c, planet.d, smoothstep(0.66, 1.0, t));
  return c * (1.0 + 0.25 * curl);
}

// Light through the air along a ray, and what the air itself sends to the eye.
vec3 airLight(vec3 o, vec3 d, float from, float to, vec3 sun, out vec3 through) {
  float H = planet.airHigh;
  vec3 beta = planet.airColor * planet.air / H;
  float mie = 0.13 * planet.air / H;
  const int STEPS = 28;
  float dt = (to - from) / float(STEPS);
  vec3 sum = vec3(0.0), sumMie = vec3(0.0);
  float depth = 0.0;
  for (int i = 0; i < STEPS; i++) {
    vec3 p = o + d * (from + (float(i) + 0.5) * dt);
    float r = length(p), alt = max(r - 1.0, 0.0);
    float dens = exp(-alt / H) * dt;
    depth += dens;
    // Air between here and the sun; behind the planet there is none left.
    float c = dot(p, sun) / r;
    float path = 0.0;
    float edge = sqrt(max(0.0, 1.0 - c * c)) * r;
    float shade = c > 0.0 ? 1.0 : smoothstep(1.0 - H * 1.5, 1.0 + H * 1.5, edge);
    if (shade <= 0.0) continue;
    float s = sqrt(H * 1.5708 * r);
    path = c > 0.0 ? exp(-alt / H) * H / (c + 0.15 * exp(-c * 9.0) * sqrt(H) * 1.6 + 0.02)
                   : exp(-max(edge - 1.0, 0.0) / H) * s * 2.0 - exp(-alt / H) * H / (-c + 0.12);
    path = clamp(path, 0.0, s * 2.5);
    vec3 t = exp(-(beta + mie) * path - (beta + mie * 1.1) * depth);
    sum += t * dens * shade;
    sumMie += t * dens * shade;
  }
  float mu = dot(d, sun);
  float ray = 0.75 * (1.0 + mu * mu) / 12.566;
  float g = 0.78, g2 = g * g;
  float hg = (1.0 - g2) / (12.566 * pow(1.0 + g2 - 2.0 * g * mu, 1.5));
  through = exp(-(beta + mie * 1.1) * depth);
  return (sum * beta * ray + sumMie * mie * hg) * 12.0;
}

vec3 landColor(vec3 p, float h, float up, float slope, vec3 q) {
  float t = clamp(h * 6.0 + 0.5 * fbm(p * 7.0, 6, 0.6) + 0.35, 0.0, 1.0);
  vec3 c = mix(planet.b, planet.c, smoothstep(0.15, 0.75, t));
  c = mix(c, planet.d, smoothstep(0.55, 1.0, t + slope * 0.8));
  return c * (0.85 + 0.35 * fbm(p * 60.0, 4, 0.6));
}

/** Paints the planet over color. Everything is in planet radii here. */
vec3 paintPlanet(vec3 color, vec3 rd, vec3 sun, vec3 sunLight) {
  if (planet.kind == 0) return color;
  vec3 o = -planet.center / planet.radius;
  float far;
  float top = 1.0 + planet.airHigh * 9.0;
  float farAir, nearAir = planet.air > 0.0 ? sphereHit(o, rd, top, farAir) : -1.0;
  float hit = sphereHit(o, rd, 1.0, far);
  bool ground = hit > 0.0;
  if (ground) {
    vec3 n = o + rd * hit;
    vec3 p = planet.turn * n + planet.seed;
    vec3 ps = planet.turn * n;
    vec3 sunIn = planet.turn * sun;
    float day = dot(n, sun);
    float soft = planet.air > 0.0 ? 0.05 : 0.012;
    float lit = smoothstep(-soft, soft * 1.6, day);
    // The way sunlight takes through the air: red and weak near the edge of the day.
    vec3 beta = planet.airColor * planet.air;
    vec3 sunset = planet.air > 0.0 ? exp(-beta / (max(day, 0.0) + 0.06)) : vec3(1.0);
    vec3 c, glowing = vec3(0.0);
    float direct = max(day, 0.0);
    if (planet.kind == 3) {
      float relief, r2;
      c = gasColor(ps, relief);
      gasColor(normalize(ps + sunIn * 0.004), r2);
      direct = max(0.0, day * (1.0 + 0.5 * (relief - r2) * 2.0));
      c *= direct * lit * sunset;
    } else {
      float e = 0.0011;
      vec3 t1 = normalize(cross(p - planet.seed, vec3(0.31, 0.9, 0.2)));
      vec3 t2 = cross(normalize(p - planet.seed), t1);
      float h = groundHeight(p, 1.0);
      float h1 = groundHeight(p + t1 * e, 1.0), h2 = groundHeight(p + t2 * e, 1.0);
      float level = planet.sea > 0.0 ? 0.07 * (planet.sea - 0.5) * 1.6 : -9.0;
      bool water = h < level;
      vec3 np = normalize(ps);
      vec3 bumped = np;
      if (!water) bumped = normalize(np - (t1 * (h1 - h) + t2 * (h2 - h)) / e * (planet.kind == 2 ? 1.0 : 0.85));
      float slope = 1.0 - dot(bumped, np);
      direct = max(0.0, dot(bumped, sunIn));
      if (water) {
        float deep = clamp((level - h) * 26.0, 0.0, 1.0);
        c = mix(planet.a * 1.9 + vec3(0.0, 0.012, 0.014), planet.a, smoothstep(0.0, 0.5, deep));
      } else {
        c = landColor(p, h - max(level, -0.05), 0.0, slope, p);
        if (planet.kind == 1) {
          float cold = smoothstep(0.72, 0.86, abs(np.y) + 0.12 * fbm(p * 5.0, 5, 0.6) + (h - level) * 1.8);
          c = mix(c, vec3(0.72, 0.76, 0.8), cold);
        }
        if (planet.kind == 4) {
          // Old ice shows blue in the cracks and where the wind has taken the snow.
          float bare = smoothstep(0.02, 0.34, fbm(p * 2.3 + 21.0, 8, 0.6));
          c = mix(c, planet.a, clamp(0.75 * bare + 0.7 * iceCracks(p), 0.0, 0.9));
        }
      }
      if (planet.kind == 2) {
        // Dust throws light back, so rock without air stays bright towards its rim.
        float v = max(0.0, dot(bumped, planet.turn * -rd));
        direct = mix(direct, direct / (direct + v * 0.8 + 0.05) * 0.95, 0.45);
      }
      vec3 shine = vec3(0.0);
      if (water) {
        vec3 half_ = normalize(sun - rd);
        vec3 wave = normalize(n + 0.012 * noise3(ps * 900.0) + 0.02 * noise3(ps * 60.0));
        float k = max(dot(wave, half_), 0.0);
        shine = vec3(0.55) * pow(k, 190.0) + vec3(0.09) * pow(k, 28.0);
      }
      float cover = 0.0, high = 0.0, over = 0.0, h3;
      if (planet.cloud > 0.0) {
        cover = cloudCover(p, high);
        over = cloudCover(p + sunIn * 0.007, h3);
      }
      c = c * direct * (1.0 - 0.75 * over) + shine * (1.0 - over) * step(0.0, day);
      c *= lit * sunset;
      if (planet.glow > 0.0) {
        float crack = ridged(p * 2.4 + 0.35 * warp(p * 3.0, 4, 0.55), 8, 0.56);
        float pool = smoothstep(0.05, -0.32, fbm(p * 1.8 + 5.0, 6, 0.55));
        float hot = pow(smoothstep(0.55, 0.98, crack), 2.2) * (0.12 + pool) + 0.5 * pow(pool, 4.0) * smoothstep(0.3, 0.8, crack);
        hot *= 0.3 + 1.5 * pow(ridged(p * 19.0 + warp(p * 11.0, 3, 0.5), 7, 0.6), 1.6);
        glowing += planet.glow * (vec3(1.0, 0.16, 0.018) * hot + vec3(1.0, 0.55, 0.16) * pow(hot, 3.0) * 2.0);
      }
      if (planet.lights > 0.0) {
        // Towns lie together, thick along the coasts; roads run between them.
        vec3 at;
        float people = smoothstep(-0.18, 0.4, fbm(p * 3.1 + 2.0, 7, 0.62)) * (water ? 0.0 : 1.0);
        people *= 1.0 - 0.7 * smoothstep(0.0, 0.05, h - level);
        vec3 q1 = p + 0.012 * warp(p * 22.0, 3, 0.6);
        vec3 c1 = cells(q1 * 24.0, at), c2 = cells(q1 * 85.0 + 3.0, at), c3 = cells(q1 * 240.0, at);
        float city = exp(-c1.x * c1.x * (18.0 + 60.0 * c1.z)) * pow(c1.z, 1.5) * 2.2;
        float town = exp(-c2.x * c2.x * 30.0) * pow(c2.z, 4.0) * 2.6;
        float street = exp(-c3.x * c3.x * 16.0) * pow(c3.z, 2.0);
        float block = pow(clamp(0.5 + 0.75 * fbm(p * 330.0, 5, 0.75), 0.0, 1.0), 2.6);
        float road = smoothstep(0.03, 0.0, c1.y - c1.x) * 0.25 + smoothstep(0.05, 0.0, c2.y - c2.x) * 0.1;
        float v = people * ((city + 0.35 * people) * (0.25 + 3.2 * block) + town * (0.3 + block) + 0.5 * street * people + road * (0.3 + block));
        vec3 lamp = mix(vec3(1.0, 0.52, 0.2), vec3(1.0, 0.84, 0.64), clamp(city * block * 1.2, 0.0, 1.0));
        glowing += planet.lights * lamp * v * (1.0 - smoothstep(-0.16, 0.03, day)) * (1.0 - 0.85 * cover);
      }
      if (cover > 0.0) {
        // A cloud is bright on the side of the sun and grey behind its own top.
        float side = clamp(0.62 + 2.6 * (high - h3), 0.12, 1.25);
        float w = max(0.0, day * 0.92 + 0.05) * side;
        vec3 white = vec3(0.86, 0.88, 0.92) * w * smoothstep(-soft * 1.5, soft * 2.5, day) * sunset;
        c = mix(c, white, cover * 0.93);
      }
    }
    c = c * sunLight + glowing;
    color = c;
  }
  if (planet.air > 0.0 && farAir > 0.0) {
    vec3 through;
    float from = max(nearAir, 0.0);
    vec3 sky = airLight(o, rd, from, ground ? hit : farAir, sun, through);
    color = color * through + sky * sunLight;
  }
  return color;
}
`;

const KINDS = { living: 1, rock: 2, gas: 3, ice: 4, lava: 5, desert: 6 };

/** Ground palettes, low to high, as linear light. */
export const WORLDS = {
  // Perpetua: one city across most of a continent.
  perpetua: {
    kind: 'living',
    seed: 3.7,
    sea: 0.52,
    cloud: 0.36,
    lights: 1.6,
    ground: ['#0b2233', '#4d5648', '#6b6a5c', '#8d8878'],
    air: 0.17,
  },
  // Vanterpool: open water.
  vanterpool: {
    kind: 'living',
    seed: 11.3,
    sea: 0.8,
    cloud: 0.46,
    ground: ['#08263a', '#3f5a36', '#77704f', '#9b9076'],
    air: 0.17,
  },
  // Mavuno: trees where grain was meant to grow.
  mavuno: {
    kind: 'living',
    seed: 23.9,
    sea: 0.4,
    cloud: 0.3,
    ground: ['#0c2a36', '#33482a', '#5a5a37', '#83765a'],
    air: 0.16,
  },
  // Azalai: salt, and the glass where it burned.
  azalai: {
    kind: 'desert',
    seed: 5.1,
    ground: ['#2a2018', '#6a4c36', '#a07a55', '#cdb596'],
    air: 0.05,
    airColor: [0.75, 0.55, 0.38],
  },
  // Ardavan: rock.
  ardavan: {
    kind: 'rock',
    seed: 8.3,
    ground: ['#2b2826', '#4a4540', '#6f675e', '#9a9084'],
  },
  // Hanki: a night of five months.
  hanki: {
    kind: 'ice',
    seed: 14.2,
    ground: ['#2f556e', '#8fa9ba', '#b9cbd6', '#e2ecf2'],
    air: 0.07,
  },
  // Kalayo: foundries that run on the heat of the ground.
  kalayo: {
    kind: 'lava',
    seed: 31.4,
    glow: 3,
    ground: ['#151212', '#231d1b', '#35292a', '#50403a'],
    air: 0.05,
    airColor: [0.8, 0.42, 0.22],
  },
  // Wayra: gas, nearly half the fuel burned in the lanes.
  wayra: {
    kind: 'gas',
    seed: 2.6,
    ground: ['#3f4e5a', '#7a6a58', '#b69c7c', '#e0d2ba'],
    air: 0.05,
    airHigh: 0.006,
  },
};

const RAYLEIGH = [0.175, 0.41, 1];

export function planetUniforms(THREE, scene, camera) {
  const empty = [0, 0, 0];
  const none = {
    kind: 0,
    center: new THREE.Vector3(),
    radius: 1,
    turn: new THREE.Matrix3(),
    seed: 0,
    sea: 0,
    cloud: 0,
    lights: 0,
    a: empty,
    b: empty,
    c: empty,
    d: empty,
    airColor: empty,
    air: 0,
    airHigh: 0.01,
    glow: 0,
  };
  if (!scene.planet) return none;
  const w = { ...WORLDS[scene.planet.world], ...scene.planet };
  const tone = (hex) => new THREE.Color(hex);
  const turn = new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(...(w.turn ?? [0, 0, 0]).map(THREE.MathUtils.degToRad)),
  );
  return {
    ...none,
    kind: KINDS[w.kind],
    center: new THREE.Vector3(...w.at).sub(camera.position),
    radius: w.radius,
    turn: new THREE.Matrix3().setFromMatrix4(turn),
    seed: w.seed,
    sea: w.sea ?? 0,
    cloud: w.cloud ?? 0,
    lights: w.lights ?? 0,
    glow: w.glow ?? 0,
    a: tone(w.ground[0]),
    b: tone(w.ground[1]),
    c: tone(w.ground[2]),
    d: tone(w.ground[3]),
    airColor: new THREE.Vector3(...(w.airColor ?? RAYLEIGH)),
    air: w.air ?? 0,
    airHigh: w.airHigh ?? 0.009,
  };
}
