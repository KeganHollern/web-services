// The menu's own piece and, about once in a hundred visits, a quieter one.
// Both end in the pause before their first note, so they repeat without a seam.
import type { LobbyMood } from '../types';

import mendelssohn from './mendelssohn-scottish.ogg';
import schubert from './schubert-andantino.ogg';

export const lobby: LobbyMood = {
  label: 'Lobby',
  loop: true,
  tracks: [
    {
      id: 'mendelssohn-scottish',
      file: mendelssohn,
      title: 'Mendelssohn: Scottish Symphony, introduction',
      loudness: -19,
      origin: {
        licence: 'cc0-1.0',
        title: 'Symphony No. 3 in A minor, "Scottish", first movement',
        composer: 'Felix Mendelssohn',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Only the introduction, volume changed.',
      },
    },
    {
      id: 'schubert-andantino',
      file: schubert,
      title: 'Schubert: Andantino from the Sonata D. 959',
      loudness: -19,
      origin: {
        licence: 'cc0-1.0',
        title: 'Piano Sonata in A major, D. 959, second movement',
        composer: 'Franz Schubert',
        maker: 'Paul Pitman for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Only the beginning, volume changed.',
      },
      rare: true,
    },
  ],
};
