import type { Mood } from '../types';

import borodin from './borodin-notturno.ogg';
import chopin from './chopin-largo.ogg';
import bach from './bach-goldberg-13.ogg';

export const peaceful: Mood = {
  label: 'Peaceful',
  loop: false,
  tracks: [
    {
      id: 'borodin-notturno',
      file: borodin,
      title: 'Borodin: Notturno from String Quartet No. 2',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'String Quartet No. 2 in D major, third movement',
        composer: 'Alexander Borodin',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'chopin-largo',
      file: chopin,
      title: 'Chopin: Largo from the Cello Sonata',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'Cello Sonata in G minor, Op. 65, third movement',
        composer: 'Frédéric Chopin',
        maker: 'Yeonjin Kim (cello) and Christopher Harding (piano) for Musopen',
        source: 'https://archive.org/details/musopen-chopin',
        changed: 'Volume changed.',
      },
    },
    {
      id: 'bach-goldberg-13',
      file: bach,
      title: 'Bach: Goldberg Variation No. 13',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'Goldberg Variations, BWV 988, Variation 13',
        composer: 'Johann Sebastian Bach',
        maker: 'Kimiko Ishizaka for the Open Goldberg Variations',
        source: 'https://archive.org/details/OpenGoldbergVariations',
        changed: 'Without repeats, volume changed.',
      },
    },
  ],
};
