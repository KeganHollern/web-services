// "Behind Closed Lanes": the war piece. A slow march, 56 beats a minute, 30 bars of 4/4 in G minor.
//
// Most of the dead of the last war died of hunger where no convoy came through, so this is a march
// that nobody leads. The bass line is the one from the battle piece, here at walking pace.
//
//   bars 1-2     drum and basses alone
//   bars 3-10    the melody, low, in cellos and violas; trombones underneath
//   bars 11-18   a memory in E flat major: violins and piano over a falling bass
//   bars 19-26   the march with everyone, horns on the melody, violins above it
//   bars 27-30   it walks off; the drum is the last to go
import { curve, orchestra } from './orchestra.mjs';

const BEAT = 60 / 56;
const BAR = 4 * BEAT;

const GROUND = [
  { bass: 43, chord: [55, 58, 62] }, // G minor
  { bass: 39, chord: [55, 58, 63] }, // E flat
  { bass: 41, chord: [57, 60, 65] }, // F
  { bass: 38, chord: [54, 57, 62] }, // D
  { bass: 39, chord: [55, 58, 63] }, // E flat
  { bass: 36, chord: [55, 60, 63] }, // C minor
  { bass: 44, chord: [56, 60, 63] }, // A flat, the dark turn
  { bass: 38, chord: [54, 57, 60] }, // D seventh
];
const MEMORY = [
  { bass: 51, chord: [58, 63] }, // E flat
  { bass: 50, chord: [58, 65] }, // B flat over D
  { bass: 48, chord: [55, 63] }, // C minor
  { bass: 46, chord: [55, 62] }, // G minor over B flat
  { bass: 44, chord: [56, 63] }, // A flat
  { bass: 43, chord: [58, 63] }, // E flat over G
  { bass: 45, chord: [55, 63] }, // A, diminished
  { bass: 38, chord: [57, 60] }, // D seventh
];

// prettier-ignore
const MARCH = [
  [67, 1.5], [67, 0.5], [70, 2],  [70, 1.5], [69, 0.5], [67, 2],
  [69, 1.5], [70, 0.5], [72, 2],  [74, 1], [72, 1], [69, 2],
  [70, 1.5], [72, 0.5], [75, 2],  [74, 1], [72, 1], [75, 1], [72, 1],
  [72, 1.5], [70, 0.5], [68, 2],  [69, 2], [66, 1], [62, 1],
];
// prettier-ignore
const ABOVE = [
  [79, 3], [77, 1],  [75, 2], [79, 2],  [77, 3], [75, 1],  [74, 2], [78, 2],
  [79, 2], [82, 2],  [84, 3], [82, 1],  [80, 2], [75, 2],  [74, 1], [78, 1], [81, 2],
];
// prettier-ignore
const SONG = [
  [79, 3], [77, 1],  [77, 2], [74, 2],  [75, 3], [74, 1],  [74, 2], [70, 2],
  [72, 2], [75, 2],  [75, 2], [70, 2],  [72, 2], [69, 2],  [67, 2], [66, 2],
];

