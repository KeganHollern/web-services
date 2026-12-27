// A Marshalate convoy crosses the night side of Kalayo.
export default {
  camera: { from: [0, 20, 200], to: [0, 0, 0], fov: 44 },
  sun: { from: [-0.75, 0.45, -0.45], color: '#ffe2c4', strength: 9, onPlanet: 1.6 },
  ambient: { color: '#8a7f92', strength: 0.06 },
  bounce: { from: [-0.1, -1, -0.1], color: '#ff6a24', strength: 1.6 },
  sky: { stars: 1 },
  planet: {
    world: 'kalayo',
    at: [-6000, -27000, -24000],
    radius: 25000,
    turn: [0, 60, 0],
    glow: 22,
  },
  haze: { depth: 6000, sky: 1 },
  shadow: { at: [-40, 0, 20], radius: 190 },
  ships: [
    { side: 'marshalate', class: 'cruiser', at: [-96, 0, 60], yaw: 62, thrust: 0.8 },
    { side: 'marshalate', class: 'destroyer', at: [104, 44, -190], yaw: 62, thrust: 0.8 },
    { side: 'marshalate', class: 'frigate', at: [92, -26, 64], yaw: 62, thrust: 0.8 },
    { side: 'marshalate', class: 'frigate', at: [-140, 90, -330], yaw: 62, thrust: 0.8 },
  ],
};
