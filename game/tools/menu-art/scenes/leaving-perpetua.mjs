// A Charter fleet leaves its capital before sunrise. Seen from behind, with the
// lights of one city across a whole continent underneath.
export default {
  camera: { from: [0, 0, 0], to: [0, 4, -100], fov: 42 },
  sun: { from: [0.8, -0.05, -0.75], color: '#ffeedb', strength: 11, onPlanet: 3.4, soft: 0.01 },
  ambient: { color: '#6f8fc4', strength: 0.75 },
  bounce: { from: [0.3, -1, -0.2], color: '#7fa8dc', strength: 0.3 },
  sky: {
    stars: 1,
    gas: {
      strength: 0.1,
      center: [-0.4, 0.3, -1],
      axis: [0.5, 1, 0.1],
      width: 0.3,
      spread: 0.7,
      seed: 2,
    },
  },
  planet: {
    world: 'perpetua',
    at: [-6000, -25500, -17000],
    radius: 22000,
    turn: [20, 60, 0],
    lights: 3,
  },
  haze: { depth: 9000, sky: 1 },
  shadow: { at: [-60, 5, -200], radius: 170 },
  ships: [
    { side: 'charter', class: 'destroyer', at: [-92, 12, -205], yaw: -12, pitch: 4, thrust: 0.9 },
    { side: 'charter', class: 'cruiser', at: [118, 12, -300], yaw: -14, pitch: 4, thrust: 0.9 },
    { side: 'charter', class: 'frigate', at: [82, -36, -240], yaw: -14, pitch: 4, thrust: 0.9 },
    { side: 'charter', class: 'destroyer', at: [120, 96, -640], yaw: -14, pitch: 4, thrust: 0.9 },
    { side: 'charter', class: 'frigate', at: [330, 74, -760], yaw: -14, pitch: 4, thrust: 0.9 },
  ],
};
