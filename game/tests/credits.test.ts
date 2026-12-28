// Everything the build ships that somebody made has a credit, and every credit
// says what its licence asks for.
//
// Lives in `tests/` because it needs Node's `fs` (see audio.import-graph.test.ts).
// That each audio file and backdrop is in its list: audio.content.test.ts and
// src/galaxy/__tests__/systemBackground.test.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import {
  installedPackages,
  licenseTexts,
  licenseTextsPlugin,
  licenceText,
  manifestOf,
  uncreditedPackages,
} from '../scripts/license-texts';
import { BACKDROPS } from '../src/content/backdrops/pictures';
import { creditFor, CREDITS } from '../src/content/credits';
import { MUSIC } from '../src/content/music';
import type { Origin } from '../src/content/music/origin';
import { PICTURES } from '../src/content/pictures/origin';
import { SOFTWARE } from '../src/content/software/origin';
import { SOUNDS } from '../src/content/sounds';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const filesIn = (folder: string): readonly string[] =>
  fs
    .readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(ROOT, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'),
    );

// Our own code and notes, and settings for the browser and the web server.
const NEEDS_NO_CREDIT = /\.(ts|md|txt|webmanifest)$|\/\.gitkeep$|\/_redirects$/;

const TRACKS = Object.values(MUSIC).flatMap((mood) => [...mood.tracks]);
const ALL_SOUNDS = Object.values(SOUNDS).flatMap((group) => Object.values(group));

type Made = { readonly name: string; readonly title: string; readonly origin: Origin };

const AUDIO: readonly Made[] = [
  ...TRACKS.map(({ file, title, origin }) => ({ name: file, title, origin })),
  ...ALL_SOUNDS.flatMap(({ file, title, origins }) =>
    origins.map((origin) => ({ name: file, title, origin })),
  ),
];
const BATTLE_PICTURES: readonly Made[] = BACKDROPS.map(({ file, origin }) => ({
  name: `public/battle-bg/${file}`,
  title: file,
  origin,
}));
const OTHER_PICTURES: readonly Made[] = PICTURES.map(({ title, origin }) => ({
  name: title,
  title,
  origin,
}));

