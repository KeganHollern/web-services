// Makes the tracks for tension, war, battle and victory:
//   node scripts/music/war-music.mjs <folder of originals> [part of a file name]
//
// They play once and end, so each piece starts and stops where the music itself does, or fades in
// a quiet passage. The originals are not in this repo: src/content/music/*/README.md says where
// they are from, and the script stops if a file is not exactly the one that was checked.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { decode, ffmpeg, interleave, loudness, sha256 } from './finish.mjs';
import { LEAD, TAIL, seamless } from './ogg-opus.mjs';
import { SR, clamp, db, limit } from './dsp.mjs';
import * as battle from './battle.mjs';
import * as tension from './tension.mjs';
import * as war from './war.mjs';

const CC0 = 'CC0 1.0 https://creativecommons.org/publicdomain/zero/1.0/';
const CC_BY = 'CC BY 4.0 https://creativecommons.org/licenses/by/4.0/';
const PUBLIC_DOMAIN = 'Public domain, work of the United States government';
const OWN = 'Own work, no outside licence';
const US = 'Made in code for this game';

const LUFS = { tension: -20, war: -18, battle: -17, victory: -18 };
const CEILING_DB = -2.6; // the encoder can add up to a decibel

// `parts` (seconds) are the pieces of the original that are used, joined by a fade of `join`. `in`
// and `out` are the fades at both ends. `length` cuts the silence after a piece made in code.
// `even` above 1 brings quiet and loud passages closer together, slowly, like a hand on the
// volume: the quietest bars of a concert would drown in the game's sounds.
const TRACKS = [
  {
    path: 'tension/mozart-dissonance',
    file: 'cc0/mozart465-1.m4a',
    sha256: 'ed656e7fed84ff2b6dfac8f0c115d381af88ff14914fd085b44f2445233f257e',
    title: 'Mozart: String Quartet No. 19 "Dissonance", introduction',
    artist: 'Musopen String Quartet',
    license: CC0,
    parts: [[0, 114.6]],
    out: 0.8,
    even: 1.5,
  },
  {
    path: 'tension/beethoven-malinconia',
    file: 'cc0/beethoven18-6-4.m4a',
    sha256: '90b105f501331b4e780812dac436c72fb363145ac341c066bec142c5dc39c42b',
    title: 'Beethoven: String Quartet Op. 18 No. 6, "La Malinconia"',
    artist: 'Musopen String Quartet',
    license: CC0,
    // The file holds two false starts and people talking before the real one, at 37.5 seconds.
    parts: [[37.3, 158.1]],
    out: 0.5,
    even: 1.8,
  },
  { path: 'tension/on-expiry', piece: tension, title: 'On Expiry', length: 111.5, out: 2 },
  {
    path: 'war/brahms-1',
    file: 'cc0/brahms1-1.m4a',
    sha256: '9db8033400197f163a5b270cd7bfbe0d071147787efbc2d59f044eea548d8822',
    title: 'Brahms: Symphony No. 1, introduction',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[0.2, 171.9]],
    out: 1.5,
    even: 1.7,
  },
  {
    path: 'war/bohme-sextet',
    file: 'marine/bohme3.opus',
    sha256: '58034259445e09e8304b9eb81523194146d67e11a6fd94fa0ce5c847048e67f0',
    title: 'Böhme: Brass Sextet in E flat minor, third movement',
    artist: 'United States Marine Band',
    license: PUBLIC_DOMAIN,
    parts: [[1.9, 145.98]], // to the end of the first half, before a single horn leads on
    out: 0.5,
    even: 1.4,
  },
  { path: 'war/closed-lanes', piece: war, title: 'Behind Closed Lanes', length: 133, out: 2 },
  {
    path: 'battle/eclipse-legion',
    file: 'other/eclipse_legion.flac',
    sha256: '6af27cb67ceb6f2e8f92a97af247801490f754355a3328224aed291e3e21e0ef',
    title: 'Eclipse Legion',
    artist: 'Vitalezzz',
    license: CC0,
    parts: [
      [0, 84],
      [208.8, 228.6], // the same music 126 seconds later, where it goes on to the ending
    ],
    join: 1.2,
    alike: true,
    out: 1,
  },
  {
    path: 'battle/the-descent',
    file: 'other/The Descent.mp3',
    sha256: 'f097d51700b970efffc62499473ea3a31e09aad4172e787978bc9c2a644d53a2',
    title: 'The Descent',
    artist: 'Kevin MacLeod',
    license: CC_BY,
    parts: [[0, 116.3]],
    out: 6.5, // through the quieter bars before the music comes back in full
  },
  {
    path: 'battle/brahms-4',
    file: 'cc0/brahms4-4.m4a',
    sha256: '04d1becb3273599040f83ff63f5d2d1e1f34f5127b8d7cd444ffd195958ad5dc',
    title: 'Brahms: Symphony No. 4, fourth movement',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[364.9, 454]],
    out: 2.4,
  },
  { path: 'battle/ardavan', piece: battle, title: 'Ardavan', length: 100, out: 2.5 },
  {
    path: 'battle/mendelssohn-3',
    file: 'cc0/mendelssohn3-4.m4a',
    sha256: '7f94fdc58bfce73cf5ea7a5991c7ea7629c108975739cf68200c8621cbee6ced',
    title: 'Mendelssohn: Symphony No. 3 "Scottish", fourth movement',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[3.15, 187.6]],
    out: 1.8,
    even: 1.4,
  },
  {
    path: 'victory/mendelssohn-3-close',
    file: 'cc0/mendelssohn3-4.m4a',
    sha256: '7f94fdc58bfce73cf5ea7a5991c7ea7629c108975739cf68200c8621cbee6ced',
    title: 'Mendelssohn: Symphony No. 3 "Scottish", close',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[503.85, 682]],
    out: 0.6,
    even: 1.2,
  },
  {
    path: 'victory/suk-meditation',
    file: 'cc0/suk-meditation.m4a',
    sha256: 'a320b44041e8ed70645264822cfec6638b5dcaf29e909919329f037b11108f07',
    title: 'Suk: Meditation on the Old Czech Hymn "Saint Wenceslas"',
    artist: 'Musopen String Quartet',
    license: CC0,
    parts: [[208.72, 404.6]], // from the long held low note before the last climax
    in: 0.25,
    out: 0.8,
    even: 1.5,
  },
];

