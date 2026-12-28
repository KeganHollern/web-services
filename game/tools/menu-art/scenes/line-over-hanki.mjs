// The Marshalate's line waits above the ice of Hanki, guns forward.
const line = [];
for (let i = 0; i < 6; i++)
  line.push({
    side: 'marshalate',
    class: i % 3 === 2 ? 'cruiser' : 'destroyer',
    at: [-76 + i * 150, 2 + i * 21, -120 - i * 215],
    yaw: -150,
    thrust: 0.3,
  });
export default {
  camera: { from: [0, 6, 60], to: [0, 0, -100], fov: 40 },
  sun: { from: [-0.85, 0.32, 0.05], color: '#ffe9d2', strength: 13, onPlanet: 1.5 },
  ambient: { color: '#90a4c4', strength: 0.14 },
  bounce: { from: [0.1, -1, 0], color: '#a9c4d8', strength: 0.9 },
  sky: { stars: 0.8, seed: 7 },
  planet: { world: 'hanki', at: [9000, -28500, -22000], radius: 24000, turn: [40, 20, 0] },
  haze: { depth: 6000, sky: 1 },
  shadow: { at: [-40, 0, -160], radius: 180 },
  // The big gun is charged.
  points: [{ at: [-55, -4, -83], color: '#ff9a40', strength: 1400 }],
  ships: line,
};
