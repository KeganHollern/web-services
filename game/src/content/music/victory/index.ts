import type { Mood } from '../types';

import mendelssohn from './mendelssohn-3-close.ogg';
import suk from './suk-meditation.ogg';

// Sources, licences and how the pieces were cut: README.md in this folder.
export const victory: Mood = {
  label: 'Victory',
  loop: false,
  tracks: [
    {
      id: 'mendelssohn-3-close',
      file: mendelssohn,
      title: 'Mendelssohn: No. 3, closing',
      loudness: -18.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Symphony No. 3 in A minor, "Scottish", fourth movement',
        composer: 'Felix Mendelssohn',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'suk-meditation',
      file: suk,
      title: 'Suk: Meditation',
      loudness: -18.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'Meditation on the Old Czech Hymn "Saint Wenceslas"',
        composer: 'Josef Suk',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
  ],
};
