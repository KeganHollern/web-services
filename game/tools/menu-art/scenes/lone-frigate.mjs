// One small ship, far from anything, in front of Wayra.
export default {
  camera: { from: [0, 0, 0], to: [0, 0, -100], fov: 34 },
  sun: { from: [-0.82, 0.52, 0.16], color: '#fff0dc', strength: 12, onPlanet: 2 },
  ambient: { color: '#8a94a8', strength: 0.24 },
  bounce: { from: [0.7, -0.2, -0.6], color: '#d9b48a', strength: 0.5 },
  sky: { stars: 1 },
  planet: { world: 'wayra', at: [26000, -5000, -60000], radius: 27000, turn: [18, 40, -14] },
  haze: { depth: 1e5, sky: 1 },
  shadow: { at: [-84, -15, -285], radius: 60 },
  ships: [
    {
      side: 'charter',
      class: 'frigate',
      at: [-84, -15, -285],
      yaw: -62,
      pitch: 3,
      roll: -34,
      thrust: 0.8,
      look: { windows: 0.8 },
    },
  ],
};
