// Every audio file in `src/content/{music,sounds}` is in its folder's list,
// and every list only names files that are there. A forgotten file would be
// published without a licence check, because that check reads the lists.
//
// Lives in `tests/` because it needs Node's `fs` (see audio.import-graph.test.ts).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { MUSIC } from '../src/content/music';
import { SOUNDS } from '../src/content/sounds';

const CONTENT = fileURLToPath(new URL('../src/content/', import.meta.url));

// Under Vitest an imported file's address is its path in the repo.
const inContent = (address: string): string => address.replace(/^\/src\/content\//, '');

type Listed = { readonly id: string; readonly file: string };

const LISTS: Readonly<Record<string, readonly Listed[]>> = {
  ...Object.fromEntries(
    Object.entries(MUSIC).map(([mood, { tracks }]) => [
      `music/${mood}`,
      tracks.map((t) => ({ id: `music/${mood}/${t.id}`, file: inContent(t.file) })),
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(SOUNDS).map(([group, sounds]) => [
      `sounds/${group}`,
      Object.entries(sounds).map(([id, sound]) => ({
        id: `sounds/${group}/${id}`,
        file: inContent(sound.file),
      })),
    ]),
  ),
};

const twice = (values: readonly string[]): readonly string[] =>
  values.filter((value, i) => values.indexOf(value) !== i);

// Code, notes and saved licence texts may lie next to the audio files.
const isAudio = (name: string): boolean => !/\.(ts|md|txt)$/.test(name);

describe('audio files and their lists', () => {
  for (const [folder, listed] of Object.entries(LISTS)) {
    test(`src/content/${folder} lists exactly the files it holds`, () => {
      const there = fs
        .readdirSync(path.join(CONTENT, folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && isAudio(entry.name))
        .map((entry) =>
          path.relative(CONTENT, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'),
        );
      const files = listed.map((l) => l.file);
      expect(
        there.filter((file) => !files.includes(file)),
        'files that are not in the list',
      ).toEqual([]);
      expect(
        files.filter((file) => !there.includes(file)),
        'listed files that are not in this folder',
      ).toEqual([]);
    });
  }

  test('every folder is joined in the index above it, and holds all audio', () => {
    for (const area of ['music', 'sounds']) {
      const entries = fs.readdirSync(path.join(CONTENT, area), { withFileTypes: true });
      const folders = entries.filter((e) => e.isDirectory()).map((e) => `${area}/${e.name}`);
      const joined = Object.keys(LISTS).filter((folder) => folder.startsWith(`${area}/`));
      expect(folders.sort()).toEqual(joined.sort());
      expect(entries.filter((e) => e.isFile() && isAudio(e.name)).map((e) => e.name)).toEqual([]);
    }
  });

  test('no two entries share an id or a file', () => {
    const all = Object.values(LISTS).flat();
    expect(all.length).toBeGreaterThan(0);
    expect(twice(all.map((l) => l.id))).toEqual([]);
    expect(twice(all.map((l) => l.file))).toEqual([]);
  });
});
