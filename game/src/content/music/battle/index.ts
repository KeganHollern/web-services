import type { Mood } from '../types';

import eclipseLegion from './eclipse-legion.ogg';
import theDescent from './the-descent.ogg';
import brahms from './brahms-4.ogg';
import ardavan from './ardavan.ogg';
import mendelssohn from './mendelssohn-3.ogg';

// Sources, licences and how the pieces were cut: README.md in this folder.
export const battle: Mood = {
  label: 'Battle',
  loop: false,
  tracks: [
    {
      id: 'eclipse-legion',
      file: eclipseLegion,
      title: 'Eclipse Legion (Vitalezzz)',
      loudness: -17.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Eclipse Legion',
        maker: 'Vitalezzz',
        source: 'https://opengameart.org/content/eclipse-legion',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'the-descent',
      file: theDescent,
      title: 'The Descent (Kevin MacLeod)',
      loudness: -17.0,
      origin: {
        licence: 'cc-by-4.0',
        title: 'The Descent',
        maker: 'Kevin MacLeod (incompetech.com)',
        source: 'https://incompetech.com/music/royalty-free/index.html?isrc=USUAN1200094',
        changed: 'Shortened, with a new fade at the end, volume changed.',
      },
    },
    {
      id: 'brahms-4',
      file: brahms,
      title: 'Brahms: Symphony No. 4',
      loudness: -17.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Symphony No. 4 in E minor, fourth movement',
        composer: 'Johannes Brahms',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'ardavan',
      file: ardavan,
      title: 'Ardavan',
      loudness: -17.0,
      origin: {
        licence: 'own',
        maker: 'Made in code for this game',
        source: 'scripts/music/battle.mjs',
      },
    },
    {
      id: 'mendelssohn-3',
      file: mendelssohn,
      title: 'Mendelssohn: Symphony No. 3',
      loudness: -17.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Symphony No. 3 in A minor, "Scottish", fourth movement',
        composer: 'Felix Mendelssohn',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
  ],
};
