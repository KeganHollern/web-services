// The seven sounds of a battle.
//
// Heavy electric guns, heard inside a ship through its hull: the discharge, the blow of the gun
// moving in its mount, and the hull carrying both away. No falling tone anywhere, that is what
// makes a gun sound like a film's ray gun.
//
// Up to thirty ships of a class fire within the same thirtieth of a second, all with the same
// file, so every copy adds up in step. That is why single shots have less deep bass and lower
// peaks than one shot alone would want, and why the most frequent sounds are the shortest.
import {
  add,
  bandpass,
  blast,
  decay,
  drive,
  filter,
  highpass,
  highshelf,
  inRoom,
  lowpass,
  noise,
  peak,
  room,
  shape,
  silence,
  sparks,
  speed,
  strike,
  sweep,
} from './dsp.mjs';

// The inside of a warship: hard walls close by, and a long steel body behind them.
const HULL = room({
  t60: [
    [90, 0.75],
    [220, 0.6],
    [550, 0.42],
    [1300, 0.28],
    [3200, 0.14],
  ],
  first: 0.007,
  echoes: 6,
  seed: 391,
});

// The same steel, heard for longer: something large is coming apart in it.
const HOLD = room({
  t60: [
    [55, 3.2],
    [130, 2.6],
    [320, 1.7],
    [800, 1],
    [2000, 0.5],
  ],
  first: 0.019,
  echoes: 9,
  build: 0.02,
  seed: 322,
});

/** The discharge: a dense crackle that is over almost at once, and a coarse 100 Hz grain in it. */
function discharge(seconds, { low, high, t60, grain, seed }) {
  const arcs = sparks(seconds, (t) => 9000 * 10 ** ((-3 * t) / t60), seed);
  const hiss = shape(noise(seconds, seed + 1), decay(0.0006, t60));
  const mixed = arcs.map((v, i) => v + hiss[i] * 0.5);
  const coarse = shape(mixed, (t) => 0.45 + 0.55 * Math.abs(Math.sin(Math.PI * grain * t)) ** 0.7);
  return filter(coarse, highpass(low), lowpass(high), lowpass(high));
}

/** The air and dust a blast throws up: noise that gets duller as it dies away. */
const cloud = (seconds, { from, to, fall, t60, attack = 0.003, seed }) =>
  shape(
    sweep(noise(seconds, seed), 'lowpass', (t) => to + (from - to) * Math.exp(-t / fall)),
    decay(attack, t60),
  );

function gun({ cut }, o) {
  const x = silence(o.seconds);
  // The blast itself, calculated, with a real one on top for its grain.
  add(x, filter(blast(o.seconds, o.pressure, 0.0006), lowpass(o.bright)), 0.8);
  const bang = speed(cut('fireworks', 393.2095, 0.16), o.bang);
  add(x, shape(filter(bang, lowpass(o.bright * 1.4)), decay(0.0004, o.t60 * 0.7)), 0.9);
  add(x, discharge(o.seconds, o.arc), o.arc.level);
  // The gun kicks back into its mount.
  const mount = speed(cut('hammer', o.blow, 0.7), o.mount);
  const kick = shape(filter(mount, highpass(o.low * 1.5), lowpass(o.bright)), decay(0.001, o.t60));
  add(x, kick, o.kick, 0.005);
  add(x, cloud(o.seconds, o.cloud), o.cloud.level, 0.002);
  if (o.settle) {
    // The largest gun runs back into place.
    const back = speed(cut('hammer', 22.0365, 0.5), o.mount * 0.72);
    add(x, shape(filter(back, lowpass(900)), decay(0.002, 0.4)), o.settle, 0.21);
  }
  const wet = inRoom(x, HULL, { wet: o.room, seconds: o.seconds });
  return drive(filter(wet, highpass(o.low), highpass(o.low * 0.8), ...o.tone), o.drive);
}

const frigate = (tools) =>
  gun(tools, {
    seconds: 0.23,
    pressure: 0.0012,
    bang: 1,
    bright: 2600,
    blow: 16.8575,
    mount: 0.82,
    kick: 0.8,
    t60: 0.13,
    arc: { low: 700, high: 3000, t60: 0.09, grain: 210, level: 1.9, seed: 11 },
    cloud: { from: 2200, to: 300, fall: 0.03, t60: 0.14, level: 0.45, seed: 12 },
    low: 150,
    room: 0.26,
    tone: [peak(420, 3, 0.8), highshelf(3000, -5)],
    drive: 2.6,
  });

