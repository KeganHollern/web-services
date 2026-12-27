// "Ardavan", a passacaglia in C minor: the battle piece. 96 beats a minute, 48 bars of 3/4, 90 seconds.
//
// A passacaglia is an old form in which the same eight bars of bass come round again and again
// while everything above them changes. It keeps moving without a drum kit, and it loops by nature.
//
//   bars 1-8     the bass line alone: low strings, piano, soft kettledrum, then trombones
//   bars 9-16    a restless figure in the violas, a high held line in the violins
//   bars 17-24   a long melody for horns and cellos
//   bars 25-32   everyone; the violins add a second melody above the first
//   bars 33-40   suddenly quiet: trembling strings and piano, then a long build
//   bars 41-48   everyone again, and back to the bare bass
//
// With `once` it doesn't loop: four more bars bring it to rest on C minor, and the hall rings out.
import * as d from './dsp.mjs';
import { tone } from './exploration.mjs';

const BEAT = 60 / 96;
const BAR = 3 * BEAT;
const LENGTH = 48 * 90000;
const ENDING = 4 * 90000 + 5 * 48000;

// The eight bars that repeat: bass note and the three upper notes of each chord.
const GROUND = [
  { bass: 48, chord: [55, 60, 63] }, // C minor
  { bass: 44, chord: [56, 60, 63] }, // A flat
  { bass: 46, chord: [58, 62, 65] }, // B flat
  { bass: 43, chord: [59, 62, 67] }, // G
  { bass: 44, chord: [60, 63, 68] }, // A flat
  { bass: 41, chord: [60, 65, 68] }, // F minor
  { bass: 49, chord: [61, 65, 68] }, // D flat, the dark turn
  { bass: 43, chord: [59, 62, 65] }, // G seventh
];

// Melodies over the eight bars: [note, beats], 24 beats each.
// prettier-ignore
const LOW_MELODY = [
  [60, 2], [62, 1], [63, 3], [62, 2], [65, 1], [62, 3],
  [63, 2], [60, 1], [68, 2], [67, 1], [65, 3], [62, 2], [59, 1],
];
// prettier-ignore
const HIGH_MELODY = [
  [79, 3], [80, 2], [79, 1], [77, 3], [79, 1], [77, 1], [74, 1],
  [75, 3], [77, 2], [79, 1], [80, 3], [79, 2], [77, 1],
];

// How strongly everyone plays at the start of each group of eight bars, and at its end.
const FORCE = [
  [0.34, 0.5],
  [0.48, 0.62],
  [0.6, 0.76],
  [0.82, 0.98],
  [0.3, 0.8],
  [0.92, 0.86],
];
const forceAt = (seconds) => {
  const x = d.clamp(seconds / (8 * BAR), 0, 5.9999);
  const [from, to] = FORCE[Math.floor(x)];
  const part = x - Math.floor(x);
  return from + (to - from) * (Math.floor(x) === 4 ? part * part : part);
};

// How loud each instrument is in the final mix.
const MIX = {
  violins: 0.66,
  violas: 0.9,
  cellos: 0.68,
  solo: 0.74,
  basses: 0.56,
  horns: 0.62,
  trombones: 0.72,
  piano: 0.4,
  timpani: 0.58,
  hall: 1,
};

