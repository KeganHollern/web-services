// What can be measured about a short sound: `node scripts/sounds/measure.mjs [files or folders]`.
// Without arguments it measures all sound effects of the game.
import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { SR, decode, filter, highpass, highshelf, spectrum } from './dsp.mjs';

const dB = (p) => 10 * Math.log10(p + 1e-12);
const EDGES = [20, 60, 120, 250, 500, 1000, 2000, 4000, 8000, 20000];

/** The ear hears deep and very high tones less. The filters of the broadcast loudness standard. */
const asHeard = (x) => filter(x, highshelf(1500, 4), highpass(38, 0.5));

/** The loudest moment, averaged over `window` seconds, in LUFS. */
export function loudest(sound, window) {
  const n = sound.l.length;
  const w = Math.round(window * SR);
  const [l, r] = [asHeard(sound.l), asHeard(sound.r)];
  let sum = 0;
  let most = 0;
  for (let i = 0; i < n; i++) {
    sum += l[i] ** 2 + r[i] ** 2;
    if (i >= w) sum -= l[i - w] ** 2 + r[i - w] ** 2;
    most = Math.max(most, sum);
  }
  return -0.691 + dB(most / w);
}

export function measure(sound) {
  const n = sound.l.length;
  let top = 0;
  let at = 0;
  for (const x of [sound.l, sound.r]) {
    for (let i = 0; i < n; i++) {
      if (Math.abs(x[i]) > top) [top, at] = [Math.abs(x[i]), i];
    }
  }
  // Level every millisecond, as the loudest of the last 5 ms.
  const level = [];
  const hop = SR / 1000;
  for (let i = 0; i < n; i += hop) {
    let p = 0;
    for (let k = Math.max(0, i - 4 * hop); k < Math.min(n, i + hop); k++) {
      p = Math.max(p, Math.abs(sound.l[k]), Math.abs(sound.r[k]));
    }
    level.push(dB(p * p));
  }
  const most = Math.max(...level);
  const peakAt = level.indexOf(most);
  const falls = (d) => {
    for (let i = level.length - 1; i > peakAt; i--) if (level[i] > most - d) return i + 1 - peakAt;
    return 0;
  };
  const size = 2 ** Math.ceil(Math.log2(Math.max(n, 2048)));
  const right = spectrum(sound.r, size);
  const power = spectrum(sound.l, size).map((v, i) => v + right[i]);
  const bands = EDGES.slice(1).map(() => 0);
  let total = 0;
  let centre = 0;
  for (let i = 1; i < power.length; i++) {
    const f = (i * SR) / size;
    const band = EDGES.findIndex((e, k) => f >= e && f < EDGES[k + 1]);
    if (band < 0 || band >= bands.length) continue;
    bands[band] += power[i];
    total += power[i];
    centre += power[i] * Math.log2(f);
  }
  return {
    seconds: n / SR,
    peak: dB(top * top),
    attack: (at / SR) * 1000,
    lufs400: loudest(sound, 0.4),
    lufs50: loudest(sound, 0.05),
    fall20: falls(20),
    fall40: falls(40),
    centre: 2 ** (centre / total),
    bands: bands.map((b) => (100 * b) / total),
    first: Math.max(Math.abs(sound.l[0]), Math.abs(sound.r[0])),
    last: Math.max(Math.abs(sound.l[n - 1]), Math.abs(sound.r[n - 1])),
  };
}

export function describe(name, sound, bytes) {
  const m = measure(sound);
  return [
    name.padEnd(22),
    `${m.seconds.toFixed(2)}s`,
    `peak ${m.peak.toFixed(1)}`.padStart(11),
    `at ${m.attack.toFixed(0)}ms`.padStart(8),
    `loud ${m.lufs400.toFixed(1)}`.padStart(11),
    `/50ms ${m.lufs50.toFixed(1)}`.padStart(12),
    `-20dB ${m.fall20}ms`.padStart(12),
    `-40dB ${m.fall40}ms`.padStart(12),
    `centre ${m.centre.toFixed(0)}`.padStart(11),
    `| ${m.bands.map((b) => b.toFixed(0).padStart(3)).join('')} |`,
    `first ${m.first.toFixed(4)} last ${m.last.toFixed(4)}`,
    bytes === undefined ? '' : `${(bytes / 1000).toFixed(1)} kB`,
  ].join(' ');
}

const SOUNDS = fileURLToPath(new URL('../../src/content/sounds/', import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const given = process.argv.slice(2);
  const files = (given.length ? given : [join(SOUNDS, 'battle'), join(SOUNDS, 'interface')])
    .flatMap((p) => (statSync(p).isDirectory() ? readdirSync(p).map((f) => join(p, f)) : [p]))
    .filter((f) => /\.(ogg|oga|wav|flac)$/.test(f));
  console.log(`Shares of the energy in % between ${EDGES.join(', ')} Hz`);
  let total = 0;
  for (const file of files) {
    const bytes = statSync(file).size;
    total += bytes;
    console.log(describe(basename(file), decode(file), bytes));
  }
  console.log(`${files.length} files, ${(total / 1000).toFixed(0)} kB`);
}