const cruiser = (tools) =>
  gun(tools, {
    seconds: 0.46,
    pressure: 0.0028,
    bang: 0.68,
    bright: 1900,
    blow: 25.1575,
    mount: 0.62,
    kick: 0.85,
    t60: 0.32,
    arc: { low: 450, high: 2300, t60: 0.15, grain: 150, level: 1.8, seed: 21 },
    cloud: { from: 1600, to: 180, fall: 0.06, t60: 0.4, level: 0.65, seed: 22 },
    low: 80,
    room: 0.38,
    tone: [peak(240, 2, 0.8), highshelf(2500, -5)],
    drive: 2.2,
  });

const destroyer = (tools) =>
  gun(tools, {
    seconds: 0.95,
    pressure: 0.0058,
    bang: 0.42,
    bright: 1400,
    blow: 33.5225,
    mount: 0.44,
    kick: 0.9,
    t60: 0.85,
    arc: { low: 280, high: 1700, t60: 0.26, grain: 100, level: 1.9, seed: 31 },
    cloud: { from: 1100, to: 95, fall: 0.11, t60: 0.85, level: 0.85, seed: 32 },
    settle: 0.35,
    low: 44,
    room: 0.6,
    tone: [peak(85, 2.5, 0.9), peak(190, 2, 0.8), highshelf(2200, -5)],
    drive: 1.8,
  });

// Armor plate that is bolted down: it answers, but it doesn't ring.
const PLATE = [
  [287, 0.8, 0.14],
  [412, 0.8, 0.13],
  [603, 0.8, 0.11],
  [881, 0.7, 0.09],
  [1270, 0.5, 0.07],
  [1840, 0.35, 0.05],
  [2610, 0.2, 0.035],
];

function impact({ cut }) {
  const seconds = 0.24;
  const x = silence(seconds);
  const blow = speed(cut('hammer', 14.7925, 0.4), 0.9);
  add(x, shape(filter(blow, highpass(220), lowpass(4200)), decay(0.0004, 0.13)), 1);
  add(x, strike(seconds, PLATE, { contact: 0.0004, seed: 41 }), 0.22);
  add(x, filter(blast(seconds, 0.0011, 0.0006), lowpass(2400)), 0.4);
  // A few splinters, thinning out.
  const splinters = sparks(seconds, (t) => 900 * Math.exp(-t / 0.05), 42);
  add(x, filter(splinters, bandpass(2300, 0.8)), 0.7, 0.012);
  const wet = inRoom(x, HULL, { wet: 0.22, seconds });
  return drive(filter(wet, highpass(190), highpass(150), highshelf(4000, -6)), 2.6);
}

function smallExplosion({ cut }) {
  const seconds = 1.35;
  const x = silence(seconds);
  add(x, filter(blast(seconds, 0.0042, 0.0004), lowpass(2200)), 1.1);
  const bang = speed(cut('fireworks', 390.2615, 0.1), 0.62);
  add(x, shape(filter(bang, lowpass(3000)), decay(0.0005, 0.35)), 0.8);
  add(x, cloud(seconds, { from: 2600, to: 150, fall: 0.13, t60: 1.1, seed: 51 }), 1.1);
  // Plates tear off and frames give way, further apart each time.
  const scrap = speed(cut('scrap', 40.99, 1.3), 0.8);
  add(x, shape(filter(scrap, highpass(170), lowpass(3600)), decay(0.04, 1.1)), 1.5, 0.03);
  for (const [at, from, rate, level] of [
    [0.085, 18.9225, 0.7, 0.5],
    [0.19, 28.2925, 0.55, 0.42],
    [0.37, 39.8025, 0.62, 0.26],
  ]) {
    const frame = speed(cut('hammer', from, 0.6), rate);
    add(x, shape(filter(frame, lowpass(2200)), decay(0.001, 0.5)), level, at);
  }
  const wet = inRoom(x, HOLD, { wet: 0.4, seconds });
  return drive(
    filter(wet, highpass(52), highpass(42), peak(120, 2, 0.8), highshelf(3000, -4)),
    1.9,
  );
}

/** Steel under more load than it can carry: it slips in small jerks, faster and slower. */
function groan(seconds, seed) {
  const x = new Float64Array(silence(seconds).l.length);
  const wander = filter(noise(seconds, seed), lowpass(2.5));
  let most = 0;
  for (const v of wander) most = Math.max(most, Math.abs(v));
  let phase = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / x.length;
    phase += (31 + 13 * Math.sin(Math.PI * t) + (11 * wander[i]) / most) / 48000;
    if (phase >= 1) {
      phase -= 1;
      x[i] = 1;
    }
  }
  const beams = [
    [71, 3],
    [118, 9],
    [167, 14],
    [243, 12],
    [331, 16],
    [472, 12],
    [664, 9],
  ];
  const out = new Float64Array(x.length);
  beams.forEach(([f, q], k) => {
    const part = filter(x, bandpass(f, q));
    for (let i = 0; i < x.length; i++) out[i] += (part[i] * q * 0.6) / (1 + k * 0.25);
  });
  return shape(out, (t) => Math.sin(Math.PI * Math.min(1, t / seconds)) ** 1.5);
}

