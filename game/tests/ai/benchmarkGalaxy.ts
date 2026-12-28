// A rotationally symmetric 16-world benchmark complements the authored map:
// identical opening income, fleets, capture floors and travel distances.
import { makeGalaxy, ship } from '../../src/ai/commander/__tests__/helpers';

export function createBenchmarkGalaxy(seed: number) {
  const positions = [
    [0, 0],
    [10, 0],
    [20, 0],
    [30, 0],
    [40, 0],
    [40, 10],
    [40, 20],
    [40, 30],
    [40, 40],
    [30, 40],
    [20, 40],
    [10, 40],
    [0, 40],
    [0, 30],
    [0, 20],
    [0, 10],
  ];
  const id = (index: number) => String(index).padStart(2, '0');
  const galaxy = makeGalaxy({
    planets: positions.map(([x, y], index) => ({
      id: id(index),
      x,
      y,
      owner: index < 2 ? 'charter' : index >= 8 && index < 10 ? 'marshalate' : null,
      income: [18, 12, 10, 16, 8, 12, 10, 16][index % 8],
      defenseRating: [2, 1, 0, 1, 0, 2, 0, 1][index % 8],
    })),
    fleets: ['charter', 'marshalate'].map((side, index) => ({
      id: `fleet-${side}`,
      owner: side,
      at: id(index * 8),
      ships: [
        ship('frigate', `${side}-f1`),
        ship('frigate', `${side}-f2`),
        ship('cruiser', `${side}-c1`),
      ],
    })),
    lanes: [
      ...positions.map((_, index) => [id(index), id((index + 1) % 16)] as const),
      ['02', '06'],
      ['10', '14'],
      ...(seed % 2 === 0 ? [['04', '12'] as const] : [['06', '14'] as const]),
    ],
    credits: { charter: 500, marshalate: 500 },
  });
  return { ...galaxy, rngSeed: seed };
}
