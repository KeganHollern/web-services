import type { Mood } from '../types';

import mozart from './mozart-dissonance.ogg';
import beethoven from './beethoven-malinconia.ogg';
import onExpiry from './on-expiry.ogg';

// Sources, licences and how the pieces were cut: README.md in this folder.
export const tension: Mood = {
  label: 'Tension',
  loop: false,
  tracks: [
    {
      id: 'mozart-dissonance',
      file: mozart,
      title: 'Mozart: "Dissonance" Quartet',
      loudness: -20.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'String Quartet No. 19 in C major, K. 465, "Dissonance", first movement',
        composer: 'Wolfgang Amadeus Mozart',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Only the introduction, volume changed.',
      },
    },
    {
      id: 'beethoven-malinconia',
      file: beethoven,
      title: 'Beethoven: La Malinconia',
      loudness: -20.0,
      origin: {
        licence: 'cc0-1.0',
        title: 'String Quartet in B flat major, Op. 18 No. 6, fourth movement',
        composer: 'Ludwig van Beethoven',
        maker: 'the Musopen String Quartet',
        source: 'https://archive.org/details/MusopenKickstarterRecordingsLossless',
        changed: 'Shortened, volume changed.',
      },
    },
    {
      id: 'on-expiry',
      file: onExpiry,
      title: 'On Expiry',
      loudness: -20.0,
      origin: {
        licence: 'own',
        maker: 'Made in code for this game',
        source: 'scripts/music/tension.mjs',
      },
    },
  ],
};