/** `tap(name, bus, gain)` is called with every instrument, for measuring. */
export function render(tap, { once = false } = {}) {
  const make = () => new d.Bus(once ? LENGTH + ENDING : LENGTH);
  const layers = Object.fromEntries(Object.keys(MIX).map((name) => [name, make()]));
  const random = d.rng(96);
  let seed = 100;

  const note = (bus, pitch, start, beats, o) =>
    d.ensemble(bus, {
      seed: seed++,
      note: pitch,
      start,
      hold: beats * BEAT - 0.04,
      attack: 0.14,
      release: 0.35,
      scatter: 0.04,
      force: (t) => forceAt(start + t) * (o.lift ?? 1),
      ...o,
    });
  const melody = (bus, line, bar, o) => {
    let beat = 0;
    for (const [pitch, beats] of line) {
      note(bus, pitch + (o.shift ?? 0), bar * BAR + beat * BEAT, beats, { vibrato: 16, ...o });
      beat += beats;
    }
  };

  for (let bar = 0; bar < 48; bar++) {
    const group = Math.floor(bar / 8);
    const { bass, chord } = GROUND[bar % 8];
    const at = bar * BAR;
    const everyone = group === 3 || group === 5;
    const hushed = group === 4;
    const low = bass - 12 < 28 ? bass : bass - 12;

    // The bass line. Bowed long at first; two bows a bar (2+1) once the music is moving.
    const bows =
      group === 0 || hushed
        ? [[0, 3]]
        : [
            [0, 2],
            [2, 1],
          ];
    for (const [beat, beats] of bows) {
      const o = { attack: 0.09, lift: hushed ? 0.8 : 1.05 };
      note(layers.basses, low, at + beat * BEAT, beats, {
        ...o,
        players: 4,
        cutoff: 620,
        gain: 0.36,
        pan: 0.35,
      });
      note(layers.cellos, bass, at + beat * BEAT, beats, {
        ...o,
        players: 6,
        cutoff: 1500,
        gain: 0.25,
        pan: 0.4,
      });
    }

    // Restless figure: short bows on the notes of the chord. The accents switch between three
    // groups of two and two groups of three from bar to bar, which keeps it on edge.
    if (group > 0 && !(hushed && bar < 36)) {
      const accents = bar % 2 ? [0, 3] : [0, 2, 4];
      const figure = bar % 2 ? [0, 1, 2, 0, 2, 1] : [0, 2, 1, 2, 0, 1];
      for (let k = 0; k < 6; k++) {
        const strong = accents.includes(k);
        const times = everyone ? 2 : 1;
        for (let half = 0; half < times; half++) {
          const start = at + (k / 2 + half / 4) * BEAT + random() * 0.008;
          const o = {
            attack: 0.022,
            hold: 0.07,
            release: everyone ? 0.09 : 0.13,
            scatter: 0.012,
            vibrato: 0,
            lift: (strong && !half ? 1.15 : 0.78) * (hushed ? 0.8 : 1),
          };
          d.ensemble(layers.violas, {
            seed: seed++,
            note: chord[figure[k]],
            start,
            players: 6,
            cutoff: 2300,
            gain: 0.3,
            pan: 0.1,
            ...o,
            force: () => d.clamp(forceAt(start) * o.lift, 0, 1),
          });
          if (group > 1 && !half) {
            d.ensemble(layers.cellos, {
              seed: seed++,
              note: chord[figure[(k + 3) % 6]] - 12,
              start,
              players: 5,
              cutoff: 1700,
              gain: 0.24,
              pan: 0.45,
              ...o,
              force: () => d.clamp(forceAt(start) * o.lift, 0, 1),
            });
          }
        }
      }
    }

    // Violins: a held line in bars 9-24, trembling bows in the quiet part.
    if (group === 1 || group === 2) {
      note(layers.violins, chord[2] + 12, at, 3, {
        players: 7,
        cutoff: 2500,
        gain: 0.15,
        pan: -0.35,
        attack: 0.4,
        lift: 0.8,
      });
    }
    if (hushed) {
      for (let k = 0; k < 24; k++) {
        const start = at + (k * BEAT) / 8;
        for (const [pitch, pan] of [
          [chord[1] + 12, -0.2],
          [chord[2] + 12, -0.5],
        ]) {
          d.ensemble(layers.violins, {
            seed: seed++,
            note: pitch,
            start,
            attack: 0.02,
            hold: 0.05,
            release: 0.05,
            scatter: 0.02,
            vibrato: 0,
            players: 5,
            cutoff: 2300,
            gain: 0.14,
            pan,
            force: () => forceAt(start) * (0.8 + 0.2 * random()),
          });
        }
      }
    }

    // Trombones: chords low in their range, held through the bar.
    if ((group === 0 && bar >= 4) || everyone || (group === 2 && bar % 8 >= 4)) {
      chord.forEach((pitch, i) =>
        note(layers.trombones, pitch - 12, at, everyone ? 2.6 : 3, {
          brass: true,
          attack: everyone ? 0.07 : 0.3,
          release: 0.3,
          players: 2,
          spread: 4,
          vibrato: 1,
          bow: 0.004,
          gain: 0.2,
          pan: 0.3 + i * 0.12,
          width: 0.08,
          lift: everyone ? 0.95 : 0.75,
        }),
      );
    }

    // Piano: the bass line in octaves, and single high notes in the quiet part.
    const strength = d.clamp(forceAt(at) * 0.95, 0.3, 0.9);
    if (group === 0 || everyone || hushed) {
      for (const pitch of [bass - 12, bass]) {
        d.piano(layers.piano, {
          seed: seed++,
          note: pitch,
          strength,
          start: at,
          gain: 0.4,
          pan: -0.15,
        });
      }
    }
    if (hushed && bar < 38) {
      d.piano(layers.piano, {
        seed: seed++,
        note: chord[bar % 3] + 12,
        strength: 0.45,
        start: at + 1.5 * BEAT,
        gain: 0.42,
        pan: 0.1,
      });
    }

    // Kettledrums follow the bass note.
    const strokes = [
      [[0, 0.5]],
      [[0, 0.7], [2.5, 0.35]],
      [[0, 0.8], [1.5, 0.4], [2.5, 0.5]],
      [[0, 1], [1.5, 0.55], [2, 0.5], [2.5, 0.65]],
      [[0, 0.5]],
      [[0, 1], [1.5, 0.55], [2, 0.5], [2.5, 0.65]],
    ][group]; // prettier-ignore
    for (const [beat, v] of strokes) {
      d.timpano(layers.timpani, {
        seed: seed++,
        note: bass,
        start: at + beat * BEAT,
        gain: 0.42,
        strength: d.clamp(v * (0.45 + 0.6 * forceAt(at)), 0, 1),
        pan: -0.1,
      });
    }
  }

  // Melodies.
  const horns = {
    brass: true,
    players: 4,
    spread: 4,
    vibrato: 3,
    bow: 0.004,
    gain: 0.3,
    pan: -0.25,
    width: 0.15,
    attack: 0.11,
  };
  const cellos = { players: 7, cutoff: 2300, gain: 0.26, pan: 0.3, lift: 1.1 };
  const violins = { players: 10, cutoff: 3400, gain: 0.3, pan: -0.4 };
  for (const bar of [16, 24, 40]) {
    melody(layers.horns, LOW_MELODY, bar, horns);
    melody(layers.solo, LOW_MELODY, bar, cellos);
    if (bar === 16) continue;
    melody(layers.violins, HIGH_MELODY, bar, violins);
    melody(layers.violins, HIGH_MELODY, bar, { ...violins, shift: -12, pan: -0.1, gain: 0.2 });
  }

  if (once) {
    // The last chord: everyone, held for two bars and let go. The drum has the last word.
    const at = 48 * BAR;
    const fall = (t) => 0.85 * Math.exp(-t / 3.2);
    const last = { hold: 2 * BAR, attack: 0.08, release: 2.2, force: fall, vibrato: 8 };
    const strings = { ...last, players: 7 };
    d.ensemble(layers.basses, { ...strings, seed: 900, note: 36, start: at, cutoff: 620, gain: 0.36, pan: 0.35 }); // prettier-ignore
    d.ensemble(layers.cellos, { ...strings, seed: 901, note: 48, start: at, cutoff: 1500, gain: 0.25, pan: 0.4 }); // prettier-ignore
    [55, 60, 63].forEach((note, i) => {
      d.ensemble(layers.violas, { ...strings, seed: 902 + i, note, start: at, cutoff: 2000, gain: 0.2, pan: 0.1 }); // prettier-ignore
      d.ensemble(layers.trombones, { ...last, seed: 906 + i, note: note - 12, start: at, brass: true, players: 2, spread: 4, vibrato: 1, bow: 0.004, gain: 0.2, pan: 0.3 + i * 0.12, width: 0.08 }); // prettier-ignore
    });
    [67, 72].forEach(
      (note, i) =>
      d.ensemble(layers.violins, { ...strings, seed: 910 + i, note, start: at, cutoff: 2800, gain: 0.22, pan: -0.35 }), // prettier-ignore
    );
    d.ensemble(layers.horns, { ...last, seed: 912, note: 60, start: at, brass: true, players: 4, spread: 4, bow: 0.004, gain: 0.28, pan: -0.25, width: 0.15 }); // prettier-ignore
    [36, 48].forEach(
      (note, i) =>
      d.piano(layers.piano, { seed: 914 + i, note, strength: 0.85, start: at, gain: 0.4, pan: -0.15 }), // prettier-ignore
    );
    for (const [bar, strength] of [
      [48, 0.95],
      [49, 0.42],
      [50, 0.3],
      [51, 0.2],
    ]) {
      d.timpano(layers.timpani, { seed: 920 + bar, note: 48, start: bar * BAR, gain: 0.42, strength, pan: -0.1 }); // prettier-ignore
    }
  }

  // Rolls into the two big arrivals, and a last one that fades into the start.
  for (const [bar, bars, from, to] of [
    [23, 1, 0.2, 0.7],
    [38, 2, 0.12, 0.85],
    [47, 1, once ? 0.3 : 0.6, once ? 0.8 : 0.15],
  ]) {
    d.roll(layers.timpani, {
      seed: 500 + bar,
      note: 43,
      start: bar * BAR,
      length: bars * BAR,
      gain: 0.42,
      force: (x) => from + (to - from) * x ** 1.5,
      pan: -0.1,
    });
  }

  tone(layers);
  d.eq(layers.trombones, [
    { type: 'peak', f: 520, gain: 3, q: 1.4 },
    { type: 'lowpass', f: 3600 },
  ]);
  const send = make()
    .mix(layers.violins, 0.45)
    .mix(layers.violas, 0.4)
    .mix(layers.cellos, 0.35)
    .mix(layers.solo, 0.45)
    .mix(layers.basses, 0.2)
    .mix(layers.horns, 0.7)
    .mix(layers.trombones, 0.6)
    .mix(layers.piano, 0.4)
    .mix(layers.timpani, 0.5);
  layers.hall = d.reverb(send, {
    seconds: 2.7,
    size: 1.15,
    damping: 0.4,
    lowCut: 130,
    preDelay: 0.028,
    seed: 77,
  });

  const out = make();
  for (const [name, bus] of Object.entries(layers)) {
    tap?.(name, bus, MIX[name]);
    out.mix(bus, MIX[name]);
  }
  d.eq(out, [{ type: 'highpass', f: 32 }]);
  return d.compress(out, { threshold: -16, ratio: 1.7, attack: 0.05, release: 0.4 });
}
