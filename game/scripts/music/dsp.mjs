// Small offline orchestra for the pieces made in code: strings, horns, trombones, piano and
// kettledrums, plus a hall. No recordings of real instruments are used.
//
// Everything is a pure function of its arguments and a seed, so the same script gives the same
// samples every time. Notes are written into circular buses (a note that runs past the end carries
// on at the start) and the effects run around the loop twice, keeping the second lap. That is what
// makes the pieces loop without a seam: the reverb tail of the last bar is already in the first.

export const SR = 48000;
const TAU = Math.PI * 2;

export const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
export const db = (d) => 10 ** (d / 20);
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Seeded random numbers in [0, 1) (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Bus {
  constructor(length) {
    this.length = length;
    this.l = new Float64Array(length);
    this.r = new Float64Array(length);
  }
  /** Adds `other` into this bus. `gain` is a number or a function of the sample index. */
  mix(other, gain = 1) {
    const vary = typeof gain === 'function';
    let g = vary ? 0 : gain;
    for (let i = 0; i < this.length; i++) {
      if (vary && (i & 63) === 0) g = gain(i);
      this.l[i] += other.l[i] * g;
      this.r[i] += other.r[i] * g;
    }
    return this;
  }
}

/** Equal-power pan, -1 left to 1 right. */
const panGains = (pan) => {
  const a = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  return [Math.cos(a), Math.sin(a)];
};

/** Rounded attack and release, 0..1. */
function envelope(t, attack, hold, release) {
  if (t < attack) return 0.5 - 0.5 * Math.cos((Math.PI * t) / attack);
  if (t < hold) return 1;
  const r = (t - hold) / release;
  return r >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * r);
}

/** Smooths the corner of a sawtooth so it does not alias (polyBLEP). */
function blep(phase, step) {
  if (phase < step) {
    const t = phase / step;
    return t + t - t * t - 1;
  }
  if (phase > 1 - step) {
    const t = (phase - 1) / step;
    return t * t + t + t + 1;
  }
  return 0;
}

/**
 * A group of players on the same note: bowed strings, or horns and trombones.
 *
 * Every player has their own tuning, vibrato and moment of starting; that is most of what makes a
 * group sound like a group. `force(t)` is how hard they play (0..1). Playing harder is not only
 * louder but also brighter, and for brass (`brass: true`) much brighter.
 */
export function ensemble(bus, o) {
  const random = rng(o.seed);
  const { start, hold, attack, release, gain } = o;
  const count = o.players ?? 7;
  const total = Math.floor((hold + release + 0.08) * SR);
  const f0 = hz(o.note);
  const brass = o.brass ?? false;
  const force = o.force ?? (() => 0.6);
  const players = [];
  for (let i = 0; i < count; i++) {
    const place = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
    const [pl, pr] = panGains((o.pan ?? 0) + place * (o.width ?? 0.3));
    players.push({
      pl,
      pr,
      phase: random(),
      cents: (random() * 2 - 1) * (o.spread ?? 7),
      rate: 4.7 + random() * 1.3,
      depth: (o.vibrato ?? 11) * (0.7 + random() * 0.6),
      turn: random() * TAU,
      late: random() * (o.scatter ?? 0.05),
      wander: random() * TAU,
      step: 0,
      level: 0,
      now: 0,
    });
  }
  const noise = o.bow ?? 0.02;
  const s = [0, 0, 0, 0];
  let g;
  let a1 = 0;
  let a2 = 0;
  let a3 = 0;
  let push = 0;
  let nl = 0;
  let nr = 0;
  const first = Math.round(start * SR);
  const damp = 1.35;
  for (let i = 0; i < total; i++) {
    const t = i / SR;
    if ((i & 31) === 0) {
      const f = force(t);
      let middle = 0;
      for (const p of players) {
        const own = t - p.late;
        p.level = own < 0 ? 0 : envelope(own, attack, hold, release);
        middle += p.level / count;
        const vib = p.depth * clamp((own - 0.25) / 0.7, 0, 1) * Math.sin(TAU * p.rate * t + p.turn);
        const drift = 2.5 * Math.sin(TAU * 0.31 * t + p.wander);
        const scoop = brass ? -28 * Math.exp(-Math.max(0, own) / 0.045) : 0;
        p.step = (f0 * 2 ** ((p.cents + vib + drift + scoop) / 1200)) / SR;
      }
      const open = brass
        ? f0 * (1.2 + 6.5 * (middle * f) ** 1.4)
        : o.cutoff * (0.45 + 0.9 * middle * f);
      g = Math.tan((Math.PI * clamp(open, 60, 12000)) / SR);
      a1 = 1 / (1 + g * (g + damp));
      a2 = g * a1;
      a3 = g * a2;
      push = gain * (0.25 + 0.95 * f);
    }
    let l = 0;
    let r = 0;
    let level = 0;
    for (const p of players) {
      p.phase += p.step;
      if (p.phase >= 1) p.phase -= 1;
      // The loudness is worked out every 32 samples; glide between the values.
      p.now += 0.03 * (p.level - p.now);
      const y = (2 * p.phase - 1 - blep(p.phase, p.step)) * p.now;
      level += p.now;
      l += y * p.pl;
      r += y * p.pr;
    }
    nl += 0.35 * (random() * 2 - 1 - nl);
    nr += 0.35 * (random() * 2 - 1 - nr);
    l += nl * noise * level;
    r += nr * noise * level;
    let v3 = l - s[1];
    let v1 = a1 * s[0] + a2 * v3;
    let v2 = s[1] + a2 * s[0] + a3 * v3;
    s[0] = 2 * v1 - s[0];
    s[1] = 2 * v2 - s[1];
    l = v2;
    v3 = r - s[3];
    v1 = a1 * s[2] + a2 * v3;
    v2 = s[3] + a2 * s[2] + a3 * v3;
    s[2] = 2 * v1 - s[2];
    s[3] = 2 * v2 - s[3];
    r = v2;
    const k = (first + i) % bus.length;
    bus.l[k] += (l * push) / Math.sqrt(count);
    bus.r[k] += (r * push) / Math.sqrt(count);
  }
}

