// Two fleets wait above Mavuno. From behind the Marshalate's line.
const charter = [];
for (let i = 0; i < 9; i++)
  charter.push({
    side: 'charter',
    class: ['destroyer', 'cruiser', 'frigate'][i % 3],
    at: [-420 + i * 34, 48 + ((i * 37) % 60), -620 - i * 190],
    yaw: 226,
    thrust: 0.2,
  });
export default {
  camera: { from: [0, 30, 0], to: [0, 14, -100], fov: 40 },
  sun: { from: [-0.95, 0.2, 0.12], color: '#ffe8cf', strength: 11, onPlanet: 2.4 },
  ambient: { color: '#7d8dae', strength: 0.14 },
  bounce: { from: [0, -1, 0], color: '#88a8c8', strength: 0.4 },
  sky: { stars: 1 },
  planet: {
    world: 'mavuno',
    at: [6000, -29000, -26000],
    radius: 25000,
    turn: [-40, 140, 0],
    cloud: 0.36,
    air: 0.1,
  },
  haze: { depth: 7000, sky: 1 },
  shadow: { at: [60, 0, -260], radius: 240 },
  ships: [
    { side: 'marshalate', class: 'destroyer', at: [104, 0, -215], yaw: 14, thrust: 0.25 },
    { side: 'marshalate', class: 'cruiser', at: [104, 52, -560], yaw: 14, thrust: 0.25 },
    { side: 'marshalate', class: 'frigate', at: [150, 66, -360], yaw: 14, thrust: 0.25 },
    ...charter,
  ],
};
