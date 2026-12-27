// The tools the sound effects are made with: noise, filters, ringing metal, rooms, recordings.
//
// A sound is a pair of arrays, { l, r }, 48,000 samples a second. Everything that looks random
// comes from a seed, so the same recipe always gives the same samples.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const SR = 48000;
const TAU = Math.PI * 2;

export const db = (d) => 10 ** (d / 20);
const samples = (seconds) => Math.round(seconds * SR);

/** Seeded random numbers in [0, 1) (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const silence = (seconds) => ({
  l: new Float64Array(samples(seconds)),
  r: new Float64Array(samples(seconds)),
});

const eachSide = (sound, f) => ({ l: f(sound.l), r: f(sound.r) });

/** Adds `x` (mono or stereo) into `sound`, `at` seconds from the start. */
export function add(sound, x, gain = 1, at = 0) {
  const from = samples(at);
  const left = x.l ?? x;
  const right = x.r ?? x;
  const n = Math.min(left.length, sound.l.length - from);
  for (let i = 0; i < n; i++) {
    sound.l[from + i] += left[i] * gain;
    sound.r[from + i] += right[i] * gain;
  }
  return sound;
}

/** Changes the level over time; `gain` gets the time in seconds. */
export function shape(x, gain) {
  if (x.l) return eachSide(x, (side) => shape(side, gain));
  return x.map((v, i) => v * gain(i / SR));
}

/** Rises in `attack` seconds, then loses 60 dB in `t60` seconds. */
export const decay = (attack, t60) => (t) =>
  (t < attack ? 0.5 - 0.5 * Math.cos((Math.PI * t) / attack) : 1) * 10 ** ((-3 * t) / t60);

export function noise(seconds, seed) {
  const random = rng(seed);
  return new Float64Array(samples(seconds)).map(
    () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(TAU * random()) * 0.35,
  );
}

// --- Filters --------------------------------------------------------------------------------

function coefficients({ type, f, gain = 0, q = Math.SQRT1_2 }) {
  const A = 10 ** (gain / 40);
  const w = (TAU * Math.min(f, SR * 0.49)) / SR;
  const c = Math.cos(w);
  const al = Math.sin(w) / (2 * q);
  if (type === 'highpass') return [(1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al];
  if (type === 'lowpass') return [(1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al];
  if (type === 'bandpass') return [al, 0, -al, 1 + al, -2 * c, 1 - al];
  if (type === 'peak') return [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
  // What is left is the high shelf.
  const sq = 2 * Math.sqrt(A) * al;
  return [
    A * (A + 1 + (A - 1) * c + sq),
    -2 * A * (A - 1 + (A + 1) * c),
    A * (A + 1 + (A - 1) * c - sq),
    A + 1 - (A - 1) * c + sq,
    2 * (A - 1 - (A + 1) * c),
    A + 1 - (A - 1) * c - sq,
  ];
}

/** Runs filters one after another (Audio EQ Cookbook). */
export function filter(x, ...bands) {
  if (x.l) return eachSide(x, (side) => filter(side, ...bands));
  const y = Float64Array.from(x);
  for (const band of bands) {
    const [b0, b1, b2, a0, a1, a2] = coefficients(band);
    let z1 = 0;
    let z2 = 0;
    for (let i = 0; i < y.length; i++) {
      const v = y[i];
      const out = (b0 * v + z1) / a0;
      z1 = b1 * v - a1 * out + z2;
      z2 = b2 * v - a2 * out;
      y[i] = out;
    }
  }
  return y;
}

export const highpass = (f, q) => ({ type: 'highpass', f, q });
export const lowpass = (f, q) => ({ type: 'lowpass', f, q });
export const bandpass = (f, q) => ({ type: 'bandpass', f, q });
export const peak = (f, gain, q) => ({ type: 'peak', f, gain, q });
export const highshelf = (f, gain) => ({ type: 'highshelf', f, gain });

/** A filter whose frequency moves: `f(t)` in Hz. `type` is 'lowpass' or 'bandpass'. */
export function sweep(x, type, f, q = Math.SQRT1_2) {
  if (x.l) return eachSide(x, (side) => sweep(side, type, f, q));
  const y = new Float64Array(x.length);
  let s1 = 0;
  let s2 = 0;
  let g = 0;
  for (let i = 0; i < x.length; i++) {
    if ((i & 15) === 0) g = Math.tan((Math.PI * Math.min(f(i / SR), SR * 0.45)) / SR);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k));
    const v1 = a1 * (s1 + g * (x[i] - s2));
    const v2 = s2 + g * v1;
    s1 = 2 * v1 - s1;
    s2 = 2 * v2 - s2;
    y[i] = type === 'lowpass' ? v2 : v1 * k;
  }
  return y;
}

/** Soft overload. Thickens a sound and rounds off its peaks. */
export function drive(x, amount) {
  if (x.l) return eachSide(x, (side) => drive(side, amount));
  const g = Math.tanh(amount);
  return x.map((v) => Math.tanh(v * amount) / g);
}

// --- Convolution ----------------------------------------------------------------------------

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const step = ((inverse ? 1 : -1) * TAU) / size;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(step * k);
      const s = Math.sin(step * k);
      for (let i = k; i < n; i += size) {
        const j = i + half;
        const a = re[j] * c - im[j] * s;
        const b = re[j] * s + im[j] * c;
        re[j] = re[i] - a;
        im[j] = im[i] - b;
        re[i] += a;
        im[i] += b;
      }
    }
  }
}

