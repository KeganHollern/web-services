// Makes every track of the four calm moods in src/content/music (menu, exploration, peaceful and
// lounge): `node scripts/music/make-calm.mjs <folder of originals> [part of a file name]`.
//
// The originals are not in this repo. `licences.txt` in each mood's folder says where they come from;
// the script stops if a file is not exactly the one that was checked. `parts` are [from, to] in
// seconds of the original. Every cut lies where the players pause, except where a note says so.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { decode, encode, loudness, sha256 } from './finish.mjs';
import { Bus, SR, compress, db, eq } from './dsp.mjs';
import * as chorale from './exploration.mjs';

const MENU_LUFS = -19;
const CALM_LUFS = -21;
const CEILING_DB = -2.6; // leaves room for what the codec adds; the finished file stays below -1.5

const CC0 = 'CC0 1.0 https://creativecommons.org/publicdomain/zero/1.0/';
const CC_BY = 'CC BY 4.0 https://creativecommons.org/licenses/by/4.0/';

// `ease` brings loud and quiet passages closer together, for recordings that go from a whisper to a
// full orchestra. It moves slowly enough to keep the shape of each phrase.
const ease = (threshold) => ({ threshold, ratio: 1.6, attack: 0.4, release: 2.5 });

const TRACKS = [
  {
    // The introduction ends on an open chord, and then the hall is silent for a second and a half.
    // The loop starts again in that silence, and the chord leads back to the first bar.
    path: 'lobby/mendelssohn-scottish.ogg',
    file: 'founder/Mendelssohn - Scottish Symphony - Symphony No. 3 in A Minor Scottish, Op. 56 - I. Andante con moto.m4a',
    sha256: '625d2bd093fb55216c156417333a92b26fc29e19bf489bffb52262bf96d1b8d8',
    title: 'Mendelssohn: Scottish Symphony, introduction',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[0.2, 181.1]],
    ticks: [178.61], // a short noise in the quietest bar, right before the loop
    fadeOut: 0.4,
    ease: ease(-38),
    lufs: MENU_LUFS,
  },
  {
    // From the first note to the last chord before the storm in the middle of the movement.
    path: 'lobby/schubert-andantino.ogg',
    file: 'founder/Schubert - The Piano Sonatas - Sonata in A Minor, D. 959 - II. Andantino.m4a',
    sha256: 'f9a8eb4495a330cba2d14d961549415cfa8ae0c9add972dd48c3b2ff95b6a204',
    title: 'Schubert: Andantino from the Sonata D. 959',
    artist: 'Paul Pitman',
    license: CC0,
    parts: [[2.1, 189.9]],
    fadeOut: 0.35,
    // Quicker, for a few very hard strokes that would keep everything else too quiet.
    ease: { threshold: -30, ratio: 1.6, attack: 0.02, release: 1.2 },
    lufs: MENU_LUFS,
  },
  {
    path: 'exploration/star-on-the-horizon.ogg',
    file: 'trial/star_on_the_horizon.wav',
    sha256: 'd948a9e32c05945f75987052d4514023221f758e8cd82ee11fbd77a5d30222fc',
    title: 'Star On The Horizon',
    artist: 'Vitalezzz',
    license: CC0,
    parts: [[95.2, 196]], // starts inside the music, so it fades in
    fadeIn: 1.5,
    lufs: CALM_LUFS,
  },
  {
    path: 'exploration/lost-time.ogg',
    file: 'trial/Lost Time.mp3',
    sha256: 'c6c06198854392d729d965fc531cff8b3580c177944a1f7c8542b99edf3f7f65',
    title: 'Lost Time',
    artist: 'Kevin MacLeod',
    license: CC_BY,
    parts: [[54.1, 213.9]], // starts inside the music, so it fades in
    fadeIn: 1,
    lufs: CALM_LUFS,
  },
  {
    path: 'exploration/dvorak-lento.ogg',
    file: 'founder/Dvorak - American in F major - String Quartet No. 12 in F Major, Op. 96, American - II. Lento.m4a',
    sha256: '6b7724d54fea8a393072d6a3a41d07abfac9bb7ad20e08bebb2553771c0a2f57',
    title: 'Dvořák: American Quartet, Lento',
    artist: 'Musopen String Quartet',
    license: CC0,
    parts: [[268.6, 469.6]],
    fadeIn: 0.25,
    ease: ease(-38),
    lufs: CALM_LUFS,
  },
  {
    path: 'exploration/letter-to-earth.ogg',
    render: () => chorale.render(undefined, { ending: true }),
    title: 'A Letter to Earth',
    artist: 'Made for this game',
    license: 'Own work, no outside licence',
    fadeOut: 1.5,
    lufs: CALM_LUFS,
  },
  {
    path: 'exploration/borodin-steppes.ogg',
    file: 'founder/Borodin - In The Steppes Of Central Asia - In The Steppes of Central Asia.m4a',
    sha256: 'e3e31581efcca50823666cacb2c52c47a042a68d11bc72dfca4beab854aaaeb5',
    title: 'Borodin: In the Steppes of Central Asia',
    artist: 'Czech National Symphony Orchestra',
    license: CC0,
    parts: [[269.5, 457.8]],
    fadeIn: 0.35,
    fadeOut: 0.6,
    ease: ease(-40),
    lufs: CALM_LUFS,
  },
  {
    path: 'peaceful/borodin-notturno.ogg',
    file: 'founder/Borodin String Quartet No 2 - String Quartet No. 2 in D Major - III. Nocturne Andante.m4a',
    sha256: '1c31005cc9cfacc9a8662b3601537d712e678545dc3add066b5e248444a9ca2c',
    title: 'Borodin: Notturno from String Quartet No. 2',
    artist: 'Musopen String Quartet',
    license: CC0,
    parts: [[0.2, 153.2]], // the last chord of the first part, faded before the key changes
    fadeOut: 4,
    lufs: CALM_LUFS,
  },
  {
    path: 'peaceful/chopin-largo.ogg',
    file: 'chopin/musopen-chopin - Sonata for Piano and Cello in G Minor, Op. 65 - III. Largo.m4a',
    sha256: '8fc437029f43fc2ee9510a983d58a9a74c87e259aa2619d7b0420ca5b25e6b12',
    title: 'Chopin: Largo from the Cello Sonata',
    artist: 'Yeonjin Kim (cello), Christopher Harding (piano)',
    license: CC0,
    parts: [[1.2, 211.2]],
    fadeOut: 1.3,
    lufs: CALM_LUFS,
  },
  {
    path: 'peaceful/bach-goldberg-13.ogg',
    file: 'goldberg/14.flac',
    sha256: '39a8552e8b3bfb50f8bf62e7e64e53415507b0de90173fd1a66dd9e772acce73',
    title: 'Bach: Goldberg Variation No. 13',
    artist: 'Kimiko Ishizaka',
    license: CC0,
    // The variation without its repeats: each half once, in the version that was played last.
    parts: [
      [62, 124.3],
      [188.05, 253.6],
    ],
    fadeOut: 0.6,
    lufs: CALM_LUFS,
  },
  {
    // Without the repeat at the beginning and without the third theme: after the first two,
    // straight to the last return of the opening. The join lies in the pause before that return.
    path: 'lounge/chopin-waltz.ogg',
    file: 'chopin/musopen-chopin - Waltz Op. 69 no. 1 in A flat major.m4a',
    sha256: '17d956c57e0aa586490d75bd0f989e36c8a82bed536656e0b40c1c782d8bc873',
    title: 'Chopin: Waltz in A flat, Op. 69 No. 1',
    artist: 'Olga Gurevich',
    license: CC0,
    parts: [
      [25.25, 146.77],
      [218.74, 247.4],
    ],
    fadeOut: 0.8,
    lufs: CALM_LUFS,
  },
  {
    path: 'lounge/mozart-minuet.ogg',
    file: 'founder/Mozart Quartet D Minor K421 - String Quartet No. 15 In D Minor, K 421 - III. Minuetto.m4a',
    sha256: '14ca4a3985402785f8379abbba0daffb1d33703c454702473a4cd09fcbedc889',
    title: 'Mozart: Minuet from the Quartet K. 421',
    artist: 'Musopen String Quartet',
    license: CC0,
    parts: [[106.4, 252.8]],
    fadeOut: 0.3,
    lufs: CALM_LUFS,
  },
];

