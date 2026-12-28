import type { Mood } from '../types';

import star from './star-on-the-horizon.ogg';
import lostTime from './lost-time.ogg';
import dvorak from './dvorak-lento.ogg';
import letter from './letter-to-earth.ogg';
import borodin from './borodin-steppes.ogg';

export const exploration: Mood = {
  label: 'Exploration',
  loop: false,
  tracks: [
    {
      id: 'star-on-the-horizon',
      file: star,
      title: 'Star On The Horizon',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'Star On The Horizon',
        maker: 'Vitalezzz',
        source: 'https://opengameart.org/content/star-on-the-horizon',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'lost-time',
      file: lostTime,
      title: 'Lost Time',
      loudness: -21,
      origin: {
        licence: 'cc-by-4.0',
        title: 'Lost Time',
        maker: 'Kevin MacLeod (incompetech.com)',
        source: 'https://incompetech.com/music/royalty-free/index.html?isrc=USUAN1500032',
        changed: 'Shortened, with a new fade at the start, volume changed.',
      },
    },
    {
      id: 'dvorak-lento',
      file: dvorak,
      title: 'Dvořák: American Quartet, Lento',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'String Quartet No. 12 in F major, "American", second movement',
        composer: 'Antonín Dvořák',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'letter-to-earth',
      file: letter,
      title: 'A Letter to Earth',
      loudness: -21,
      origin: {
        licence: 'own',
        maker: 'Made in code for this game',
        source: 'scripts/music/exploration.mjs',
      },
    },
    {
      id: 'borodin-steppes',
      file: borodin,
      title: 'Borodin: In the Steppes of Central Asia',
      loudness: -21,
      origin: {
        licence: 'cc0-1.0',
        title: 'In the Steppes of Central Asia',
        composer: 'Alexander Borodin',
        maker: 'the Czech National Symphony Orchestra for Musopen',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
  ],
};