/** Power of each frequency up to half the sample rate, from a window around one moment. */
export function spectrum(x, size = 4096) {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < Math.min(size, x.length); i++) re[i] = x[i];
  fft(re, im, false);
  return Float64Array.from({ length: size / 2 }, (_, i) => (re[i] ** 2 + im[i] ** 2) / size);
}

/** Plays `x` through `response`: a room, a hall, or a piece of metal. */
function convolve(x, response) {
  if (x.l || response.l) {
    return {
      l: convolve(x.l ?? x, response.l ?? response),
      r: convolve(x.r ?? x, response.r ?? response),
    };
  }
  const length = x.length + response.length - 1;
  const n = 2 ** Math.ceil(Math.log2(length));
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(x);
  im.set(response);
  fft(re, im, false);
  // Both signals went through one transform, one as the real part and one as the imaginary.
  const yr = new Float64Array(n);
  const yi = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (n - i) % n;
    const ar = (re[i] + re[j]) / 2;
    const ai = (im[i] - im[j]) / 2;
    const br = (im[i] + im[j]) / 2;
    const bi = (re[j] - re[i]) / 2;
    yr[i] = ar * br - ai * bi;
    yi[i] = ar * bi + ai * br;
  }
  fft(yr, yi, true);
  return yr.subarray(0, length).map((v) => v / n);
}

/**
 * How a room answers a clap: a few first echoes, then dense ones that die away, the high ones
 * sooner. `t60` lists [Hz, seconds to lose 60 dB]. Left and right differ, which is what makes a
 * room sound wide. The result has a total energy of 1, so a send level means the same everywhere.
 */
export function room({ t60, first, echoes, build = 0.004, seed }) {
  const longest = Math.max(...t60.map(([, s]) => s));
  const side = (offset) => {
    const random = rng(seed + offset);
    const x = new Float64Array(samples(longest * 1.1));
    t60.forEach(([f, seconds], band) => {
      const white = noise(longest * 1.1, seed * 7 + offset * 100 + band);
      const part = filter(white, bandpass(f, 1), bandpass(f, 1));
      for (let i = 0; i < x.length; i++) {
        const t = i / SR - first;
        if (t > 0) x[i] += part[i] * Math.min(1, t / build) * 10 ** ((-3 * t) / seconds);
      }
    });
    let energy = 0;
    for (const v of x) energy += v * v;
    const echo = Math.sqrt(energy) * 0.35;
    for (let k = 0; k < echoes; k++) {
      const t = first * (1 + k * 0.7 + random() * 0.6);
      x[samples(t)] += echo * 0.8 ** k * (random() < 0.5 ? -1 : 1);
    }
    return x;
  };
  const answer = { l: side(1), r: side(2) };
  let energy = 0;
  for (const x of [answer.l, answer.r]) for (const v of x) energy += v * v;
  return shape(answer, () => Math.SQRT2 / Math.sqrt(energy));
}

/** Adds the sound of a room around `x`, `seconds` long. */
export function inRoom(x, answer, { dry = 1, wet, seconds }) {
  const out = silence(seconds);
  add(out, x, dry);
  return add(out, convolve(x, answer), wet);
}

