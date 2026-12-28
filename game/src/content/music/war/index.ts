import type { Mood } from '../types';

import brahms from './brahms-1.ogg';
import bohme from './bohme-sextet.ogg';
import closedLanes from './closed-lanes.ogg';

// Sources, licences and how the pieces were cut: README.md in this folder.
export const war: Mood = {
  label: 'War',
  loop: false,
  tracks: [
    {
      id: 'brahms-1',
      file: brahms,
      title: 'Brahms: Symphony No. 1',
      loudness: -18.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Symphony No. 1 in C minor, first movement',
        composer: 'Johannes Brahms',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Only the introduction, volume changed.',
      },
    },
    {
      id: 'bohme-sextet',
      file: bohme,
      title: 'Böhme: Brass Sextet',
      loudness: -18.0,
      origin: {
        licence: 'public-domain-mark-1.0',
        title: 'Sextet in E flat minor, third movement',
        composer: 'Oskar Böhme',
        maker: 'the brass sextet of the United States Marine Band',
        source:
          'https://commons.wikimedia.org/wiki/File:Sextet_in_E-flat_minor_-_III._Andante_cantabile_-_Brass_Sextet_-_United_States_Marine_Band.opus',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'closed-lanes',
      file: closedLanes,
      title: 'Behind Closed Lanes',
      loudness: -18.0,
      origin: {
        licence: 'own',
        maker: 'Made in code for this game',
        source: 'scripts/music/war.mjs',
      },
    },
  ],
};
