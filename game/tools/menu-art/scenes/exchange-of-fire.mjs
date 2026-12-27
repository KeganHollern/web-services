// A Charter destroyer fires into a Marshalate line that fires back. Far behind
// them the rest of the battle.
import { shot, skirmish } from '../lib/battle.mjs';

const blue = { long: 62, width: 0.22, power: 40 };
const amber = { long: 62, width: 0.26, power: 40 };
const first = [150, 22, -330];
const second = [330, -44, -560];
const far = skirmish({
  at: [-120, 90, -2600],
  spread: [1500, 260, 500],
  ships: 22,
  shots: 46,
  flashes: 7,
  seed: 3,
});
export default {
  camera: { from: [0, 24, 0], to: [6, 13, -100], fov: 46, roll: 3 },
  sun: { from: [-0.5, 0.65, 0.4], color: '#fff0de', strength: 11 },
  ambient: { color: '#7f93b8', strength: 0.2 },
  sky: {
    stars: 0.8,
    gas: {
      strength: 4,
      center: [0.35, 0.02, -1],
      axis: [0.35, 1, 0.1],
      width: 0.4,
      spread: 0.6,
      thin: '#1c3560',
      thick: '#744c3c',
      hot: '#e0a46c',
      seed: 4,
    },
  },
  haze: { depth: 2600, sky: 1.1 },
  shadow: { at: [30, 0, -250], radius: 260 },
  ships: [
    { side: 'charter', class: 'destroyer', at: [-84, -14, -150], yaw: -42, roll: -4, thrust: 0.5 },
    { side: 'charter', class: 'frigate', at: [-110, 46, -330], yaw: -60, roll: 14, thrust: 1 },
    {
      side: 'marshalate',
      class: 'destroyer',
      at: first,
      yaw: 128,
      roll: -7,
      thrust: 0.5,
      wounds: [{ at: [30, 4, -30], size: 6, heat: 1 }],
    },
    { side: 'marshalate', class: 'cruiser', at: second, yaw: 125, thrust: 0.5 },
    { side: 'marshalate', class: 'destroyer', at: [250, 120, -800], yaw: 110, thrust: 0.5 },
    ...far.ships,
  ],
  shots: [
    shot('charter', [-34, 6, -190], [150, 30, -330], 0.45, blue),
    shot('charter', [-30, -2, -170], [120, 16, -320], 0.78, blue),
    shot('charter', [-20, -16, -170], second, 0.5, blue),
    shot('charter', [-60, 2, -160], [340, -30, -540], 0.8, blue),
    shot('charter', [-110, 46, -360], [250, 120, -800], 0.5, { ...blue, long: 40 }),
    shot('marshalate', first, [-120, -4, -90], 0.36, amber),
    shot('marshalate', second, [-50, -40, -80], 0.3, amber),
    shot('marshalate', [250, 120, -800], [-90, 40, -330], 0.7, amber),
    ...far.shots,
  ],
  bursts: [
    { at: [120, 30, -300], size: 11, age: 0.08, heat: 9, stretch: [1.5, 0.75, 1] },
    { at: [170, 34, -330], size: 5, age: 0.1, heat: 9, seed: 3 },
    { at: [-92, 6, -112], size: 4, age: 0.1, heat: 9, seed: 7, side: 'charter' },
    ...far.bursts,
  ],
  sparks: [{ at: [120, 30, -300], count: 90, reach: 30 }],
  points: [{ at: [112, 36, -288], color: '#ff9a48', strength: 7000 }],
};
