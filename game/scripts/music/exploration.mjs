// "A Letter to Earth", a chorale in D minor: the exploration piece. 50 beats a minute, 24 bars of 4/4,
// 115.2 seconds.
//
//   bars 1-8     low strings, the melody in the cellos, single low piano notes
//   bars 9-16    violins take the line, horns fill the middle; the high point is bar 15
//   bars 17-24   the bass walks down step by step under a sparse piano line, a horn answers,
//                and an open cadence leads back to bar 1
//
// `render(undefined, { ending: true })` plays it once instead: the open cadence resolves to D major,
// and the hall dies away in the last bar.
import * as d from './dsp.mjs';

const BEAT = 60 / 50;
const BARS = 24;

// One line per part: [note, beats]. 0 is a rest. Each line adds up to 96 beats.
// prettier-ignore
const BASS = [
  [50, 4], [46, 4], [43, 4], [45, 4], [50, 4], [48, 4], [46, 2], [43, 2], [45, 4],
  [50, 4], [46, 4], [41, 4], [48, 4], [46, 4], [39, 4], [45, 4], [38, 4],
  [46, 4], [45, 4], [43, 4], [41, 4], [39, 4], [38, 4], [45, 8],
];
// prettier-ignore
const VIOLA_LOW = [
  [53, 12], [52, 4], [53, 4], [52, 4], [53, 2], [50, 2], [52, 4],
  [57, 4], [58, 4], [57, 4], [55, 4], [58, 8], [57, 2], [55, 2], [57, 4],
  [57, 4], [53, 8], [57, 4], [55, 8], [57, 8],
];
// prettier-ignore
const VIOLA_HIGH = [
  [57, 8], [58, 4], [57, 8], [55, 4], [58, 4], [57, 4],
  [62, 8], [60, 8], [62, 4], [63, 4], [62, 2], [61, 2], [62, 4],
  [62, 4], [60, 4], [58, 4], [62, 4], [58, 8], [62, 4], [61, 4],
];
// prettier-ignore
const VIOLIN_2 = [
  [0, 32],
  [65, 12], [64, 4], [67, 8], [65, 2], [64, 2], [66, 4],
  [0, 32],
];
// prettier-ignore
const MELODY_CELLO = [
  [62, 3], [64, 1], [65, 2.5], [64, 0.5], [62, 1], [67, 3], [65, 1], [62, 2], [61, 2],
  [69, 3], [67, 1], [64, 3], [65, 1], [65, 2], [62, 2], [64, 4],
  [0, 64],
];
// prettier-ignore
const MELODY_VIOLIN = [
  [0, 32],
  [74, 3], [76, 1], [77, 3], [74, 1], [72, 3], [74, 1], [76, 3], [77, 1],
  [79, 3], [77, 1], [75, 2], [79, 2], [77, 2], [76, 1], [73, 1], [74, 4],
  [0, 32],
];
// prettier-ignore
const HORN = [
  [0, 32],
  [57, 4], [58, 4], [57, 4], [55, 4], [58, 8], [57, 4], [57, 4],
  [0, 16], [55, 4], [58, 4], [62, 4], [61, 4],
];
// Piano: [bar, beat, note, strength].
// prettier-ignore
const PIANO = [
  [0, 0, 38, 0.5], [0, 0, 26, 0.45], [2, 0, 43, 0.4], [2, 0, 31, 0.4],
  [4, 0, 38, 0.5], [4, 0, 26, 0.45], [6, 2, 43, 0.4], [6, 2, 31, 0.4],
  [16, 0, 69, 0.55], [16, 2, 74, 0.6], [17, 0, 72, 0.6], [17, 3, 69, 0.45],
  [18, 0, 70, 0.55], [18, 2, 69, 0.5], [19, 0, 65, 0.5], [19, 2, 69, 0.5],
  [20, 0, 67, 0.5], [20, 2, 70, 0.55], [20, 3, 74, 0.5], [21, 0, 70, 0.5], [21, 2, 67, 0.45],
  [22, 0, 62, 0.45], [22, 2, 64, 0.4], [23, 1, 57, 0.4],
  [16, 0, 46, 0.4], [17, 0, 45, 0.35], [18, 0, 43, 0.4], [19, 0, 41, 0.35],
  [20, 0, 39, 0.4], [21, 0, 38, 0.4], [22, 0, 33, 0.4],
];

