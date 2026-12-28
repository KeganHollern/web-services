// The twelve sounds of the interface and the map.
//
// One instrument in one small room: a damped metal bar, touched softly, and the click of a real
// switch. All pitches come from one row of fifths (G D A E), so whatever sounds together fits
// together, and it fits music in any key better than a chord would. Up means open, sent or won,
// down means closed. What is heard most often is the shortest and the quietest.
import {
  add,
  bandpass,
  decay,
  filter,
  highpass,
  highshelf,
  inRoom,
  lowpass,
  noise,
  room,
  shape,
  silence,
  strike,
} from './dsp.mjs';

const G3 = 196;
const D4 = 293.66;
const A4 = 440;
const D5 = 587.33;
const E5 = 659.26;
const A5 = 880;

const BRIDGE = room({
  t60: [
    [250, 0.32],
    [600, 0.36],
    [1400, 0.32],
    [3000, 0.2],
  ],
  first: 0.004,
  echoes: 5,
  build: 0.006,
  seed: 81,
});

/**
 * The bar. `t60` is how long it rings, `contact` how soft the touch is (longer is softer). A real
 * bar is never quite even, so its tone is two tones very close together. That, and the short
 * overtones of the touch, keep it from sounding like an electronic beep.
 */
const bar = (seconds, f, t60, contact = 0.0007) =>
  strike(
    seconds,
    [
      [f, 0.75, t60],
      [f * 1.003, 0.25, t60 * 0.8],
      [f * 0.5, 0.12, t60 * 0.5],
      [f * 2.01, 0.2, t60 * 0.5],
      [f * 2.76, 0.5, t60 * 0.3],
      [f * 4.1, 0.6, t60 * 0.14],
      [f * 5.4, 0.9, t60 * 0.1],
    ],
    { contact, seed: Math.round(f) },
  );

/** Puts notes and clicks in the room. Each part is [sound, level, start in seconds]. */
function played(seconds, parts, wet = 0.3) {
  const x = silence(seconds);
  for (const [sound, level, at = 0] of parts) add(x, sound, level, at);
  return filter(inRoom(x, BRIDGE, { wet, seconds }), highpass(90), highshelf(5000, -4));
}

/** The click of the switch, `length` seconds to silence. */
const click = ({ cut }, length, at = 14.0095) =>
  shape(filter(cut('clock', at, 0.09), highpass(700), lowpass(5200)), decay(0.0003, length));

const button = (tools) =>
  played(
    0.12,
    [
      [click(tools, 0.035), 3],
      [bar(0.12, A5, 0.06), 0.1],
    ],
    0.2,
  );

const menuButton = (tools) =>
  played(0.4, [
    [click(tools, 0.05), 4],
    [bar(0.4, D5, 0.3), 0.3, 0.002],
    [bar(0.4, A4, 0.26), 0.2, 0.002],
  ]);

/** Something light slides on its rail. */
const slide = (seconds, seed) =>
  shape(
    filter(noise(seconds, seed), bandpass(1100, 0.8), lowpass(2600)),
    (t) => Math.sin(Math.PI * Math.min(1, t / seconds)) ** 2,
  );

const panelOpen = (tools) =>
  played(0.34, [
    [slide(0.11, 82), 0.16],
    [bar(0.34, A4, 0.2, 0.001), 0.3, 0.012],
    [bar(0.28, D5, 0.24, 0.001), 0.3, 0.075],
    [click(tools, 0.03), 1.8, 0.075],
  ]);

const panelClose = (tools) =>
  played(0.32, [
    [slide(0.1, 83), 0.16],
    [bar(0.32, D5, 0.18, 0.001), 0.28, 0.012],
    [bar(0.26, A4, 0.2, 0.001), 0.32, 0.07],
    [click(tools, 0.03), 1.8, 0.07],
  ]);

const planetSelect = (tools) =>
  played(0.26, [
    [bar(0.26, D5, 0.18), 0.4],
    [click(tools, 0.03), 2.6],
  ]);

// Several ships answer: two notes instead of one, and two clicks close together.
const fleetSelect = (tools) =>
  played(0.28, [
    [bar(0.28, A4, 0.2), 0.32],
    [bar(0.26, E5, 0.18), 0.3, 0.016],
    [click(tools, 0.025), 2.2],
    [click(tools, 0.022, 2.0385), 2, 0.03],
  ]);

const routeConfirm = (tools) =>
  played(0.48, [
    [click(tools, 0.035), 2],
    [bar(0.48, D5, 0.24), 0.32],
    [bar(0.38, A5, 0.32), 0.26, 0.095],
  ]);

// One of these per ship ordered, and up to five start at once, exactly in step. Low and soft, like
// a heavy latch, and quiet enough that five of them don't clip.
const buildQueued = (tools) =>
  played(0.26, [
    [click(tools, 0.03, 2.0385), 3],
    [bar(0.26, D4, 0.17, 0.0024), 0.5, 0.003],
    [bar(0.25, G3, 0.14, 0.0032), 0.3, 0.006],
  ]);

const buildComplete = (tools) =>
  played(
    0.95,
    [
      [click(tools, 0.035), 1.6],
      [bar(0.95, A4, 0.5), 0.34],
      [bar(0.83, E5, 0.75), 0.32, 0.12],
    ],
    0.36,
  );

// Every second for as long as a planet is being taken: a clockwork, not a tone.
const captureTick = (tools) =>
  played(
    0.09,
    [
      [click(tools, 0.022, 2.0385), 3],
      [bar(0.09, D4 * 2, 0.045), 0.12],
    ],
    0.15,
  );

const captureComplete = (tools) =>
  played(
    1.5,
    [
      [click(tools, 0.04), 1.8],
      [bar(1.5, D4, 0.9, 0.0014), 0.36],
      [bar(1.38, A4, 0.95, 0.001), 0.36, 0.12],
      [bar(1.26, D5, 1.1), 0.34, 0.24],
      [bar(1.26, A5, 0.7), 0.1, 0.24],
    ],
    0.42,
  );

// Two dull knocks a half tone from the row: it doesn't fit, and that is the message.
const error = (tools) =>
  played(
    0.36,
    [
      [bar(0.36, 207.65, 0.13, 0.002), 0.35],
      [bar(0.36, 415.3, 0.09, 0.001), 0.3],
      [bar(0.24, G3, 0.17, 0.002), 0.4, 0.115],
      [bar(0.24, G3 * 2, 0.11, 0.001), 0.3, 0.115],
      [filter(click(tools, 0.02), lowpass(1500)), 3],
      [filter(click(tools, 0.02), lowpass(1500)), 3, 0.115],
    ],
    0.2,
  );

export const INTERFACE = {
  'button-click': { make: button, loud: -32 },
  'menu-button-click': { make: menuButton, loud: -22 },
  'panel-open': { make: panelOpen, loud: -24 },
  'panel-close': { make: panelClose, loud: -24.5 },
  'planet-select': { make: planetSelect, loud: -26 },
  'fleet-select': { make: fleetSelect, loud: -24 },
  'fleet-route-confirm': { make: routeConfirm, loud: -21 },
  'build-queued': { make: buildQueued, loud: -29.5 },
  'build-complete': { make: buildComplete, loud: -19 },
  'capture-tick': { make: captureTick, loud: -34 },
  'capture-complete': { make: captureComplete, loud: -15 },
  'error-tone': { make: error, loud: -23 },
};