describe('shipped files', () => {
  test('each has a credit', () => {
    // Under Vitest an imported file's address is its path in the repo.
    const listed = new Set(
      [...AUDIO, ...BATTLE_PICTURES].map(({ name }) => name.replace(/^\//, '')),
    );
    const folders = SOFTWARE.flatMap((s) => ('folder' in s ? [s.folder] : []));
    const uncredited = [...filesIn('src'), ...filesIn('public')].filter(
      (file) =>
        !NEEDS_NO_CREDIT.test(file) &&
        !listed.has(file) &&
        !PICTURES.some((p) => p.files.test(file)) &&
        !folders.some((folder) => file.startsWith(folder)),
    );
    expect(uncredited).toEqual([]);
  });
});

describe('where files come from', () => {
  test.each([...AUDIO, ...BATTLE_PICTURES, ...OTHER_PICTURES])(
    '$name has all its licence asks for',
    ({ origin }) => {
      if (origin.licence === null) throw new Error('nobody knows where it comes from');
      expect(origin.maker.trim()).not.toBe('');
      if (origin.licence === 'own') return;
      // CC BY 4.0, section 3(a): title, maker, both links, and that it was changed.
      expect(origin.title.trim()).not.toBe('');
      expect(origin.source).toMatch(/^https:\/\/[^/]+\/./);
      expect(origin.changed).toMatch(/\w\.$/);
      expect(creditFor({ title: '', origin })?.licence?.url).toMatch(/^https:/);
    },
  );

  test('what we made ourselves can be made again', () => {
    const missing = [...AUDIO, ...BATTLE_PICTURES].filter(
      ({ origin }) => origin.licence === 'own' && !fs.existsSync(path.join(ROOT, origin.source)),
    );
    expect(missing).toEqual([]);
  });

  // The music player shows those as "Brahms: Symphony No. 1".
  test('a classical piece names its composer and who plays it', () => {
    const classical = TRACKS.filter(({ title }) => title.includes(': '));
    expect(classical.length).toBeGreaterThan(0);
    for (const { title, origin } of classical) {
      if (!('composer' in origin)) throw new Error(`${title} has no composer`);
      expect(origin.composer).toContain(title.split(': ')[0]);
      expect(origin.maker).not.toContain(title.split(': ')[0]);
    }
  });
});

describe('the credits screen', () => {
  const shown = CREDITS.flatMap((group) => group.credits);

  test('shows every work, once', () => {
    for (const made of [...AUDIO, ...OTHER_PICTURES]) expect(shown).toContainEqual(creditFor(made));
    for (const { origin } of BATTLE_PICTURES) {
      expect(shown.map((credit) => credit.by)).toContain(creditFor({ title: '', origin })?.by);
    }
    expect(new Set(shown.map((credit) => JSON.stringify(credit))).size).toBe(shown.length);
  });

  test('has something in every group', () => {
    for (const group of CREDITS) expect(group.credits.length, group.title).toBeGreaterThan(0);
  });
});

describe('software', () => {
  const packages = installedPackages();

  test('every package that the game imports has a credit', () => {
    const imported = filesIn('src')
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
      .flatMap((file) => [
        ...fs
          .readFileSync(path.join(ROOT, file), 'utf8')
          .matchAll(/(?:\bfrom |^import )'([^'.][^']*)';$|\bimport\('([^'.][^']*)'\)/gm),
      ])
      .map((match) => (match[1] ?? match[2])!)
      // The game's own folders: `@core/...`.
      .filter((name) => !fs.existsSync(path.join(ROOT, 'src', name.slice(1).split('/')[0]!)));
    expect(imported).toContain('three');
    expect(uncreditedPackages(imported.map((name) => `/node_modules/${name}/`))).toEqual([]);
  });

  test('the credited licence is the one the package has', () => {
    for (const software of SOFTWARE) {
      if (!('packages' in software)) continue;
      for (const name of software.packages) {
        const folder = packages.get(name);
        if (folder === undefined) throw new Error(`${name} is credited but not installed`);
        expect(manifestOf(folder).license, name).toBe(software.licence);
        expect(licenceText(folder), name).toMatch(/copyright/i);
      }
    }
  });

  test('the file with the licence texts has all of them', () => {
    const texts = licenseTexts();
    for (const { title, maker } of SOFTWARE) expect(texts).toContain(`${title}, ${maker}`);
    for (const line of [
      'Copyright © 2010-2026 three.js authors',
      'Copyright 2019 David Bau',
      'Copyright (C) 2010 by Johannes Baagøe',
      'Apache License\n',
      'END OF TERMS AND CONDITIONS',
      'SIL OPEN FONT LICENSE Version 1.1',
    ]) {
      expect(texts).toContain(line);
    }
  });

  test('the build stops at a package without a credit', () => {
    const build = (moduleIds: readonly string[]) => {
      const files: string[] = [];
      const context = {
        error: (message: string) => {
          throw new Error(message);
        },
        emitFile: ({ fileName }: { readonly fileName: string }) => files.push(fileName),
      };
      const modules = Object.fromEntries(moduleIds.map((id) => [id, {}]));
      const { generateBundle } = licenseTextsPlugin();
      (generateBundle as (...args: readonly unknown[]) => void).call(
        context,
        {},
        { 'a.js': { type: 'chunk', modules } },
      );
      return files;
    };
    const pnpm = '/repo/node_modules/.pnpm';
    expect(
      build([
        '/repo/src/main.ts',
        `${pnpm}/three@0.184.0/node_modules/three/build/three.core.js`,
        `${pnpm}/@hmans+id@0.0.1/node_modules/@hmans/id/dist/id.js`,
      ]),
    ).toEqual(['licenses.txt']);
    expect(() => build([`${pnpm}/@new+one@1.0.0/node_modules/@new/one/index.js`])).toThrow(
      'No credit for @new/one',
    );
  });
});
