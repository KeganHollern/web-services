// Makes all sound effects of the game:
//
//   node scripts/sounds/make-sounds.mjs <folder with the recordings> [part of a file name]
//
// The recipes are in `battle.mjs` and `interface.mjs`, the recordings they use in
// `recordings.mjs`. Needs ffmpeg with libvorbis. The same recipe gives the same file every time
// (checked with ffmpeg 9.1 and Node 26; other versions may pack the same sound differently).
import { writeFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { BATTLE } from './battle.mjs';
import { SR, db, decode, ffmpeg, interleave } from './dsp.mjs';
import { INTERFACE } from './interface.mjs';
import { describe, loudest } from './measure.mjs';
import { recordings } from './recordings.mjs';

const OUT = fileURLToPath(new URL('../../src/content/sounds/', import.meta.url));
// Highest peak in dB. Leaves room for what the codec adds.
const CEILING = -1.5;
const FADE_IN = 0.0004;

/** Starts and ends at exactly zero, so that nothing clicks. */
function finish(sound, fadeOut) {
  const n = sound.l.length;
  const rise = FADE_IN * SR;
  const fall = fadeOut * SR;
  for (const x of [sound.l, sound.r]) {
    for (let i = 0; i < n; i++) {
      const a = Math.min(1, i / rise);
      const b = Math.min(1, (n - 1 - i) / fall);
      x[i] *= (0.5 - 0.5 * Math.cos(Math.PI * a)) * (0.5 - 0.5 * Math.cos(Math.PI * b));
    }
  }
}

/** Brings the sound to its loudness. Says so if a peak would come too close to clipping. */
function level(name, sound, loud) {
  const gain = db(loud - loudest(sound, 0.4));
  let top = 0;
  for (const x of [sound.l, sound.r]) {
    for (let i = 0; i < x.length; i++) {
      x[i] *= gain;
      top = Math.max(top, Math.abs(x[i]));
    }
  }
  if (top > db(CEILING)) {
    throw new Error(`${name}: peak at ${(20 * Math.log10(top)).toFixed(1)} dB, too high`);
  }
}

const [folder, only = ''] = process.argv.slice(2);
if (!folder) throw new Error('Say where the recordings are');
const tools = { cut: recordings(folder) };

for (const [group, list] of Object.entries({ battle: BATTLE, interface: INTERFACE })) {
  for (const [name, { make, loud, fadeOut = 0.03 }] of Object.entries(list)) {
    if (!name.includes(only)) continue;
    const sound = make(tools);
    finish(sound, fadeOut);
    level(name, sound, loud);
    const path = `${OUT}${group}/${name}.ogg`;
    const { out } = ffmpeg(
      [
        ...['-f', 'f32le', '-ar', `${SR}`, '-ac', '2', '-i', '-'],
        ...['-c:a', 'libvorbis', '-q:a', '5', '-map_metadata', '-1'],
        ...['-fflags', '+bitexact', '-flags:a', '+bitexact', '-f', 'ogg', '-'],
      ],
      interleave(sound),
    );
    writeFileSync(path, out);
    console.log(describe(name, decode(path), out.length));
  }
}