/** Piano: stretched partials that die away at their own speed, two strings a note, a felt hammer. */
export function piano(bus, o) {
  const random = rng(o.seed);
  const f0 = hz(o.note);
  const strength = o.strength ?? 0.6;
  const life = o.decay ?? clamp(7 - (o.note - 36) * 0.075, 1.6, 8);
  const total = Math.floor(life * 2.4 * SR);
  const [pl, pr] = panGains(o.pan ?? 0);
  const first = Math.round(o.start * SR);
  const fadeFrom = total - 0.3 * SR;
  const attack = (0.009 - 0.005 * strength) * SR;
  const stretch = 0.00012 * 2 ** ((o.note - 48) / 14);
  const dark = 0.62 - 0.34 * strength + (o.note - 60) * 0.008;
  for (let n = 1; n <= 18; n++) {
    const f = n * f0 * Math.sqrt(1 + stretch * n * n);
    if (f > 7500) break;
    // The hammer strikes an eighth of the way along the string, so every eighth partial is missing.
    const place = Math.abs(Math.sin((Math.PI * n) / 8)) + 0.05;
    const amp = (o.gain * strength * place * Math.exp(-dark * (n - 1))) / n ** 0.35;
    const tau = life / (1 + 0.38 * (n - 1));
    for (let string = 0; string < 2; string++) {
      const inc = (TAU * f * (1 + (string ? 1 : -1) * (0.0002 + 0.00012 * random()))) / SR;
      // A two-term recurrence is an exact, fast sine.
      const c = 2 * Math.cos(inc);
      const ph = random() * 0.5;
      let y1 = Math.sin(ph - inc);
      let y2 = Math.sin(ph - 2 * inc);
      const quick = Math.exp(-1 / (tau * 0.22 * SR));
      const slow = Math.exp(-1 / (tau * SR));
      let e1 = amp * 0.65;
      let e2 = amp * 0.35;
      const wl = pl * (string ? 0.8 : 1);
      const wr = pr * (string ? 1 : 0.8);
      for (let i = 0; i < total; i++) {
        const y = c * y1 - y2;
        y2 = y1;
        y1 = y;
        let v = y * (e1 + e2);
        e1 *= quick;
        e2 *= slow;
        if (i < attack) v *= 0.5 - 0.5 * Math.cos((Math.PI * i) / attack);
        else if (i > fadeFrom) v *= (total - i) / (total - fadeFrom);
        const k = (first + i) % bus.length;
        bus.l[k] += v * wl;
        bus.r[k] += v * wr;
      }
    }
  }
  let low = 0;
  const thud = Math.floor(0.06 * SR);
  for (let i = 0; i < thud; i++) {
    low += 0.035 * (random() * 2 - 1 - low);
    const v = low * o.gain * strength * 0.9 * Math.sin((Math.PI * i) / thud) ** 2;
    const k = (first + i) % bus.length;
    bus.l[k] += v * pl;
    bus.r[k] += v * pr;
  }
}

// How a kettledrum rings: pitch against the main note, strength, seconds to die away.
const KETTLE = [
  [1, 1, 1.25],
  [1.504, 0.62, 0.95],
  [1.742, 0.18, 0.35],
  [2, 0.36, 0.75],
  [2.245, 0.12, 0.3],
  [2.494, 0.2, 0.5],
  [2.98, 0.08, 0.3],
];

