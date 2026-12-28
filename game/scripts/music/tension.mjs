// "On Expiry": the tension piece. 63 beats a minute, 28 bars of 4/4, D minor, about 1:55.
//
// The armistice has an article headed "On expiry" with no text under it. The piece is built the
// same way: a pulse that never stops, a bass line on its way somewhere (the one from the battle
// piece, a step higher), and a melody that is left standing before its last note. The melody is
// the march of the war piece, heard here for the first time.
//
//   bars 1-8     the pulse on one low note; chords grow out of it and sink back
//   bars 9-16    the bass begins to walk, the cellos sing the melody and don't finish it
//   bars 17-24   the bass stands still on A; horns, trembling violins, a drum that comes nearer
//   bars 25-28   the pulse alone, slower, and the first notes of the melody once more
import { curve, orchestra } from './orchestra.mjs';

const BEAT = 60 / 63;
const BAR = 4 * BEAT;

const GROUND = [
  { bass: 38, chord: [57, 62, 65] }, // D minor
  { bass: 34, chord: [58, 62, 65] }, // B flat
  { bass: 36, chord: [55, 60, 64] }, // C
  { bass: 33, chord: [57, 61, 64] }, // A
  { bass: 34, chord: [58, 62, 65] }, // B flat
  { bass: 31, chord: [58, 62, 67] }, // G minor
  { bass: 39, chord: [58, 63, 67] }, // E flat, the dark turn
  { bass: 33, chord: [57, 62, 64] }, // A, with a D that should fall and doesn't
];

// prettier-ignore
const MELODY = [
  [62, 1.5], [62, 0.5], [65, 2],  [65, 1.5], [64, 0.5], [62, 2],
  [64, 1.5], [65, 0.5], [67, 2],  [69, 1], [67, 1], [64, 2],
  [65, 1.5], [67, 0.5], [70, 2],  [69, 1], [67, 1], [70, 1], [67, 1],
  [67, 1.5], [65, 0.5], [63, 2],  [64, 3.5],
];

export function render() {
  const o = orchestra({
    seconds: 28 * BAR + 8,
    seed: 14,
    force: curve(
      [
        [0, 0.2],
        [8, 0.34],
        [12, 0.46],
        [16, 0.34],
        [20, 0.45],
        [23.9, 0.88],
        [24, 0.3],
        [28, 0.14],
      ],
      BAR,
    ),
  });

  for (let bar = 0; bar < 28; bar++) {
    const at = bar * BAR;
    const walking = bar >= 8 && bar < 16;
    const waiting = bar >= 16;
    const bass = walking ? GROUND[bar - 8].bass : waiting ? 33 : 38;

    // The pulse: two strokes and a breath, like a heart. It thickens while the bass stands on A.
    const beats = bar < 26 ? [0, 0.5, 2, 2.5] : [0, 0.5];
    for (const beat of beats) {
      const lift = beat % 1 ? 0.8 : 1.15;
      o.stroke('basses', bass, at + beat * BEAT, { lift, release: 0.22 });
      o.stroke('cellos', bass + 12, at + beat * BEAT, { lift, release: 0.18 });
    }
    if (bar >= 18 && bar < 24) {
      for (let k = 0; k < 8; k++) {
        const note = [57, 58, 57, 62][k % 4];
        o.stroke('violas', note, at + (k / 2) * BEAT, { lift: k % 4 ? 0.7 : 0.95 });
      }
    }
    if (bar % 2 === 0 || waiting) o.drum(waiting ? 45 : 38, at, bar < 24 ? 0.42 : 0.34);
    if (bar % 4 === 0 && bar < 24) o.piano(bass, at, 0.42);

    // Held basses under the walking line.
    if (walking) {
      o.play('basses', bass, at, BAR, { attack: 0.3, lift: 0.7 });
      GROUND[bar - 8].chord.forEach((note) =>
        o.play('violas', note, at, BAR, { attack: 0.5, release: 0.6, lift: 0.7, gain: 0.17 }),
      );
    }
  }

  // Chords that rise out of the pulse and go under again.
  for (const [bar, notes] of [
    [2, [57, 62]],
    [4, [57, 63]],
    [6, [58, 62, 65]],
  ]) {
    for (const note of notes) {
      o.play('violas', note, bar * BAR, 1.25 * BAR, { attack: 2.2, release: 2.4, lift: 1.05 });
    }
    o.play('solo', notes[0] - 12, bar * BAR, 1.25 * BAR, { attack: 2.2, release: 2.4, vibrato: 6 });
  }
  o.piano(81, 3 * BAR + 2 * BEAT, 0.3, 0.15);
  o.piano(82, 5 * BAR + 2 * BEAT, 0.3, 0.15);

  o.line('solo', MELODY, 8 * BAR, BEAT, { lift: 1.25 });
  o.play('violins', 81, 12 * BAR, 4 * BAR, { attack: 3, release: 2, lift: 0.55, gain: 0.13 });

  // Over the still bass: a half step in the violins that grows, and horns calling a fifth apart.
  o.tremble('violins', 81, 17 * BAR, 7 * BAR, BEAT, { gain: 0.13, pan: -0.5 });
  o.tremble('violins', 82, 19 * BAR, 5 * BAR, BEAT, { gain: 0.13, pan: -0.2 });
  for (const [bar, low, high] of [
    [16, 57, 64],
    [18, 58, 65],
    [20, 60, 67],
    [22, 61, 69],
  ]) {
    o.play('horns', low, bar * BAR + 2 * BEAT, 2 * BEAT, { lift: 0.8 });
    o.play('horns', high, (bar + 1) * BAR, (bar === 22 ? 3.8 : 3) * BEAT, { lift: 0.85 });
  }
  for (const note of [45, 52, 58]) {
    o.play('trombones', note, 22 * BAR, 1.95 * BAR, { attack: 1.6, release: 0.2, lift: 0.85 });
  }
  o.roll(45, 22 * BAR, 1.97 * BAR, 0.08, 0.7);

  o.line('solo', MELODY.slice(0, 3), 25 * BAR, BEAT, { lift: 1.3, release: 0.8 });
  o.play('solo', 64, 26 * BAR, 1.6 * BAR, { attack: 0.3, release: 3, lift: 1.3 });
  o.play('basses', 33, 27 * BAR, 0.8 * BAR, { attack: 0.6, release: 3.2 });
  o.play('violas', 62, 26.5 * BAR, 1.3 * BAR, { attack: 1.5, release: 3.2, lift: 0.9 });
  return o.finish({ hall: 3 });
}
