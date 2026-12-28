#!/usr/bin/env node
// Makes the title on the main menu, the icons and the picture for shared links, all from the name in
// `src/content/text/game.ts`. Run it after changing the name, the design or the background:
//
//   node tools/logo/build.mjs
//   node tools/logo/build.mjs --picture some.jpg --focus 0.7   # another background for shared links
//
// `--focus` says which part of a picture to keep when it is too wide or too tall, from 0 to 1. The
// background is saved here without lettering, so a new name doesn't need the original again.
//
// Needs `rsvg-convert` and ImageMagick (`magick`). The choice of design is in `designs.mjs`.

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { GAME_NAME, MENU_TITLE } from '../../src/content/text/game.ts';
import { CHOSEN, DESIGNS, WIDTH, menuTitle, svg } from './designs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PUBLIC = join(ROOT, 'public');
const BACKGROUND = join(HERE, 'link-background.jpg');
const SPACE = '#0a1120';

const temporary = mkdtempSync(join(tmpdir(), 'logo-'));

function png(picture, width) {
  const file = join(temporary, 'in.svg');
  writeFileSync(file, picture);
  return execFileSync('rsvg-convert', ['-w', String(width), file]);
}

/** An .ico file is a list of PNG files with a table in front. */
function ico(pictures) {
  const head = Buffer.alloc(6 + pictures.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pictures.length, 4);
  let at = head.length;
  pictures.forEach(({ size, data }, i) => {
    const entry = 6 + i * 16;
    head.writeUInt8(size, entry);
    head.writeUInt8(size, entry + 1);
    head.writeUInt16LE(1, entry + 4);
    head.writeUInt16LE(32, entry + 6);
    head.writeUInt32LE(data.length, entry + 8);
    head.writeUInt32LE(at, entry + 12);
    at += data.length;
  });
  return Buffer.concat([head, ...pictures.map((p) => p.data)]);
}

function icons({ small, large }) {
  const tab = svg(16, 16, `<rect width="16" height="16" rx="3" fill="${SPACE}"/>${small}`);
  // Phones cut the corners off themselves, some of them into a circle: keep to the middle.
  const app = svg(
    100,
    100,
    `<rect width="100" height="100" fill="${SPACE}"/><g transform="translate(13 13) scale(0.74)">${large}</g>`,
  );
  writeFileSync(join(PUBLIC, 'favicon.svg'), tab);
  writeFileSync(join(PUBLIC, 'favicon.png'), png(tab, 96));
  writeFileSync(
    join(PUBLIC, 'favicon.ico'),
    ico([16, 32, 48].map((size) => ({ size, data: png(tab, size) }))),
  );
  writeFileSync(join(PUBLIC, 'apple-touch-icon.png'), png(app, 180));
  for (const size of [192, 512]) writeFileSync(join(PUBLIC, `icon-${size}.png`), png(app, size));

  // Addresses in a manifest count from the manifest itself, so they hold in any folder.
  const manifest = {
    name: GAME_NAME,
    short_name: GAME_NAME,
    start_url: '.',
    display: 'standalone',
    background_color: '#000000',
    theme_color: '#000000',
    icons: ['any', 'maskable'].flatMap((purpose) =>
      [192, 512].map((size) => ({
        src: `icon-${size}.png`,
        sizes: `${size}x${size}`,
        type: 'image/png',
        purpose,
      })),
    ),
  };
  writeFileSync(join(PUBLIC, 'site.webmanifest'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function linkPicture({ body, height }) {
  const [w, h] = [1200, 630];
  const scale = Math.min(500 / WIDTH, 500 / height);
  const left = 70 + (500 - WIDTH * scale) / 2;
  const shade =
    '<linearGradient id="s"><stop offset="0.1" stop-color="#03060c" stop-opacity="0.9"/>' +
    '<stop offset="0.45" stop-color="#03060c" stop-opacity="0.72"/>' +
    '<stop offset="0.75" stop-color="#03060c" stop-opacity="0"/></linearGradient>' +
    `<rect width="${w}" height="${h}" fill="url(#s)"/>`;
  const title = `<g transform="translate(${left} ${(h - height * scale) / 2}) scale(${scale})">${body}</g>`;
  const over = join(temporary, 'over.png');
  writeFileSync(over, png(svg(w, h, shade + title), w));
  execFileSync('magick', [
    ...[BACKGROUND, over, '-composite'],
    // A little grain, or the dark sky shows steps. The seed makes it the same every time.
    ...['-seed', '1', '-attenuate', '0.1', '+noise', 'Gaussian', '-strip', '-interlace', 'Plane'],
    ...['-sampling-factor', '4:4:4', '-quality', '90', join(PUBLIC, 'link-preview.jpg')],
  ]);
}

/** `index.html` gets the name for the tab from Vite; this is the second place that has it. */
function pageHead() {
  const file = join(ROOT, 'index.html');
  const page = readFileSync(file, 'utf8');
  const name = GAME_NAME.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const tag = /(<meta property="og:title" content=")[^"]*/;
  if (!tag.test(page)) throw new Error('index.html has no og:title');
  const updated = page.replace(tag, (_, start) => start + name);
  writeFileSync(file, updated);
}

try {
  const { values } = parseArgs({
    options: {
      picture: { type: 'string' },
      focus: { type: 'string', default: '0.5' },
    },
  });
  if (values.picture !== undefined) {
    const [w, h] = [1200, 630];
    const size = execFileSync('magick', ['identify', '-format', '%w %h', values.picture], {
      encoding: 'utf8',
    });
    const [pw, ph] = size.split(' ').map(Number);
    const fit = Math.max(w / pw, h / ph);
    const x = Math.round((pw * fit - w) * Number(values.focus));
    const y = Math.round((ph * fit - h) * Number(values.focus));
    execFileSync('magick', [
      ...[values.picture, '-resize', `${w}x${h}^`, '-crop', `${w}x${h}+${x}+${y}`, '+repage'],
      ...['-strip', '-quality', '92', BACKGROUND],
    ]);
  }

  const { mark, draw } = DESIGNS[CHOSEN];
  writeFileSync(join(ROOT, 'src', 'ui', 'lobby', 'menu-title.svg'), menuTitle(MENU_TITLE));
  icons(mark);
  linkPicture(draw(MENU_TITLE));
  pageHead();
  console.log(`${GAME_NAME}: title, icons, manifest and link picture are up to date.`);
} finally {
  rmSync(temporary, { recursive: true });
}
