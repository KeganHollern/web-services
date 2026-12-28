// Saves pictures as WebP with ImageMagick, all with the same settings.

import { spawnSync } from 'node:child_process';

// Above this quality the files grow and the picture doesn't change to the eye.
const QUALITY = 84;

/** `from`: a file name, or raw pixels as { pixels, width, height } (8-bit RGB). */
export function saveWebp(from, file) {
  const raw = typeof from !== 'string';
  const source = raw ? ['-size', `${from.width}x${from.height}`, '-depth', '8', 'rgb:-'] : [from];
  // `-strip` drops hidden text.
  const settings = ['-strip', '-quality', `${QUALITY}`, '-define', 'webp:method=6'];
  const sharp = ['-define', 'webp:use-sharp-yuv=true'];
  const run = spawnSync('magick', [...source, ...settings, ...sharp, `webp:${file}`], {
    input: raw ? from.pixels : undefined,
  });
  if (run.status !== 0) throw new Error(`magick: ${run.error ?? run.stderr}`);
}