// How strongly the orchestra plays, bar by bar.
const FORCE = [
  0.36, 0.42, 0.5, 0.42, 0.52, 0.5, 0.46, 0.38, 0.5, 0.56, 0.58, 0.66, 0.76, 0.88, 0.94, 0.7, 0.42,
  0.38, 0.4, 0.36, 0.42, 0.4, 0.38, 0.34,
];
const forceAt = (seconds, force) => {
  const bars = force.length;
  const x = ((seconds / (4 * BEAT)) % bars) + (seconds < 0 ? bars : 0);
  const i = Math.floor(x) % bars;
  return force[i] + (force[(i + 1) % bars] - force[i]) * (x - Math.floor(x));
};

// Bars 25 to 27, only in the version that ends: one long D major chord, then the hall alone.
const ENDING = {
  bass: [
    [38, 7.5],
    [0, 4.5],
  ],
  violaLow: [
    [57, 7.5],
    [0, 4.5],
  ],
  violaHigh: [
    [62, 7.5],
    [0, 4.5],
  ],
  violin2: [
    [66, 7],
    [0, 5],
  ],
  horn: [
    [62, 5],
    [0, 7],
  ],
  piano: [
    [24, 0, 38, 0.45],
    [24, 0, 26, 0.4],
    [24, 2, 69, 0.35],
    [25, 0, 74, 0.3],
  ],
  force: [0.4, 0.3, 0.08],
};

// How loud each instrument is in the final mix.
const MIX = {
  violins: 0.6,
  violas: 0.68,
  cellos: 0.72,
  solo: 0.7,
  basses: 0.54,
  horns: 0.6,
  piano: 0.95,
  timpani: 0.5,
  hall: 1.05,
};