const JOIN = 0.03; // seconds; both sides of a join are near silence

/** Puts the parts one after the other, each melting into the next for `JOIN` seconds. */
function cut(path, parts, ticks = []) {
  const all = decode(path, ['-map', '0:a:0']);
  for (const at of ticks) removeTick(all, at);
  const soft = Math.round(JOIN * SR);
  const pieces = parts.map(([from, to]) => [Math.round(from * SR), Math.round(to * SR)]);
  const length = pieces.reduce((sum, [a, b]) => sum + b - a, 0) - soft * (pieces.length - 1);
  const out = new Bus(length);
  let at = 0;
  pieces.forEach(([from, to], p) => {
    const n = to - from;
    if (to > all.left.length) throw new Error(`${path} is too short`);
    for (let i = 0; i < n; i++) {
      let g = 1;
      if (p > 0 && i < soft) g = i / soft;
      if (p < pieces.length - 1 && i >= n - soft) g = Math.min(g, (n - i) / soft);
      out.l[at + i] += all.left[from + i] * g;
      out.r[at + i] += all.right[from + i] * g;
    }
    at += n - soft;
  });
  return out;
}

/**
 * Takes a short noise out of a quiet moment: for 130 ms from `at` (seconds of the original) only
 * the sound below 2.8 kHz is left. The filter runs forwards and backwards, so nothing shifts in time.
 */