function largeExplosion({ cut }) {
  const seconds = 3.6;
  const x = silence(seconds);
  // Three detonations: the hit that kills it, the magazine, and the last of it far inside.
  for (const [at, pressure, from, rate, level] of [
    [0, 0.0075, 390.2615, 0.4, 1],
    [0.31, 0.011, 2.709, 0.33, 0.85],
    [0.86, 0.013, 390.2615, 0.26, 0.42],
  ]) {
    add(x, filter(blast(1.4, pressure, 0.0008), lowpass(1500)), level * 1.1, at);
    const bang = speed(cut('fireworks', from, 0.28), rate);
    add(x, shape(filter(bang, lowpass(1900)), decay(0.0008, 0.8)), level * 0.75, at);
  }
  add(x, cloud(seconds, { from: 1500, to: 85, fall: 0.35, t60: 2.9, seed: 61 }), 1.5);
  add(x, cloud(2.6, { from: 900, to: 80, fall: 0.3, t60: 2, attack: 0.02, seed: 62 }), 1, 0.31);
  // The hull breaks: scrap steel at half speed, single frames, and the long groan of the keel.
  const wreck = speed(cut('scrap', 40.99, 1.6), 0.52);
  add(x, shape(filter(wreck, highpass(110), lowpass(2400)), decay(0.12, 2.6)), 1.5, 0.16);
  const rest = speed(cut('scrap', 49.68, 1.5), 0.6);
  add(x, shape(filter(rest, highpass(140), lowpass(2000)), decay(0.25, 2.4)), 0.9, 1.1);
  for (const [at, from, rate, level] of [
    [0.14, 41.8975, 0.42, 0.5],
    [0.47, 35.6125, 0.36, 0.5],
    [0.71, 20.9975, 0.45, 0.32],
    [1.24, 46.0875, 0.33, 0.28],
    [1.83, 25.1575, 0.38, 0.14],
  ]) {
    const frame = speed(cut('hammer', from, 0.7), rate);
    add(x, shape(filter(frame, lowpass(1500)), decay(0.002, 1)), level, at);
  }
  add(x, groan(2.4, 63), 0.55, 0.5);
  const wet = inRoom(x, HOLD, { wet: 0.55, seconds });
  return drive(
    filter(
      wet,
      highpass(34),
      highpass(28),
      peak(70, 2, 0.8),
      peak(170, 2, 0.8),
      highshelf(2500, -4),
    ),
    2,
  );
}

/** A heavy shot goes past: air pushed aside, its pitch dropping only as far as real speed does. */
function flyBy() {
  const seconds = 0.52;
  const nearest = 0.17;
  const past = (t) => (t - nearest) / 0.055;
  // Loudness by distance, and the change in pitch of something passing at a third of the speed
  // of sound. Both follow from the same path.
  const near = (t) => 1 / (1 + past(t) ** 2);
  const pitch = (t) => 1 / (1 + 0.3 * (past(t) / Math.sqrt(1 + past(t) ** 2)));
  const air = noise(seconds, 71);
  const body = sweep(air, 'bandpass', (t) => 700 * pitch(t), 1.1);
  const weight = sweep(noise(seconds, 72), 'bandpass', (t) => 250 * pitch(t), 1.4);
  const edge = sweep(noise(seconds, 73), 'bandpass', (t) => 1800 * pitch(t), 0.9);
  const x = silence(seconds);
  add(
    x,
    shape(body, (t) => near(t) ** 0.8),
    1,
  );
  add(
    x,
    shape(weight, (t) => near(t - 0.015) ** 0.6),
    1.3,
  );
  add(
    x,
    shape(edge, (t) => near(t) ** 1.7),
    0.7,
  );
  const wet = inRoom(x, HULL, { wet: 0.35, seconds });
  return filter(wet, highpass(110), highshelf(3500, -5));
}

// `loud` is the level of the loudest 0.4 seconds in LUFS, set near the sound that was there
// before, so that the balance with the music stays as it was.
export const BATTLE = {
  'weapon-fire-frigate': { make: frigate, loud: -25 },
  'weapon-fire-cruiser': { make: cruiser, loud: -20 },
  'weapon-fire-destroyer': { make: destroyer, loud: -15 },
  'projectile-impact': { make: impact, loud: -24 },
  'ship-explosion-small': { make: smallExplosion, loud: -14.5 },
  'ship-explosion-large': { make: largeExplosion, loud: -12 },
  'near-miss-whoosh': { make: flyBy, loud: -20 },
};
