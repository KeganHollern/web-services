// What is left above Ardavan. A Witness goes and looks.
export default {
  camera: { from: [0, 14, 230], to: [0, 0, 0], fov: 42 },
  sun: { from: [-0.95, 0.3, 0.12], color: '#fff2e2', strength: 12, onPlanet: 1.7 },
  ambient: { color: '#7d8ba6', strength: 0.14 },
  bounce: { from: [0.4, -1, 0], color: '#a69c90', strength: 1.5 },
  sky: { stars: 1 },
  planet: { world: 'ardavan', at: [17000, -27500, -36000], radius: 26000, turn: [10, 30, 0] },
  haze: { depth: 4000, sky: 1 },
  shadow: { at: [-60, 0, 0], radius: 170 },
  ships: [
    {
      side: 'marshalate',
      class: 'destroyer',
      at: [-92, 4, 0],
      yaw: 62,
      pitch: -8,
      roll: 20,
      tear: 4,
      heat: 0.22,
      broken: [
        { move: [10, -18, -44], turn: [22, -16, 20] },
        { move: [0, 0, 0], turn: [0, 0, 0] },
        { move: [6, 8, 26], turn: [-8, 10, -12] },
        { move: [36, 4, 40], turn: [10, 20, 40] },
        { move: [-28, -10, 28], turn: [-20, -10, -30] },
      ],
    },
    { side: 'charter', class: 'frigate', at: [122, 34, -60], yaw: 66, roll: -8, thrust: 0.3 },
  ],
  points: [
    { at: [-70, -6, 14], color: '#ff9a4c', strength: 4200 },
    { at: [-24, 2, -14], color: '#ff8a3a', strength: 3000 },
  ],
  debris: [
    {
      side: 'marshalate',
      class: 'destroyer',
      at: [-52, 0, 0],
      spread: [165, 60, 130],
      count: 160,
      size: [1.5, 5],
    },
  ],
};
