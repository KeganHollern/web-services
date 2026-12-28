// What both makers share: reading a file, measuring how loud it is, and writing Opus in Ogg with
// only three tags.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { SR } from './dsp.mjs';
import { LEAD, TAIL, seamless } from './ogg-opus.mjs';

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

/** Decodes any audio file to 48 kHz stereo. */
export function decode(path, extra = []) {
  const { out } = ffmpeg(['-i', path, ...extra, '-ac', '2', '-ar', `${SR}`, '-f', 'f32le', '-']);
  const n = Math.floor(out.length / 8);
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = out.readFloatLE(i * 8);
    right[i] = out.readFloatLE(i * 8 + 4);
  }
  return { left, right };
}

export function interleave(left, right) {
  const bytes = Buffer.allocUnsafe(left.length * 8);
  for (let i = 0; i < left.length; i++) {
    bytes.writeFloatLE(left[i], i * 8);
    bytes.writeFloatLE(right[i], i * 8 + 4);
  }
  return bytes;
}

const RAW = ['-f', 'f32le', '-ar', `${SR}`, '-ac', '2', '-i', '-'];

/** Loudness by the broadcast standard (EBU R128), from ffmpeg. */
export function loudness(left, right) {
  const { log } = ffmpeg(
    [...RAW, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'],
    interleave(left, right),
  );
  const pick = (label) => Number(log.match(new RegExp(`${label}:\\s+(-?[\\d.]+)`))?.[1]);
  return { lufs: pick('I'), range: pick('LRA'), peak: pick('Peak') };
}

/**
 * Writes Opus in Ogg with only the three tags. `bitexact` stops ffmpeg from adding anything random,
 * so the same sound always gives the same bytes.
 */
export function encode(left, right, { title, artist, license }, path) {
  const n = left.length;
  const around = (x) => {
    const y = new Float64Array(LEAD + n + TAIL);
    y.set(x.subarray(n - LEAD), 0);
    y.set(x, LEAD);
    y.set(x.subarray(0, TAIL), LEAD + n);
    return y;
  };
  const { out } = ffmpeg(
    [
      ...RAW,
      ...['-c:a', 'libopus', '-b:a', '96k', '-vbr', 'constrained', '-application', 'audio'],
      ...['-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', '-f', 'ogg', '-'],
    ],
    interleave(around(left), around(right)),
  );
  writeFileSync(path, seamless(out, n, { title, artist, license }));
}
