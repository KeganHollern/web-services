// Light music that now and then takes a turn in the peaceful mood.

import type { Mood } from '../types';

import chopin from './chopin-waltz.ogg';
import mozart from './mozart-minuet.ogg';

export const lounge: Mood = {
  label: 'Salon',
  loop: false,
  tracks: [
    {
      id: 'chopin-waltz',
      file: chopin,
      title: 'Chopin: Waltz in A flat, Op. 69 No. 1',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'Waltz in A flat major, Op. 69 No. 1',
        composer: 'Frédéric Chopin',
        maker: 'Olga Gurevich for Musopen',
        source: 'https://archive.org/details/musopen-chopin',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'mozart-minuet',
      file: mozart,
      title: 'Mozart: Minuet from the Quartet K. 421',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'String Quartet No. 15 in D minor, K. 421, third movement',
        composer: 'Wolfgang Amadeus Mozart',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
  ],
};