// --- Sources --------------------------------------------------------------------------------

/**
 * Something hard being struck: every mode is [Hz, strength, seconds to lose 60 dB]. `contact` is
 * how long the hammer touches it. A soft, slow touch leaves the high modes silent, as in reality.
 */
export function strike(seconds, modes, { contact, seed = 1 }) {
  const random = rng(seed);
  const out = new Float64Array(samples(seconds));
  for (const [f, strength, t60] of modes) {
    const c = f * contact;
    // Spectrum of a raised-cosine push that lasts `contact` seconds.
    const soft =
      c === 0 || Math.abs(c - 1) < 1e-6
        ? 1 / (1 + (c ? 1 : 0))
        : Math.abs(Math.sin(Math.PI * c) / (Math.PI * c * (1 - c * c)));
    const level = strength * soft;
    const w = (TAU * f) / SR;
    const k = 10 ** (-3 / (t60 * SR));
    const phase = random() * 0.3;
    for (let i = 0, e = level; i < out.length && e > 1e-7; i++, e *= k) {
      out[i] += e * Math.sin(w * i + phase);
    }
  }
  const rise = Math.max(2, samples(contact / 2));
  for (let i = 0; i < rise; i++) out[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / rise);
  return out;
}

/** The pressure wave of a blast (Friedlander's formula): a jump, then a longer, weaker suction. */
export function blast(seconds, positive, rise = 0.00015) {
  return new Float64Array(samples(seconds)).map((_, i) => {
    const t = i / SR;
    if (t < rise) return 0.5 - 0.5 * Math.cos((Math.PI * t) / rise);
    const u = (t - rise) / positive;
    return (1 - u) * Math.exp(-u);
  });
}

/** Sparks: single clicks at random moments, `rate(t)` of them a second. */
export function sparks(seconds, rate, seed) {
  const random = rng(seed);
  return new Float64Array(samples(seconds)).map((_, i) =>
    random() < rate(i / SR) / SR ? (random() * 2 - 1) * (0.3 + 0.7 * random()) : 0,
  );
}

/** Plays `x` at another speed (0.5: twice as long, an octave lower). */
export function speed(x, rate) {
  if (x.l) return eachSide(x, (side) => speed(side, rate));
  const reach = 16;
  const cut = Math.min(1, 1 / rate);
  return new Float64Array(Math.floor(x.length / rate)).map((_, i) => {
    const at = i * rate;
    const k0 = Math.floor(at);
    let sum = 0;
    for (let k = k0 - reach + 1; k <= k0 + reach; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = at - k;
      const s = d === 0 ? cut : Math.sin(Math.PI * d * cut) / (Math.PI * d);
      sum += x[k] * s * (0.5 + 0.5 * Math.cos((Math.PI * d) / reach));
    }
    return sum;
  });
}

// --- Files ----------------------------------------------------------------------------------

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Runs ffmpeg on bytes and returns { out, log }. Throws if it fails. */
export function ffmpeg(args, input) {
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args], {
    input,
    maxBuffer: 1 << 30,
  });
  if (run.status !== 0) throw new Error(run.stderr?.toString() || String(run.error));
  return { out: run.stdout, log: run.stderr.toString() };
}

/** Reads any audio file, or a part of it ([from, to] in seconds). */
export function decode(path, [from, to] = []) {
  const part = from === undefined ? [] : ['-ss', `${from}`, '-to', `${to}`];
  const { out } = ffmpeg(['-i', path, ...part, '-ac', '2', '-ar', `${SR}`, '-f', 'f32le', '-']);
  const n = Math.floor(out.length / 8);
  const sound = { l: new Float64Array(n), r: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    sound.l[i] = out.readFloatLE(i * 8);
    sound.r[i] = out.readFloatLE(i * 8 + 4);
  }
  return sound;
}

export const middle = ({ l, r }) => l.map((v, i) => (v + r[i]) / 2);

export function interleave({ l, r }) {
  const bytes = Buffer.allocUnsafe(l.length * 8);
  for (let i = 0; i < l.length; i++) {
    bytes.writeFloatLE(l[i], i * 8);
    bytes.writeFloatLE(r[i], i * 8 + 4);
  }
  return bytes;
}
