// Pictures and models that have no list of their own, by the place their files lie in.

import type { Origin } from '../music/origin';

export type Pictures = {
  readonly title: string;
  /** Matches the paths of the files, from the top of the repo. */
  readonly files: RegExp;
  readonly origin: Origin;
};

const inCode = (source: string): Origin => ({
  licence: 'own',
  maker: 'Made in code for this game',
  source,
});

export const PICTURES: readonly Pictures[] = [
  {
    title: 'Ships',
    files: /^src\/content\/ships\/.+\.glb$/,
    origin: inCode('tools/ships/'),
  },
  {
    title: 'Menu pictures',
    files: /^src\/assets\/art\//,
    origin: inCode('tools/menu-art/'),
  },
  {
    // The title on the main menu, browser icons and the picture for shared links.
    title: 'Logo and icons',
    files: /^src\/ui\/lobby\/menu-title\.svg$|^public\/[^/]+\.(ico|png|svg|jpg|webp)$/,
    origin: inCode('tools/logo/'),
  },
];
