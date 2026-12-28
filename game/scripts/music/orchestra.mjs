// The orchestra of battle.mjs, set up once for pieces that play through and end. Every section has
// its seat, its size and its tone; a piece only says who plays what, when and how.
import * as d from './dsp.mjs';
import { tone } from './exploration.mjs';

const BRASS = { brass: true, spread: 4, bow: 0.004, attack: 0.12 };
const SECTIONS = {
  violins: { players: 10, cutoff: 3100, gain: 0.26, pan: -0.38, vibrato: 14 },
  violas: { players: 7, cutoff: 2200, gain: 0.26, pan: 0.1 },
  cellos: { players: 6, cutoff: 1500, gain: 0.25, pan: 0.4 },
  solo: { players: 6, cutoff: 2200, gain: 0.27, pan: 0.3, vibrato: 16 }, // the cellos' melody
  basses: { players: 4, cutoff: 620, gain: 0.36, pan: 0.35 },
  horns: { ...BRASS, players: 4, vibrato: 3, gain: 0.28, pan: -0.25, width: 0.15 },
  trombones: { ...BRASS, players: 2, vibrato: 1, gain: 0.2, pan: 0.42, width: 0.2 },
};
/** Loudness in the final mix, and how much of each goes into the hall. */
const MIX = {
  violins: [0.66, 0.45],
  violas: [0.9, 0.4],
  cellos: [0.68, 0.35],
  solo: [0.78, 0.45],
  basses: [0.56, 0.2],
  horns: [0.62, 0.7],
  trombones: [0.72, 0.6],
  piano: [0.4, 0.4],
  timpani: [0.58, 0.5],
};

/** `force(seconds)` is how strongly everyone plays at that moment, 0 to 1. */
export function orchestra({ seconds, seed, force }) {
  const make = () => new d.Bus(Math.round(seconds * d.SR));
  const layers = Object.fromEntries(Object.keys(MIX).map((name) => [name, make()]));
  const random = d.rng(seed);
  let next = seed * 1000;

  /** One note, bowed or blown, for `length` seconds. `lift` is against everyone's force. */
  const play = (section, note, start, length, { lift = 1, ...how } = {}) =>
    d.ensemble(layers[section], {
      attack: 0.14,
      release: 0.35,
      scatter: 0.04,
      ...SECTIONS[section],
      ...how,
      seed: next++,
      note,
      start,
      hold: Math.max(0.03, length - 0.04),
      force: (t) => d.clamp(force(start + t) * lift, 0, 1),
    });
  /** A short stroke of the bow. */
  const stroke = (section, note, start, how) =>
    play(section, note, start + random() * 0.008, 0.11, {
      attack: 0.022,
      release: 0.13,
      scatter: 0.012,
      vibrato: 0,
      ...how,
    });

  return {
    play,
    stroke,
    /** Eight quick strokes a beat: strings that tremble. */
    tremble(section, note, start, length, beat, how) {
      for (let t = 0; t < length - 0.01; t += beat / 8) {
        play(section, note, start + t, 0.09, {
          attack: 0.02,
          release: 0.05,
          scatter: 0.02,
          vibrato: 0,
          ...how,
          lift: (how?.lift ?? 1) * (0.8 + 0.2 * random()),
        });
      }
    },
    /** A melody: [note, beats] one after the other, 0 is a rest. */
    line(section, notes, start, beat, { shift = 0, ...how } = {}) {
      let at = start;
      for (const [note, beats] of notes) {
        if (note) play(section, note + shift, at, beats * beat, how);
        at += beats * beat;
      }
    },
    piano: (note, start, strength, pan = -0.15) =>
      d.piano(layers.piano, { seed: next++, note, start, strength, gain: 0.4, pan }),
    drum: (note, start, strength) =>
      d.timpano(layers.timpani, {
        seed: next++,
        note,
        start,
        strength: d.clamp(strength * (0.45 + 0.6 * force(start)), 0, 1),
        gain: 0.42,
        pan: -0.1,
      }),
    roll: (note, start, length, from, to) =>
      d.roll(layers.timpani, {
        seed: next++,
        note,
        start,
        length,
        gain: 0.42,
        force: (x) => from + (to - from) * x ** 1.5,
        pan: -0.1,
      }),
    /** Puts everybody in the hall. */
    finish({ hall = 2.7, threshold = -16 } = {}) {
      tone(layers);
      d.eq(layers.trombones, [
        { type: 'peak', f: 520, gain: 3, q: 1.4 },
        { type: 'lowpass', f: 3600 },
      ]);
      const send = make();
      const out = make();
      for (const [name, [loud, wet]] of Object.entries(MIX)) {
        out.mix(layers[name], loud);
        send.mix(layers[name], wet);
      }
      out.mix(
        d.reverb(send, {
          seconds: hall,
          size: 1.15,
          damping: 0.4,
          lowCut: 130,
          preDelay: 0.028,
          seed,
        }),
      );
      d.eq(out, [{ type: 'highpass', f: 32 }]);
      return d.compress(out, { threshold, ratio: 1.7, attack: 0.05, release: 0.4 });
    },
  };
}

/** Straight lines between [bar, force] points. */
export const curve = (points, bar) => (seconds) => {
  const x = seconds / bar;
  const i = points.findIndex(([at]) => at > x);
  if (i <= 0) return points[i === 0 ? 0 : points.length - 1][1];
  const [[a, from], [b, to]] = [points[i - 1], points[i]];
  return from + ((to - from) * (x - a)) / (b - a);
};
