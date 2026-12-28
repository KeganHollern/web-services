// Software and fonts by others that the game ships. The build stops if a package
// ends up in it that isn't listed here (`scripts/license-texts.ts`), and writes
// the full licence texts to `licenses.txt`, which the credits screen links to.
//
// `scripts/license-texts.ts` runs in plain Node: import types only.

/** The address of the file with all licence texts, inside the game's folder. */
export const LICENSE_TEXTS = 'licenses.txt';

export type Software = {
  readonly title: string;
  readonly maker: string;
  readonly source: `https://${string}`;
  readonly licence: 'MIT' | 'ISC' | 'Apache 2.0' | 'SIL Open Font License 1.1';
} & (
  | {
      /** Names on npm. The first is the main one, the others come with it. */
      readonly packages: readonly [string, ...string[]];
      /** Files in the packages that start with a licence of their own. */
      readonly notices?: readonly string[];
    }
  | {
      /** The folder it lies in, and the licence text in it. */
      readonly folder: string;
      readonly text: string;
    }
);

export const SOFTWARE: readonly Software[] = [
  {
    title: 'three.js',
    maker: 'three.js authors',
    source: 'https://threejs.org/',
    licence: 'MIT',
    packages: ['three'],
  },
  {
    title: 'Solid',
    maker: 'Ryan Carniato',
    source: 'https://solidjs.com',
    licence: 'MIT',
    packages: ['solid-js'],
  },
  {
    title: 'howler.js',
    maker: 'James Simpson and GoldFire Studios',
    source: 'https://howlerjs.com',
    licence: 'MIT',
    packages: ['howler'],
  },
  {
    title: 'Miniplex',
    maker: 'Hendrik Mans',
    source: 'https://github.com/hmans/miniplex',
    licence: 'MIT',
    packages: ['miniplex', '@miniplex/bucket', '@hmans/id', '@hmans/queue', 'eventery'],
  },
  {
    title: 'Zustand',
    maker: 'Paul Henschel',
    source: 'https://github.com/pmndrs/zustand',
    licence: 'MIT',
    packages: ['zustand'],
  },
  {
    title: 'mitt',
    maker: 'Jason Miller',
    source: 'https://github.com/developit/mitt',
    licence: 'MIT',
    packages: ['mitt'],
  },
  {
    title: 'idb',
    maker: 'Jake Archibald',
    source: 'https://github.com/jakearchibald/idb',
    licence: 'ISC',
    packages: ['idb'],
  },
  {
    title: 'seedrandom',
    maker: 'David Bau and Johannes Baagøe',
    source: 'https://github.com/davidbau/seedrandom',
    licence: 'MIT',
    packages: ['seedrandom'],
    notices: ['seedrandom/lib/alea.js'],
  },
  {
    title: 'lil-gui',
    maker: 'George Michael Brower',
    source: 'https://lil-gui.georgealways.com',
    licence: 'MIT',
    packages: ['lil-gui'],
  },
  {
    title: 'stats.js',
    maker: 'stats.js authors',
    source: 'https://github.com/mrdoob/stats.js',
    licence: 'MIT',
    packages: ['stats.js'],
  },
  {
    // Unpacks the ship models. The files are those in three.js 0.184,
    // `examples/jsm/libs/draco/gltf/`, unchanged.
    title: 'Draco',
    maker: 'The Draco Authors',
    source: 'https://github.com/google/draco',
    licence: 'Apache 2.0',
    folder: 'public/draco/',
    text: 'public/draco/LICENSE.txt',
  },
  {
    title: 'Orbitron (font)',
    maker: 'The Orbitron Project Authors',
    source: 'https://github.com/theleagueof/orbitron',
    licence: 'SIL Open Font License 1.1',
    folder: 'public/fonts/',
    text: 'public/fonts/OFL.txt',
  },
  {
    // The letters of the logo. The game holds their outlines, not the font.
    title: 'Faculty Glyphic (font)',
    maker: 'The Faculty Glyphic Project Authors',
    source: 'https://github.com/DylanYoungKoto/FacultyGlyphic',
    licence: 'SIL Open Font License 1.1',
    folder: 'tools/logo/fonts/',
    text: 'tools/logo/fonts/FacultyGlyphic-OFL.txt',
  },
];