export function render() {
  const o = orchestra({
    seconds: 30 * BAR + 7,
    seed: 52,
    force: curve(
      [
        [0, 0.34],
        [2, 0.44],
        [6, 0.62],
        [9.9, 0.74],
        [10, 0.34],
        [14, 0.44],
        [17, 0.4],
        [18, 0.84],
        [22, 0.94],
        [24, 1],
        [26, 0.82],
        [26.3, 0.5],
        [30, 0.2],
      ],
      BAR,
    ),
  });

  for (let bar = 0; bar < 30; bar++) {
    const at = bar * BAR;
    const memory = bar >= 10 && bar < 18;
    const everyone = bar >= 18 && bar < 26;
    const { bass, chord } =
      bar < 2 || bar >= 26 ? GROUND[0] : memory ? MEMORY[bar - 10] : GROUND[(bar - 2) % 8];
    const last = bar >= 28;

    if (memory) {
      o.play('cellos', bass, at, BAR, { attack: 0.3, release: 0.5 });
      o.play('basses', bass - 12, at, BAR, { attack: 0.3, release: 0.5, lift: 0.7 });
      for (const note of chord) {
        o.play('violas', note, at, BAR, { attack: 0.5, release: 0.6, lift: 0.8, gain: 0.2 });
      }
      // The piano breaks the chord, a note on every half beat after the first.
      const steps = [bass, chord[0], chord[1], chord[0] + 12, chord[1], chord[0]];
      steps.forEach((note, k) => o.piano(note, at + (k ? k / 2 + 0.5 : 0) * BEAT, k ? 0.3 : 0.4));
      continue;
    }

    // The step: heavy, lighter, lighter, with a short one before the next bar.
    const steps = last
      ? [[0, 1.4, 1]]
      : [
          [0, 1.4, 1.1],
          [2, 0.8, 0.95],
          [3, 0.6, 0.9],
          [3.75, 0.2, 0.75],
        ];
    const near = last ? 0.45 : bar >= 26 ? 0.75 : 1;
    for (const [beat, beats, lift] of steps) {
      const how = { attack: 0.06, release: last ? 0.8 : 0.3, lift };
      o.play('basses', bass - 12, at + beat * BEAT, beats * BEAT, { ...how, gain: 0.36 * near });
      o.play('cellos', bass, at + beat * BEAT, beats * BEAT, { ...how, gain: 0.25 * near });
    }
    const strokes = last
      ? [
          [0, 0.8],
          [1.75, 0.35],
          [2, 0.6],
        ]
      : [
          [0, 1],
          [1.75, 0.4],
          [2, 0.7],
          [3, 0.55],
          [3.75, 0.45],
        ];
    for (const [beat, strength] of strokes) o.drum(bass, at + beat * BEAT, strength * near);
    if (!last) for (const note of [bass - 12, bass]) o.piano(note, at, everyone ? 0.85 : 0.5);

    if ((bar >= 4 && bar < 10) || everyone) {
      for (const note of chord) {
        const how = { attack: everyone ? 0.07 : 0.16, release: 0.35, lift: everyone ? 0.95 : 0.7 };
        o.play('trombones', note - 12, at, 1.7 * BEAT, how);
        o.play('trombones', note - 12, at + 2 * BEAT, 1.7 * BEAT, { ...how, lift: how.lift * 0.9 });
      }
    }
    if (everyone) {
      // Violas drive it on, long-short-short.
      for (let beat = 0; beat < 4; beat++) {
        [0, 0.5, 0.75].forEach((part, k) => {
          const note = chord[(beat + k) % 3];
          o.stroke('violas', note, at + (beat + part) * BEAT, { lift: k ? 0.8 : 1.05, gain: 0.3 });
        });
      }
    }
  }

  o.line('solo', MARCH, 2 * BAR, BEAT, { shift: -12, lift: 1.15 });
  o.line('violas', MARCH, 2 * BAR, BEAT, { shift: -12, lift: 0.95, gain: 0.2 });
  o.line('violins', SONG, 10 * BAR, BEAT, { lift: 1.15, attack: 0.22 });
  o.line('violins', SONG.slice(9), 14 * BAR + 2 * BEAT, BEAT, { shift: -12, gain: 0.16 });
  o.roll(38, 17 * BAR, BAR, 0.08, 0.8);

  o.line('horns', MARCH, 18 * BAR, BEAT, { shift: -12, lift: 1.05, gain: 0.32 });
  o.line('solo', MARCH, 18 * BAR, BEAT, { shift: -12 });
  o.line('violins', ABOVE, 18 * BAR, BEAT, { gain: 0.28 });
  o.line('violins', ABOVE, 18 * BAR, BEAT, { shift: -12, gain: 0.2, pan: -0.1 });

  // Walking off: the first bar of the melody, twice, and an open fifth.
  o.line('horns', MARCH.slice(0, 3), 26 * BAR, BEAT, { shift: -12, lift: 0.9 });
  o.line('solo', MARCH.slice(0, 3), 27 * BAR, BEAT, { shift: -12, lift: 1.2 });
  for (const note of [50, 55, 62]) {
    o.play('violas', note, 28 * BAR, 1.7 * BAR, { attack: 0.9, release: 4, gain: 0.13 });
  }
  o.piano(31, 29 * BAR, 0.35);
  return o.finish();
}