/** `tap(name, bus, gain)` is called with every instrument, for measuring. */
export function render(tap, { ending = false } = {}) {
  const more = ending ? ENDING : null;
  const bars = BARS + (more ? more.force.length : 0);
  const length = Math.round(bars * 4 * BEAT * d.SR);
  const force = more ? [...FORCE, ...more.force] : FORCE;
  const add = (line, extra) => (extra ? [...line, ...extra] : line);
  const make = () => new d.Bus(length);
  const layers = Object.fromEntries(Object.keys(MIX).map((name) => [name, make()]));
  let seed = 100;

  const play = (bus, line, o) => {
    let beat = 0;
    for (const [note, beats] of line) {
      if (note) {
        const start = beat * BEAT;
        d.ensemble(bus, {
          seed: seed++,
          note: note + (o.shift ?? 0),
          start,
          hold: beats * BEAT - 0.05,
          // Each long note breathes: it grows a little towards its middle.
          force: (t) =>
            forceAt(start + t, force) *
            (o.lift ?? 1) *
            (0.86 + 0.2 * Math.sin(Math.PI * d.clamp(t / (beats * BEAT), 0, 1))),
          ...o,
        });
      }
      beat += beats;
    }
  };

  const slow = { attack: 0.55, release: 0.9, scatter: 0.09 };
  const line = { attack: 0.22, release: 0.5, scatter: 0.05, vibrato: 16 };
  play(layers.basses, add(BASS, more?.bass), {
    ...slow,
    shift: -12,
    players: 4,
    cutoff: 520,
    gain: 0.34,
    pan: 0.35,
  });
  play(layers.cellos, add(BASS, more?.bass), {
    ...slow,
    players: 6,
    cutoff: 1100,
    gain: 0.2,
    pan: 0.4,
  });
  play(layers.violas, add(VIOLA_LOW, more?.violaLow), {
    ...slow,
    players: 6,
    cutoff: 1700,
    gain: 0.17,
    pan: 0.15,
  });
  play(layers.violas, add(VIOLA_HIGH, more?.violaHigh), {
    ...slow,
    players: 6,
    cutoff: 1900,
    gain: 0.17,
    pan: -0.05,
  });
  play(layers.violins, add(VIOLIN_2, more?.violin2), {
    ...slow,
    players: 7,
    cutoff: 2300,
    gain: 0.15,
    pan: -0.3,
  });
  play(layers.solo, MELODY_CELLO, {
    ...line,
    players: 7,
    cutoff: 2100,
    gain: 0.27,
    pan: 0.3,
    lift: 1.25,
  });
  play(layers.violins, MELODY_VIOLIN, {
    ...line,
    players: 9,
    cutoff: 3100,
    gain: 0.27,
    pan: -0.4,
    lift: 1.05,
  });
  // The same line an octave lower gives the violins weight.
  play(layers.solo, MELODY_VIOLIN, {
    ...line,
    shift: -12,
    players: 5,
    cutoff: 2000,
    gain: 0.19,
    pan: 0.25,
  });
  play(layers.horns, add(HORN, more?.horn), {
    brass: true,
    attack: 0.3,
    release: 0.5,
    scatter: 0.04,
    players: 4,
    spread: 4,
    vibrato: 2,
    bow: 0.004,
    gain: 0.24,
    pan: -0.2,
    width: 0.15,
    lift: 0.85,
  });

  const random = d.rng(77);
  for (const [bar, beat, note, strength] of add(PIANO, more?.piano)) {
    d.piano(layers.piano, {
      seed: seed++,
      note,
      strength,
      start: (bar * 4 + beat) * BEAT + 0.03 + (random() - 0.5) * 0.03,
      gain: 0.42,
      pan: (note - 60) * 0.012,
    });
  }
  d.roll(layers.timpani, {
    seed: 9,
    note: 45,
    start: 13.5 * 4 * BEAT,
    length: 6 * BEAT,
    gain: 0.5,
    force: (x) => 0.12 + 0.5 * x * x,
  });
  d.timpano(layers.timpani, { seed: 8, note: 38, start: 60 * BEAT, gain: 0.6, strength: 0.5 });
  d.timpano(layers.timpani, { seed: 7, note: 38, start: 0, gain: 0.6, strength: 0.28 });

  tone(layers);
  const send = make()
    .mix(layers.violins, 0.5)
    .mix(layers.violas, 0.5)
    .mix(layers.cellos, 0.4)
    .mix(layers.solo, 0.5)
    .mix(layers.basses, 0.25)
    .mix(layers.horns, 0.75)
    .mix(layers.piano, 0.55)
    .mix(layers.timpani, 0.6);
  layers.hall = d.reverb(send, {
    seconds: 4.2,
    size: 1.3,
    damping: 0.4,
    lowCut: 110,
    preDelay: 0.035,
    seed: 31,
  });

  const out = make();
  for (const [name, bus] of Object.entries(layers)) {
    tap?.(name, bus, MIX[name]);
    out.mix(bus, MIX[name]);
  }
  d.eq(out, [{ type: 'highpass', f: 30 }]);
  return d.compress(out, { threshold: -18, ratio: 1.4, attack: 0.15, release: 1 });
}

/** The wooden bodies and brass bells: fixed resonances that every note passes through. */
export function tone({ violins, violas, cellos, solo, basses, horns }) {
  d.eq(violins, [
    { type: 'highpass', f: 180 },
    { type: 'peak', f: 290, gain: 3, q: 2.5 },
    { type: 'peak', f: 520, gain: 2.5, q: 2 },
    { type: 'peak', f: 1100, gain: -2.5, q: 1.2 },
    { type: 'peak', f: 2500, gain: 3, q: 1.2 },
    { type: 'lowpass', f: 7000 },
  ]);
  d.eq(violas, [
    { type: 'highpass', f: 120 },
    { type: 'peak', f: 230, gain: 3, q: 2.5 },
    { type: 'peak', f: 420, gain: 2, q: 2 },
    { type: 'peak', f: 1000, gain: -2, q: 1.2 },
    { type: 'peak', f: 2000, gain: 2, q: 1.2 },
  ]);
  for (const bus of [cellos, solo]) {
    d.eq(bus, [
      { type: 'highpass', f: 60 },
      { type: 'peak', f: 110, gain: 2, q: 2.5 },
      { type: 'peak', f: 220, gain: 2.5, q: 2.5 },
      { type: 'peak', f: 650, gain: -2, q: 1.2 },
      { type: 'peak', f: 1500, gain: 2.5, q: 1.4 },
    ]);
  }
  d.eq(basses, [{ type: 'peak', f: 95, gain: 2, q: 2 }]);
  d.eq(horns, [
    { type: 'peak', f: 450, gain: 4, q: 1.6 },
    { type: 'lowpass', f: 2600 },
  ]);
}
