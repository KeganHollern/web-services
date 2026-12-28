// The Charter's line above the sea yards.
const line = [];
for (let i = 0; i < 6; i++)
  line.push({
    side: 'charter',
    class: i % 3 === 2 ? 'cruiser' : 'destroyer',
    at: [72 - i * 150, -4 + i * 14, -110 - i * 210],
    yaw: 152,
    thrust: 0.3,
  });
export default {
  camera: { from: [0, 8, 60], to: [0, 0, -100], fov: 40 },
  sun: { from: [0.8, 0.4, -0.25], color: '#fff0dc', strength: 9, onPlanet: 2 },
  ambient: { color: '#7f9ccc', strength: 0.08 },
  bounce: { from: [0, -1, 0], color: '#7fb0d8', strength: 0.7 },
  sky: { stars: 0.8 },
  planet: { world: 'vanterpool', at: [-8000, -28500, -22000], radius: 24000, turn: [40, 100, 0] },
  haze: { depth: 6000, sky: 1 },
  shadow: { at: [40, 0, -150], radius: 180 },
  ships: line,
};