const RATE = '88k'; // comes out at about 90, and keeps all of them together under 20 MB

/** Cuts the parts out of the original and joins them. */
function cut({ left, right }, { parts, join: seconds = 0, alike }) {
  const fade = Math.round(seconds * SR);
  const power = alike ? 1 : 0.5;
  const from = parts.map(([a]) => Math.round(a * SR));
  const size = parts.map(([a, b]) => Math.round((b - a) * SR));
  const total = size.reduce((a, b) => a + b) - fade * (parts.length - 1);
  return [left, right].map((x) => {
    const out = new Float64Array(total);
    let at = 0;
    parts.forEach((_, p) => {
      for (let i = 0; i < size[p]; i++) {
        let g = 1;
        if (p > 0 && i < fade) g = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
        const rest = size[p] - i;
        if (p < parts.length - 1 && rest <= fade) {
          g = 0.5 - 0.5 * Math.cos((Math.PI * rest) / fade);
        }
        out[at + i] += (x[from[p] + i] ?? 0) * g ** power;
      }
      at += size[p] - fade;
    });
    return out;
  });
}

/** Turns quiet passages up and loud ones down, over several seconds and never by more than 9 dB. */
function evenOut(left, right, ratio) {
  const block = SR / 10;
  const count = Math.ceil(left.length / block);
  const smooth = (x, reach) =>
    x.map((_, i) => {
      let sum = 0;
      let weight = 0;
      for (let k = -reach; k <= reach; k++) {
        const w = 0.5 + 0.5 * Math.cos((Math.PI * k) / (reach + 1));
        sum += w * x[clamp(i + k, 0, x.length - 1)];
        weight += w;
      }
      return sum / weight;
    });
  const powers = Array.from({ length: count }, (_, b) => {
    let sum = 0;
    const end = Math.min(left.length, (b + 1) * block);
    for (let i = b * block; i < end; i++) sum += left[i] ** 2 + right[i] ** 2;
    return sum / (2 * block);
  });
  const levels = smooth(powers, 25).map((p) => 10 * Math.log10(p + 1e-9));
  const heard = levels.filter((l) => l > -60);
  const middle = heard.reduce((a, b) => a + b) / heard.length;
  const gains = smooth(
    levels.map((l) => clamp((middle - Math.max(l, middle - 25)) * (1 - 1 / ratio), -9, 9)),
    12,
  );
  for (let i = 0; i < left.length; i++) {
    const x = clamp(i / block - 0.5, 0, count - 1);
    const b = Math.floor(x);
    const g = db(gains[b] + (gains[Math.min(b + 1, count - 1)] - gains[b]) * (x - b));
    left[i] *= g;
    right[i] *= g;
  }
}