function removeTick(all, at) {
  const from = Math.round((at - 0.5) * SR);
  const soft = new Bus(SR);
  soft.l.set(all.left.subarray(from, from + SR));
  soft.r.set(all.right.subarray(from, from + SR));
  for (let pass = 0; pass < 2; pass++) {
    eq(soft, [{ type: 'lowpass', f: 2800 }]);
    soft.l.reverse();
    soft.r.reverse();
  }
  const edge = 0.01 * SR;
  const length = 0.15 * SR;
  for (let i = 0; i < length; i++) {
    const g = Math.min(1, i / edge, (length - i) / edge);
    const k = Math.round(0.485 * SR) + i;
    all.left[from + k] += (soft.l[k] - all.left[from + k]) * g;
    all.right[from + k] += (soft.r[k] - all.right[from + k]) * g;
  }
}

function fade(bus, start, end) {
  const n = bus.length;
  const edge = (i, seconds) => {
    const x = i / (seconds * SR);
    return x >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * x);
  };
  for (let i = 0; i < n; i++) {
    const g = edge(i, start) * edge(n - 1 - i, end);
    bus.l[i] *= g;
    bus.r[i] *= g;
  }
}

const AHEAD = Math.round(0.012 * SR);
const RECOVER = 1 - Math.exp(-1 / (0.35 * SR));

/**
 * Turns the sound down around peaks above the ceiling: smoothly over the 12 ms before the peak, and
 * back up over about a second, so that a hard piano stroke gets softer but not rough. Works around
 * the end, because the menu tracks loop. Returns the smallest gain.
 */
function tame(bus, ceiling) {
  const n = bus.length;
  const least = new Float64Array(n).fill(1);
  let smallest = 1;
  for (let i = 0; i < n; i++) {
    const peak = Math.max(Math.abs(bus.l[i]), Math.abs(bus.r[i]));
    if (peak <= ceiling) continue;
    const g = ceiling / peak;
    if (g < smallest) smallest = g;
    for (let k = i - AHEAD; k <= i; k++) {
      const at = (k + n) % n;
      if (g < least[at]) least[at] = g;
    }
  }
  if (smallest === 1) return 1;
  const gain = new Float64Array(n);
  let g = 1;
  for (let i = -5 * SR; i < n; i++) {
    const at = (i + n) % n;
    g = Math.min(least[at], g + (1 - g) * RECOVER);
    gain[at] = g;
  }
  let sum = 0;
  for (let i = -AHEAD; i < 0; i++) sum += gain[i + n];
  for (let i = 0; i < n; i++) {
    sum += gain[i] - gain[(i - AHEAD + n) % n];
    bus.l[i] *= sum / AHEAD;
    bus.r[i] *= sum / AHEAD;
  }
  return smallest;
}

/** Brings the sound to its loudness without clipping. Returns how far peaks were turned down, in dB. */
function level(bus, lufs) {
  let lowest = 1;
  for (let pass = 0; pass < 3; pass++) {
    const g = db(lufs - loudness(bus.l, bus.r).lufs);
    for (let i = 0; i < bus.length; i++) {
      bus.l[i] *= g;
      bus.r[i] *= g;
    }
    lowest *= tame(bus, db(CEILING_DB));
  }
  return 20 * Math.log10(lowest);
}

const [folder, only = ''] = process.argv.slice(2);
if (!folder) throw new Error('Give the folder that holds the original downloads.');
for (const track of TRACKS.filter((t) => t.path.includes(only))) {
  let bus;
  if (track.render) {
    const { l, r } = track.render();
    bus = Object.assign(new Bus(0), { length: l.length, l, r });
  } else {
    const path = join(folder, track.file);
    const found = sha256(readFileSync(path));
    if (found !== track.sha256) throw new Error(`${track.file} has changed: ${found}`);
    bus = cut(path, track.parts, track.ticks);
    fade(bus, 0.02, 0.05); // so that the filter below starts from nothing
    eq(bus, [{ type: 'highpass', f: 28 }]); // rumble from the hall and the street
  }
  if (track.ease !== undefined) {
    // The threshold is meant for the finished loudness, so go there first.
    const g = db(track.lufs - loudness(bus.l, bus.r).lufs);
    for (let i = 0; i < bus.length; i++) {
      bus.l[i] *= g;
      bus.r[i] *= g;
    }
    compress(bus, track.ease);
  }
  fade(bus, track.fadeIn ?? 0.05, track.fadeOut ?? 0.05);
  const tamed = level(bus, track.lufs);
  const target = fileURLToPath(new URL(`../../src/content/music/${track.path}`, import.meta.url));
  encode(bus.l, bus.r, track, target);
  const { lufs, range, peak } = loudness(...Object.values(decode(target)));
  console.log(
    `${track.path}: ${(bus.length / SR).toFixed(2)} s, ${(statSync(target).size / 1e6).toFixed(2)} MB,`,
    `${lufs} LUFS, range ${range} LU, true peak ${peak} dB, peaks ${tamed.toFixed(1)} dB`,
  );
}