/** One stroke on a kettledrum. Harder strokes bring out the upper modes and the stick. */
export function timpano(bus, o) {
  const random = rng(o.seed);
  const f0 = hz(o.note);
  const v0 = o.strength;
  const first = Math.round(o.start * SR);
  const [pl, pr] = panGains(o.pan ?? 0);
  const total = Math.floor(5 * SR);
  KETTLE.forEach(([ratio, level, seconds], m) => {
    let phase = random() * 0.4;
    const amp = o.gain * v0 * level * (m === 0 ? 1 : 0.45 + 0.75 * v0);
    for (let i = 0; i < total; i++) {
      const t = i / SR;
      phase += (TAU * f0 * ratio * (1 + 0.012 * Math.exp(-t / 0.04))) / SR;
      const e = Math.min(1, t / 0.004) * Math.exp(-t / seconds) * Math.min(1, (total - i) / 4000);
      const v = Math.sin(phase) * e * amp;
      const k = (first + i) % bus.length;
      bus.l[k] += v * pl;
      bus.r[k] += v * pr;
    }
  });
  let n1 = 0;
  let n2 = 0;
  for (let i = 0; i < 0.12 * SR; i++) {
    n1 += 0.13 * (random() * 2 - 1 - n1);
    n2 += 0.13 * (n1 - n2);
    const v = n2 * o.gain * v0 * v0 * 1.6 * Math.exp(-i / (0.018 * SR)) * Math.min(1, i / 60);
    const k = (first + i) % bus.length;
    bus.l[k] += v * pl;
    bus.r[k] += v * pr;
  }
}

/** A roll: quick alternating strokes that follow `force(0..1)` from beginning to end. */
export function roll(bus, o) {
  const random = rng(o.seed);
  const every = 0.075;
  const count = Math.floor(o.length / every);
  for (let i = 0; i < count; i++) {
    timpano(bus, {
      seed: o.seed * 100 + i,
      note: o.note,
      start: o.start + i * every + random() * 0.012,
      gain: o.gain * 0.42,
      strength: o.force(i / count) * (0.8 + 0.2 * random()),
      pan: o.pan,
    });
  }
}

/** Standard second-order filters (Audio EQ Cookbook), run around the loop. */
export function eq(bus, bands) {
  for (const { type, f, gain = 0, q = 0.707 } of bands) {
    const A = 10 ** (gain / 40);
    const w = (TAU * f) / SR;
    const cw = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    let c;
    if (type === 'highpass') c = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + al, -2 * cw, 1 - al];
    else if (type === 'lowpass') c = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + al, -2 * cw, 1 - al];
    else if (type === 'peak')
      c = [1 + al * A, -2 * cw, 1 - al * A, 1 + al / A, -2 * cw, 1 - al / A];
    else {
      const sign = type === 'lowshelf' ? 1 : -1;
      const sq = 2 * Math.sqrt(A) * al;
      c = [
        A * (A + 1 - sign * (A - 1) * cw + sq),
        sign * 2 * A * (A - 1 - sign * (A + 1) * cw),
        A * (A + 1 - sign * (A - 1) * cw - sq),
        A + 1 + sign * (A - 1) * cw + sq,
        -sign * 2 * (A - 1 + sign * (A + 1) * cw),
        A + 1 + sign * (A - 1) * cw - sq,
      ];
    }
    const [b0, b1, b2, , a1, a2] = c.map((v) => v / c[3]);
    for (const x of [bus.l, bus.r]) {
      let z1 = 0;
      let z2 = 0;
      const n = x.length;
      const step = (v) => {
        const y = b0 * v + z1;
        z1 = b1 * v - a1 * y + z2;
        z2 = b2 * v - a2 * y;
        return y;
      };
      for (let i = n - SR; i < n; i++) step(x[i]);
      for (let i = 0; i < n; i++) x[i] = step(x[i]);
    }
  }
  return bus;
}

/**
 * Large-room reverb: 16 delay lines that feed each other (a Hadamard feedback network), each a
 * little duller every trip. A few lines drift slowly so the tail does not ring like metal.
 */