function fades(left, right, { in: into = 0.015, out }) {
  const n = left.length;
  const start = Math.round(into * SR);
  const end = Math.round(out * SR);
  for (const x of [left, right]) {
    for (let i = 0; i < start; i++) x[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / start);
    for (let i = 0; i < end; i++) x[n - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / end);
  }
}

function level(left, right, target) {
  let limited = 1;
  for (let pass = 0; pass < 3; pass++) {
    const g = db(target - loudness(left, right).lufs);
    for (let i = 0; i < left.length; i++) {
      left[i] *= g;
      right[i] *= g;
    }
    limited = Math.min(limited, limit(left, right, db(CEILING_DB)));
  }
  return 20 * Math.log10(limited);
}

function encode(left, right, tags, path) {
  const n = left.length;
  const [l, r] = [left, right].map((x) => {
    const y = new Float64Array(LEAD + n + TAIL); // silence before and after, for the codec
    y.set(x, LEAD);
    return y;
  });
  const { out } = ffmpeg(
    [
      ...['-f', 'f32le', '-ar', `${SR}`, '-ac', '2', '-i', '-'],
      ...['-c:a', 'libopus', '-b:a', RATE, '-vbr', 'constrained', '-application', 'audio'],
      ...['-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-f', 'ogg', '-'],
    ],
    interleave(l, r),
  );
  writeFileSync(path, seamless(out, n, tags));
}

const [folder, only = ''] = process.argv.slice(2);
if (!folder) throw new Error('Give the folder that holds the original downloads.');
for (const track of TRACKS.filter((t) => t.path.includes(only))) {
  const { path, piece, title, artist = US, license = OWN } = track;
  let left;
  let right;
  if (piece) {
    const { l, r } = piece.render(undefined, { once: true });
    [left, right] = [l, r].map((x) => x.slice(0, track.length * SR));
  } else {
    const file = join(folder, track.file);
    const found = sha256(readFileSync(file));
    if (found !== track.sha256) throw new Error(`${track.file} is another file: ${found}`);
    [left, right] = cut(decode(file), track);
  }
  if (track.even) evenOut(left, right, track.even);
  fades(left, right, track);
  const limited = level(left, right, LUFS[path.split('/')[0]]);
  const target = new URL(`../../src/content/music/${path}.ogg`, import.meta.url);
  encode(left, right, { title, artist, license }, fileURLToPath(target));
  console.log(`${path}: ${(left.length / SR).toFixed(2)} s, limiter ${limited.toFixed(1)} dB`);
}