export function reverb(input, { seconds, size = 1, damping, lowCut = 140, preDelay = 0.03, seed }) {
  const random = rng(seed);
  const n = input.length;
  const out = new Bus(n);
  const lines = 16;
  const base = [
    1433, 1601, 1867, 2053, 2251, 2399, 2617, 2797, 3089, 3323, 3571, 3797, 4073, 4327, 4603, 4909,
  ];
  const len = base.map((v) => Math.round(v * size));
  const buffers = len.map((v) => new Float64Array(v + 64));
  const gains = len.map((v) => 10 ** ((-3 * v) / (SR * seconds)));
  const low = new Float64Array(lines);
  const drift = len.map((_, i) => ({
    turns: 40 + Math.floor(random() * 60),
    phase: random() * TAU,
    depth: i % 2 ? 7 : 0,
  }));
  const offset = new Float64Array(lines);
  const pre = Math.round(preDelay * SR);
  // Input smearing: short all-pass filters, different on each side.
  const makeSmear = (sizes) => sizes.map((v) => ({ b: new Float64Array(v), p: 0 }));
  const smear = [makeSmear([229, 353, 557, 811]), makeSmear([241, 379, 523, 853])];
  const diffuse = (x, chain) => {
    let v = x;
    for (const s of chain) {
      const held = s.b[s.p];
      const w = v + held * 0.62;
      s.b[s.p] = w;
      if (++s.p === s.b.length) s.p = 0;
      v = held - w * 0.62;
    }
    return v;
  };
  const cut = 1 - Math.exp((-TAU * lowCut) / SR);
  let hl = 0;
  let hr = 0;
  const v = new Float64Array(lines);
  for (let lap = 0; lap < 2; lap++) {
    for (let i = 0; i < n; i++) {
      const at = (i - pre + n) % n;
      hl += cut * (input.l[at] - hl);
      hr += cut * (input.r[at] - hr);
      const xl = diffuse(input.l[at] - hl, smear[0]);
      const xr = diffuse(input.r[at] - hr, smear[1]);
      if ((i & 15) === 0) {
        for (let j = 1; j < lines; j += 2) {
          const m = drift[j];
          offset[j] = m.depth * (1 + Math.sin((TAU * m.turns * i) / n + m.phase));
        }
      }
      let l = 0;
      let r = 0;
      const now = lap * n + i;
      for (let j = 0; j < lines; j++) {
        const b = buffers[j];
        const size0 = b.length;
        const back = len[j] + offset[j];
        const whole = Math.floor(back);
        const part = back - whole;
        const p = (((now - whole) % size0) + size0) % size0;
        const q = p === 0 ? size0 - 1 : p - 1;
        const y = b[p] * (1 - part) + b[q] * part;
        low[j] += damping * (y - low[j]);
        v[j] = low[j] * gains[j];
        if (j % 2) r += j % 4 === 1 ? y : -y;
        else l += j % 4 === 0 ? y : -y;
      }
      for (let h = 1; h < lines; h *= 2) {
        for (let j = 0; j < lines; j += h * 2) {
          for (let k = j; k < j + h; k++) {
            const a = v[k];
            const b = v[k + h];
            v[k] = a + b;
            v[k + h] = a - b;
          }
        }
      }
      for (let j = 0; j < lines; j++) {
        buffers[j][now % buffers[j].length] = v[j] * 0.25 + (j % 2 ? xr : xl) * 0.3;
      }
      if (lap === 1) {
        out.l[i] = l * 0.35;
        out.r[i] = r * 0.35;
      }
    }
  }
  return out;
}

/** Gentle level control: turns loud passages down by `ratio` above `threshold` (dB). */
export function compress(bus, { threshold, ratio, attack, release }) {
  const n = bus.length;
  const up = 1 - Math.exp(-1 / (attack * SR));
  const down = 1 - Math.exp(-1 / (release * SR));
  let level = 0;
  for (let i = -4 * SR; i < n; i++) {
    const k = (i + n) % n;
    const p = (bus.l[k] ** 2 + bus.r[k] ** 2) / 2;
    level += (p > level ? up : down) * (p - level);
    if (i < 0) continue;
    const over = 10 * Math.log10(level + 1e-12) - threshold;
    if (over > 0) {
      const g = db(-over * (1 - 1 / ratio));
      bus.l[k] *= g;
      bus.r[k] *= g;
    }
  }
  return bus;
}

/** Look-ahead peak limiter that works around the loop, so its gain has no seam either. */
export function limit(left, right, ceiling) {
  const n = left.length;
  const half = Math.round(0.004 * SR);
  const need = new Float64Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    need[i] = p > ceiling ? ceiling / p : 1;
    if (p > ceiling) any = true;
  }
  if (!any) return 1;
  // Smallest gain within the window, then a triangular average of it.
  const least = new Float64Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    if (need[i] === 1) continue;
    for (let k = i - 2 * half; k <= i + 2 * half; k++) {
      const at = (k + n) % n;
      if (need[i] < least[at]) least[at] = need[i];
    }
  }
  const average = (x) => {
    const y = new Float64Array(n);
    const w = 2 * half + 1;
    let sum = 0;
    for (let k = -half; k <= half; k++) sum += x[(k + n) % n];
    for (let i = 0; i < n; i++) {
      y[i] = sum / w;
      sum += x[(i + half + 1) % n] - x[(i - half + n) % n];
    }
    return y;
  };
  const g = average(average(least));
  let lowest = 1;
  for (let i = 0; i < n; i++) {
    left[i] *= g[i];
    right[i] *= g[i];
    if (g[i] < lowest) lowest = g[i];
  }
  return lowest;
}
