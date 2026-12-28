// One recipe per picture that is made in code. The ids are those of
// `src/content/backdrops/pictures.ts`; the notes say which world shows it.

import { clamp01, fbm, makeCells, makeNoise, ridged, smooth } from './noise.mjs';
import { build } from './city.mjs';
import { direction, light, ramp, tint } from './render.mjs';
import { dry } from './dry.mjs';
import { gas } from './gas.mjs';
import { ice } from './ice.mjs';
import { lava } from './lava.mjs';
import { living } from './living.mjs';
import { rock } from './rock.mjs';

const WHITE = [1.5, 1.47, 1.41];
const WARM = [1.56, 1.42, 1.22];
const COOL = [1.4, 1.47, 1.56];

// Air colors, from thin and blue to thick with dust.
const air = (hex, height, density, rim, extra = {}) => ({
  color: light(hex),
  height,
  density,
  rim,
  fill: 0.1,
  sunset: [0.012, 0.028, 0.055],
  ...extra,
});

/**
 * A picture: where the planet is (shares of the picture), its radius in pixels, the sun. `dim` takes
 * light from pale worlds, where ships would be hard to see.
 */
export const PICTURES = {
  // Garner: a cold, dry rock, long hollowed out.
  'barren-1': {
    at: [0.335, 0.42],
    radius: 318,
    sun: [0.78, -0.3, 0.4],
    tone: WHITE,
    make: (s, sun) =>
      rock(s, 'garner', sun, {
        palette: [
          [0, '#5b5044'],
          [0.5, '#8d7f6d'],
          [1, '#bfaa8c'],
        ],
        dust: '#dccfb8',
        craters: 7000,
        largest: 0.2,
        faults: 0.012,
        relief: 0.026,
      }),
  },
  // Loveday: warships are built inside the rock. The docks open into the canyons.
  'barren-2': {
    at: [0.37, 0.58],
    radius: 330,
    sun: [-0.8, -0.38, 0.2],
    tone: COOL,
    make: (s, sun) =>
      rock(s, 'loveday', sun, {
        palette: [
          [0, '#2b333c'],
          [0.5, '#56626d'],
          [1, '#8f9aa1'],
        ],
        dust: '#c3ccd2',
        craters: 2600,
        largest: 0.16,
        faults: -0.04,
        ragged: 0.05,
        relief: 0.03,
        rays: 2,
        lamps: {
          color: '#ffdca6',
          groups: 110,
          each: 110,
          spread: 0.12,
          bright: 0.9,
          haze: 0.35,
          where: ({ sphere, fault }) => sphere.fill((x, y, z, i) => fault[i] ** 2),
        },
      }),
  },
  // Ardavan: a fleet came down here. Every wreck left a bright scar in the dark ground.
  'barren-3': {
    at: [0.655, 0.58],
    radius: 340,
    sun: [-0.62, -0.3, 0.6],
    tone: WHITE,
    make: (s, sun) =>
      rock(s, 'ardavan', sun, {
        palette: [
          [0, '#1f2022'],
          [0.5, '#38383a'],
          [1, '#5a5754'],
        ],
        dust: '#d9d3c8',
        craters: 5200,
        largest: 0.12,
        relief: 0.024,
        rays: 0,
        scars: { count: 34, heading: [0.75, 0.6, 0.1], length: 0.55, width: 0.011 },
      }),
  },
  // Comfrey: six teaching hospitals on a pale, quiet world with a little air.
  'barren-4': {
    at: [0.355, 0.39],
    radius: 335,
    sun: [0.66, -0.36, 0.5],
    tone: WHITE,
    dim: 0.85,
    make: (s, sun) =>
      dry(s, 'comfrey', sun, {
        axis: direction(0.2, -0.95, 0.2),
        rock: [
          [0, '#5f6a66'],
          [0.5, '#87928b'],
          [1, '#b4b9ae'],
        ],
        sand: [
          [0, '#a6ab9f'],
          [1, '#d3d2c4'],
        ],
        dark: '#59655a',
        sandy: 0.24,
        dunes: 0.15,
        stains: 0.75,
        relief: 0.024,
        terrain: { sea: 0.2, belts: 1 },
        weather: {
          cover: 0.6,
          veil: 0.6,
          heaps: 0.4,
          jets: 0.4,
        },
        cloudColor: '#f0f2ee',
        air: air('#b4cbc6', 0.0055, 0.026, 0.24),
      }),
  },
  // Stannary: iron and nickel, dark, with rust in the dust.
  'barren-5': {
    at: [0.665, 0.57],
    radius: 335,
    sun: [-0.66, -0.34, 0.56],
    tone: WARM,
    make: (s, sun) =>
      rock(s, 'stannary', sun, {
        palette: [
          [0, '#29292c'],
          [0.45, '#454345'],
          [0.75, '#5d5049'],
          [1, '#75604f'],
        ],
        dust: '#a3978c',
        craters: 9000,
        largest: 0.34,
        faults: 0.02,
        ragged: 0.05,
        relief: 0.034,
      }),
  },
  // Amba: flat-topped mountains.
  'barren-6': {
    at: [0.645, 0.37],
    radius: 322,
    sun: [-0.55, 0.55, 0.45],
    tone: WHITE,
    make: (s, sun) =>
      rock(s, 'amba', sun, {
        palette: [
          [0, '#3f3d3b'],
          [0.45, '#6f675c'],
          [1, '#a59883'],
        ],
        dust: '#c9bda6',
        craters: 1800,
        largest: 0.09,
        steps: 4,
        relief: 0.05,
        size: 3.1,
        rays: 2,
      }),
  },
  // Ahangar: chrome ore, black and faintly green. The smelters never go out.
  'barren-7': {
    at: [0.36, 0.4],
    radius: 335,
    sun: [-0.86, -0.3, 0.1],
    tone: WARM,
    make: (s, sun) =>
      rock(s, 'ahangar', sun, {
        palette: [
          [0, '#1b1f1d'],
          [0.5, '#37403b'],
          [0.8, '#59645c'],
          [1, '#7d8579'],
        ],
        dust: '#8c9086',
        craters: 3600,
        largest: 0.26,
        faults: 0.022,
        relief: 0.036,
        rays: 1,
        lamps: {
          color: '#ff8a3a',
          groups: 90,
          each: 120,
          spread: 0.09,
          bright: 1.4,
          haze: 0.5,
          where: ({ sphere, fault, land }) =>
            sphere.fill((x, y, z, i) => 0.12 * smooth(0.6, 0.3, land[i]) + fault[i] ** 2),
        },
      }),
  },
  // Halite: salt, flat and white to the horizon, cracked into plates.
  'barren-8': {
    at: [0.335, 0.4],
    radius: 325,
    sun: [0.74, 0.34, 0.36],
    tone: WHITE,
    dim: 0.6,
    make: (s, sun) =>
      salted(
        s,
        'halite',
        dry(s, 'halite', sun, {
          axis: direction(0.2, -0.95, 0.2),
          rock: [
            [0, '#6a5f57'],
            [0.5, '#8f8278'],
            [1, '#b3a597'],
          ],
          sand: [
            [0, '#cfc6bf'],
            [1, '#f4f1ec'],
          ],
          dark: '#5a4a46',
          sandy: 0.72,
          dunes: 0,
          stains: 0.25,
          relief: 0.024,
          terrain: { sea: 0.4, belts: 0.9 },
          air: air('#c9c4c6', 0.004, 0.012, 0.14),
        }),
      ),
  },
  // Novena: lead and zinc, gray ground with pale bloom along the old workings.
  'barren-9': {
    at: [0.345, 0.6],
    radius: 350,
    sun: [0.7, -0.5, 0.3],
    tone: WHITE,
    make: (s, sun) =>
      dry(s, 'novena', sun, {
        axis: direction(0.2, -0.95, 0.2),
        rock: [
          [0, '#34383f'],
          [0.5, '#555a63'],
          [1, '#7f8388'],
        ],
        sand: [
          [0, '#6f7071'],
          [1, '#a5a297'],
        ],
        dark: '#23252b',
        sandy: 0.2,
        dunes: 0,
        layers: 40,
        stains: 0.5,
        veins: 0.18,
        veinColor: '#d8d6cc',
        relief: 0.042,
        terrain: { sea: 0.1, belts: 1.5, steps: 18 },
        air: air('#a3a7ad', 0.004, 0.01, 0.1),
      }),
  },
  // Thabana: high, cold plateaus.
  'barren-10': {
    at: [0.34, 0.6],
    radius: 345,
    sun: [0.6, -0.55, 0.4],
    tone: COOL,
    make: (s, sun) =>
      dry(s, 'thabana', sun, {
        axis: direction(0.2, -0.95, 0.2),
        rock: [
          [0, '#3f403d'],
          [0.5, '#68665d'],
          [1, '#97917f'],
        ],
        sand: [
          [0, '#8f8a77'],
          [1, '#cdc6b0'],
        ],
        dark: '#2b2b2a',
        sandy: 0.26,
        dunes: 0.2,
        stains: 0.6,
        terrain: { sea: 0.12, belts: 1.4 },
        weather: { cover: 0.3, veil: 0.3, heaps: 0.4 },
        cloudColor: '#e9eef2',
        air: air('#9db2c4', 0.005, 0.018, 0.16),
      }),
  },
  // Perpetua: one city across most of a continent.
  'city-1': {
    at: [0.35, 0.5],
    radius: 400,
    sun: [-0.72, -0.42, 0.24],
    tone: WHITE,
    make: (s, sun) =>
      settled(s, 'perpetua', sun, {
        spread: 0.76,
        terrain: { sea: 0.42 },
        lights: { lamp: '#ffecd0' },
      }),
  },
  // Mahala: a camp that became a city, in the middle of dry hills.
  'city-2': {
    at: [0.33, 0.44],
    radius: 380,
    sun: [0.7, 0.5, 0.26],
    tone: WARM,
    make: (s, sun) =>
      settled(s, 'mahala', sun, {
        axis: [-0.3, -0.9, 0.3],
        spread: 0.46,
        terrain: { sea: 0.3, size: 1.5, belts: 1.1 },
        relief: 0.018,
        land: [
          [0, '#4a4a35'],
          [0.5, '#6f674a'],
          [1, '#97896a'],
        ],
        dryness: 0.25,
        weather: { cover: 0.42 },
        lights: { roofs: ['#9a9189', '#6b625c', '#b9ab99'], bright: 1.25 },
      }),
  },
  // Sarraf: hardly any open ground left.
  'city-3': {
    at: [0.67, 0.42],
    radius: 335,
    sun: [0.8, -0.2, 0.2],
    tone: WARM,
    make: (s, sun) =>
      settled(s, 'sarraf', sun, {
        spread: 0.62,
        terrain: { sea: 0.3, belts: 0.7 },
        lights: { lamp: '#fff1dc', bright: 0.95 },
      }),
  },
  // Ekundayo: towns along every coast, and the one where the thirty-six meet.
  'city-4': {
    at: [0.65, 0.5],
    radius: 410,
    sun: [-0.62, 0.55, 0.25],
    tone: COOL,
    make: (s, sun) =>
      settled(s, 'ekundayo', sun, {
        axis: [0.35, -0.88, 0.3],
        spread: 0.56,
        terrain: { sea: 0.6, size: 1.9, belts: 0.8 },
        relief: 0.016,
        land: [
          [0, '#2c4030'],
          [0.5, '#4a5a3e'],
          [1, '#77775a'],
        ],
        sea: [
          [0, '#2a5f74'],
          [0.4, '#16405a'],
          [1, '#0b2740'],
        ],
        weather: { cover: 0.5 },
        lights: { bright: 1.15, lamp: '#ffdcae' },
      }),
  },
  // Rukham: marble.
  'desert-1': {
    at: [0.66, 0.6],
    radius: 362,
    sun: [-0.72, -0.4, 0.42],
    tone: WHITE,
    dim: 0.48,
    make: (s, sun) =>
      dry(s, 'rukham 2', sun, {
        axis: direction(-0.2, -0.95, 0.2),
        rock: [
          [0, '#97918b'],
          [0.5, '#cbc5bc'],
          [1, '#ece8e0'],
        ],
        sand: [
          [0, '#b5a996'],
          [1, '#dcd2c0'],
        ],
        dark: '#716b66',
        veins: 0.55,
        veinColor: '#77757a',
        dunes: 0.6,
        stains: 0.25,
        weather: { cover: 0.22, veil: 0.35, heaps: 0.2 },
        cloudColor: '#efe6d8',
        air: air('#d9c7ae', 0.006, 0.02, 0.2),
      }),
  },
  // Kisima: two thousand wells in dry stone.
  'desert-2': {
    at: [0.33, 0.44],
    radius: 362,
    sun: [0.78, -0.22, 0.42],
    tone: WHITE,
    dim: 0.62,
    make: (s, sun) =>
      dry(s, 'kisima 2', sun, {
        axis: direction(0.15, -0.96, 0.2),
        rock: [
          [0, '#5f4a3a'],
          [0.5, '#97795c'],
          [1, '#c8ab84'],
        ],
        sand: [
          [0, '#a98a63'],
          [1, '#d3b68a'],
        ],
        dark: '#4a3a30',
        layers: 34,
        dunes: 0.5,
        stains: 0.45,
        terrain: { sea: 0.22, size: 2.3, belts: 0.9, steps: 20 },
        weather: { cover: 0.26, veil: 0.35, heaps: 0.35 },
        cloudColor: '#efe4d2',
        air: air('#cdb391', 0.0065, 0.022, 0.18),
      }),
  },
  // Zelezna: iron country.
  'desert-3': {
    at: [0.325, 0.38],
    radius: 340,
    sun: [0.7, 0.32, 0.45],
    tone: WARM,
    make: (s, sun) =>
      dry(s, 'zelezna', sun, {
        axis: direction(0.35, -0.9, 0.2),
        rock: [
          [0, '#2a2a2d'],
          [0.5, '#524b49'],
          [1, '#8a7a70'],
        ],
        sand: [
          [0, '#80634a'],
          [1, '#ad8d69'],
        ],
        dark: '#222225',
        layers: 40,
        sandy: 0.14,
        dunes: 0.7,
        stains: 0.8,
        terrain: { sea: 0.14, size: 1.9, belts: 1.6 },
        weather: { cover: 0.18, veil: 0.4, heaps: 0.1 },
        cloudColor: '#d8bd97',
        air: air('#c9ac8b', 0.006, 0.02, 0.15),
      }),
  },
  // Azalai: salt pans, and the glass where it burned.
  'desert-4': {
    at: [0.345, 0.55],
    radius: 376,
    sun: [0.66, 0.4, 0.42],
    tone: WARM,
    dim: 0.4,
    make: (s, sun) =>
      dry(s, 'azalai 5', sun, {
        axis: direction(-0.3, -0.92, 0.2),
        rock: [
          [0, '#4a4240'],
          [0.5, '#7b6d63'],
          [1, '#a8978a'],
        ],
        sand: [
          [0, '#b0a698'],
          [0.5, '#cfc8bc'],
          [1, '#f0ede6'],
        ],
        dark: '#25292b',
        sandy: 0.5,
        dunes: 0.25,
        stains: 0.75,
        terrain: { sea: 0.46, size: 2, belts: 1.3 },
        weather: { cover: 0.2, veil: 0.4, heaps: 0.1 },
        cloudColor: '#e4ddd2',
        air: air('#c9bcab', 0.006, 0.02, 0.16),
      }),
  },
  // Dasht: sand to the horizon.
  'desert-5': {
    at: [0.37, 0.56],
    radius: 365,
    sun: [0.55, -0.6, 0.42],
    tone: WARM,
    dim: 0.58,
    make: (s, sun) =>
      dry(s, 'dasht', sun, {
        axis: direction(0.1, -0.97, 0.2),
        rock: [
          [0, '#675442'],
          [0.5, '#8d755a'],
          [1, '#b39c78'],
        ],
        sand: [
          [0, '#b29668'],
          [1, '#dcc79c'],
        ],
        dark: '#4c3b2b',
        sandy: 0.86,
        dunes: 1.4,
        dunesPerRadius: 85,
        stains: 0.2,
        terrain: { sea: 0.72, size: 1.5 },
        weather: { cover: 0.3, veil: 0.6, heaps: 0.1 },
        cloudColor: '#e6cfa3',
        air: air('#dcc7a4', 0.008, 0.035, 0.22),
      }),
  },
  // Candlemas: the first landing and the best land.
  'forest-1': {
    at: [0.35, 0.5],
    radius: 345,
    sun: [0.75, -0.3, 0.42],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'candlemas2', sun, {
        axis: [0.25, -0.93, 0.28],
        weather: { cover: 0.52 },
      }),
  },
  // Merritt: vineyards and small towns.
  'forest-2': {
    at: [0.41, 0.46],
    radius: 420,
    sun: [0.6, 0.45, 0.45],
    tone: WARM,
    make: (s, sun) =>
      green(s, 'merritt', sun, {
        axis: [-0.3, -0.9, 0.3],
        land: [
          [0, '#35432a'],
          [0.5, '#5d6239'],
          [1, '#8d8558'],
        ],
        dryness: 0.12,
        shelf: 0.2,
        terrain: { sea: 0.28, size: 1.7 },
        sea: [
          [0, '#2c6b70'],
          [0.4, '#194c5c'],
          [1, '#0e3145'],
        ],
        weather: { cover: 0.45 },
      }),
  },
  // Jantar: clearings in deep forest.
  'forest-3': {
    at: [0.675, 0.45],
    radius: 400,
    sun: [-0.65, -0.45, 0.45],
    tone: WARM,
    make: (s, sun) =>
      green(s, 'jantar', sun, {
        axis: [0.4, -0.85, 0.3],
        land: [
          [0, '#14302a'],
          [0.5, '#1f4a3a'],
          [1, '#3f6a4b'],
        ],
        sea: [
          [0, '#3a6f74'],
          [0.4, '#1f4650'],
          [1, '#122c38'],
        ],
        dryness: -0.25,
        terrain: { sea: 0.22, size: 2.1 },
        weather: { cover: 0.5 },
      }),
  },
  // Bocage: small fields, high hedges.
  'forest-4': {
    at: [0.7, 0.55],
    radius: 430,
    sun: [-0.8, -0.1, 0.42],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'bocage', sun, {
        axis: [-0.15, -0.95, 0.25],
        fields: 1,
        land: [
          [0, '#38502a'],
          [0.5, '#5c7038'],
          [1, '#93955a'],
        ],
        dryness: 0.0,
        terrain: { sea: 0.35, size: 1.4, belts: 0.5 },
        weather: { cover: 0.42 },
      }),
  },
  // Giria: old forest, long winters.
  'forest-5': {
    at: [0.7, 0.4],
    radius: 385,
    sun: [-0.5, 0.6, 0.45],
    tone: COOL,
    dim: 0.85,
    make: (s, sun) =>
      green(s, 'giria', sun, {
        axis: [0.5, -0.75, 0.45],
        ice: 0.72,
        land: [
          [0, '#18271f'],
          [0.5, '#2a3d2c'],
          [1, '#4d5a3f'],
        ],
        dryness: -0.1,
        sea: [
          [0, '#40616b'],
          [0.4, '#22414f'],
          [1, '#132a38'],
        ],
        terrain: { sea: 0.3, size: 1.8, belts: 1.5 },
        weather: { cover: 0.5 },
      }),
  },
  // Querencia: valleys to hide in.
  'forest-6': {
    at: [0.36, 0.52],
    radius: 440,
    sun: [0.55, -0.62, 0.4],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'querencia', sun, {
        axis: [-0.45, -0.8, 0.3],
        land: [
          [0, '#274023'],
          [0.5, '#486033'],
          [1, '#7c8150'],
        ],
        dryness: 0.1,
        terrain: { sea: 0.45, size: 2.3, belts: 1.8 },
        weather: { cover: 0.4 },
      }),
  },
  // Hafod: the forest has the towns now.
  'forest-7': {
    at: [0.3, 0.4],
    radius: 385,
    sun: [0.75, 0.25, 0.45],
    tone: COOL,
    make: (s, sun) =>
      green(s, 'hafod', sun, {
        axis: [0.1, -0.97, 0.2],
        land: [
          [0, '#1d3b2f'],
          [0.5, '#31553c'],
          [1, '#65764a'],
        ],
        dryness: -0.2,
        terrain: { sea: 0.55, size: 1.9 },
        sea: [
          [0, '#4a7f86'],
          [0.4, '#27545f'],
          [1, '#143440'],
        ],
        weather: { cover: 0.62 },
      }),
  },
  // Ozolin: oak, rye and orchards.
  'forest-8': {
    at: [0.69, 0.5],
    radius: 365,
    sun: [-0.7, 0.35, 0.45],
    tone: WARM,
    make: (s, sun) =>
      green(s, 'ozolin', sun, {
        axis: [0.3, -0.9, 0.2],
        fields: 0.6,
        land: [
          [0, '#434630'],
          [0.5, '#6b6841'],
          [1, '#97885a'],
        ],
        dryness: 0.05,
        terrain: { sea: 0.33, size: 1.6 },
        sea: [
          [0, '#2f6266'],
          [0.4, '#1b4350'],
          [1, '#0e2a3a'],
        ],
        weather: { cover: 0.45 },
      }),
  },
  // Mavuno: trees where grain was meant to grow, and terraces built by hand.
  'forest-9': {
    at: [0.32, 0.56],
    radius: 372,
    sun: [0.8, -0.12, 0.42],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'mavuno', sun, {
        axis: [-0.2, -0.93, 0.3],
        fields: 0.35,
        land: [
          [0, '#1c3420'],
          [0.5, '#335030'],
          [1, '#6a7444'],
        ],
        dryness: 0.02,
        terrain: { sea: 0.3, size: 1.5, belts: 1.2 },
        sea: [
          [0, '#2b6072'],
          [0.4, '#174058'],
          [1, '#0c2740'],
        ],
        weather: { cover: 0.5, belt: 1.5 },
      }),
  },
  // No world of its own: shown where none is listed.
  'forest-10': {
    at: [0.34, 0.45],
    radius: 395,
    sun: [0.68, 0.45, 0.42],
    tone: COOL,
    make: (s, sun) =>
      green(s, 'spare-forest', sun, {
        axis: [0.35, -0.88, 0.3],
        land: [
          [0, '#1b332c'],
          [0.5, '#35503a'],
          [1, '#737a52'],
        ],
        dryness: 0.0,
        terrain: { sea: 0.38, size: 1.7, belts: 1.4 },
        sea: [
          [0, '#34636f'],
          [0.4, '#1c4354'],
          [1, '#0f2a3c'],
        ],
        weather: { cover: 0.55 },
      }),
  },
  // Wayra, named for the wind.
  'gas-giant-1': {
    at: [0.66, 0.38],
    radius: 420,
    sun: [-0.75, -0.2, 0.45],
    tone: WHITE,
    soft: 0.09,
    dim: 0.58,
    make: (s, sun) =>
      gas(s, 'wayra', sun, {
        axis: direction(0.3, -0.9, 0.25),
        bands: 9,
        eddies: 0.009,
        curls: 0.7,
        palette: [
          [0, '#2f4350'],
          [0.35, '#5f7f8a'],
          [0.6, '#a9bdbb'],
          [0.85, '#dcdccb'],
          [1, '#f1eee0'],
        ],
        second: [
          [0, '#5b4334'],
          [0.4, '#8f7257'],
          [0.75, '#cdb594'],
          [1, '#eee2cc'],
        ],
        poleColor: '#4a6673',
        storms: [
          { at: direction(-0.35, 0.35, 0.85), size: 0.05, spin: 3, tone: 0.3 },
          { at: direction(-0.1, 0.42, 0.85), size: 0.035, spin: 3, tone: 0.3 },
        ],
        air: air('#b9cdd2', 0.004, 0.03, 0.12, { fill: 0.02 }),
      }),
  },
  'gas-giant-2': {
    at: [0.34, 0.55],
    radius: 440,
    sun: [0.7, -0.4, 0.42],
    tone: WARM,
    soft: 0.09,
    dim: 0.7,
    make: (s, sun) =>
      gas(s, 'spare-gas', sun, {
        axis: direction(-0.2, -0.95, 0.15),
        bands: 11,
        eddies: 0.007,
        palette: [
          [0, '#4a3a4a'],
          [0.35, '#7d6472'],
          [0.6, '#b59a98'],
          [0.85, '#dcc9b6'],
          [1, '#efe3d0'],
        ],
        second: [
          [0, '#38415a'],
          [0.4, '#6b7590'],
          [0.75, '#aeb3bd'],
          [1, '#e2dfd8'],
        ],
        poleColor: '#544658',
        storms: [
          { at: direction(0.2, -0.3, 0.9), size: 0.03, spin: -3, tone: 0.3 },
          { at: direction(0.35, -0.33, 0.88), size: 0.024, spin: -3, tone: 0.3 },
        ],
        air: air('#c9b8b4', 0.004, 0.03, 0.1, { fill: 0.02 }),
      }),
  },
  // Hanki: a night of five months. ('kaamos' below is only the seed.)
  'ice-1': {
    at: [0.65, 0.4],
    radius: 350,
    sun: [-0.62, -0.62, 0.12],
    tone: COOL,
    dim: 0.42,
    make: (s, sun) =>
      ice(s, 'kaamos', sun, {
        axis: direction(0.2, -0.9, 0.3),
        snow: [
          [0, '#8fa9bd'],
          [0.5, '#c9d8e2'],
          [1, '#f1f6f9'],
        ],
        blue: '#7fa6c4',
        deep: '#1f3b52',
        rock: '#3a4149',
        weather: { cover: 0.3, veil: 0.35, heaps: 0.3 },
        air: air('#a9cbe6', 0.006, 0.025, 0.3),
        night: [0.0011, 0.0015, 0.0022],
      }),
  },
  // Kalayo: foundries that run on the heat of the ground.
  'lava-1': {
    at: [0.67, 0.42],
    radius: 350,
    sun: [-0.6, -0.5, 0.35],
    tone: WARM,
    make: (s, sun) =>
      lava(s, 'kalayo', sun, {
        axis: direction(0.2, -0.9, 0.3),
        ground: [
          [0, '#131214'],
          [0.5, '#2a2726'],
          [1, '#4a423d'],
        ],
        salts: '#7a5a44',
        salty: 0.3,
        weather: { cover: 0.24, veil: 0.4, heaps: 0.1 },
        cloudColor: '#6b625c',
        air: air('#c98a5a', 0.006, 0.012, 0.09),
      }),
  },
  // Solfatara: steam and sulfur.
  'lava-2': {
    at: [0.63, 0.57],
    radius: 345,
    sun: [-0.72, 0.3, 0.42],
    tone: WARM,
    make: (s, sun) =>
      lava(s, 'solfatara', sun, {
        axis: direction(-0.2, -0.9, 0.3),
        sea: 0.12,
        heat: -0.06,
        ground: [
          [0, '#1b1918'],
          [0.5, '#41382f'],
          [1, '#7a6a50'],
        ],
        salts: '#d2bd74',
        salty: 0.8,
        weather: { cover: 0.42, veil: 0.4, heaps: 0.6 },
        cloudColor: '#ddd5c4',
        air: air('#d8c48c', 0.007, 0.02, 0.14),
      }),
  },
  'lava-3': {
    at: [0.34, 0.45],
    radius: 365,
    sun: [0.75, -0.35, 0.3],
    tone: COOL,
    make: (s, sun) =>
      lava(s, 'spare-lava', sun, {
        axis: direction(0.2, -0.9, 0.3),
        sea: 0.5,
        heat: 0.12,
        plates: 11,
        ground: [
          [0, '#101114'],
          [0.5, '#22242a'],
          [1, '#3e4149'],
        ],
        salts: '#565a63',
        salty: 0.4,
        weather: { cover: 0.2, veil: 0.3, heaps: 0 },
        cloudColor: '#54545a',
        air: air('#b77a5f', 0.005, 0.01, 0.07),
      }),
  },
  // Vanterpool: open water and the great sea yards.
  'ocean-1': {
    at: [0.335, 0.41],
    radius: 355,
    sun: [0.72, 0.3, 0.45],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'vanterpool', sun, {
        axis: [-0.25, -0.93, 0.2],
        terrain: { sea: 0.84, size: 1.9, belts: 0.8 },
        sea: [
          [0, '#1f6a80'],
          [0.35, '#0f4163'],
          [1, '#081f3f'],
        ],
        shallow: '#4aa3a6',
        shelf: 0.6,
        weather: { cover: 0.6, belt: 2 },
      }),
  },
  // Belmira: one ship in four calls here.
  'ocean-2': {
    at: [0.67, 0.41],
    radius: 340,
    sun: [-0.76, 0.2, 0.45],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'belmira-harbor', sun, {
        axis: [-0.35, -0.9, 0.2],
        terrain: { sea: 0.78, size: 2.4, belts: 1 },
        sea: [
          [0, '#23707f'],
          [0.35, '#124a66'],
          [1, '#092844'],
        ],
        shallow: '#4f9f9d',
        shelf: 0.55,
        weather: {
          cover: 0.52,
          belt: 1,
          storms: [{ at: direction(-0.3, 0.45, 0.84), size: 0.13, spin: 1, seed: 12 }],
        },
      }),
  },
  // Remedios: medicine, grown along a cold coast.
  'ocean-3': {
    at: [0.34, 0.55],
    radius: 425,
    sun: [0.66, -0.5, 0.42],
    tone: WARM,
    make: (s, sun) =>
      green(s, 'remedios', sun, {
        axis: [0.25, -0.92, 0.25],
        ice: 0.86,
        terrain: { sea: 0.82, size: 1.7, belts: 1.6 },
        sea: [
          [0, '#2f6b70'],
          [0.35, '#1a4b58'],
          [1, '#0d2c3b'],
        ],
        shallow: '#5b9f8f',
        shelf: 0.5,
        weather: {
          cover: 0.58,
          belt: 3,
          eddies: 0.09,
          storms: [{ at: direction(0.3, 0.38, 0.87), size: 0.19, spin: -1, seed: 15 }],
        },
      }),
  },
  // Nagisa: beaches, yards, no memorial.
  'ocean-4': {
    at: [0.7, 0.58],
    radius: 370,
    sun: [-0.7, -0.35, 0.45],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'nagisa', sun, {
        axis: [0.2, -0.95, 0.2],
        terrain: { sea: 0.9, size: 2.6 },
        sea: [
          [0, '#2a7d86'],
          [0.35, '#14546b'],
          [1, '#0a2f4a'],
        ],
        shallow: '#5cc0b4',
        shelf: 0.85,
        weather: {
          cover: 0.56,
          storms: [{ at: direction(0.12, 0.38, 0.88), size: 0.17, spin: -1, seed: 4 }],
        },
      }),
  },
  // Inishmara: storms and cliffs.
  'ocean-5': {
    at: [0.725, 0.56],
    radius: 392,
    sun: [-0.62, -0.5, 0.45],
    tone: COOL,
    dim: 0.75,
    make: (s, sun) =>
      green(s, 'inishmara', sun, {
        axis: [0.35, -0.9, 0.2],
        ice: 0.86,
        terrain: { sea: 0.88, size: 3, belts: 2 },
        sea: [
          [0, '#3e6468'],
          [0.35, '#24464f'],
          [1, '#11262f'],
        ],
        shallow: '#6f9a94',
        shelf: 0.35,
        land: [
          [0, '#2f3a2a'],
          [0.5, '#4a5239'],
          [1, '#6f6e55'],
        ],
        rock: '#5b5a56',
        relief: 0.04,
        weather: {
          cover: 0.74,
          veil: 0.4,
          storms: [
            { at: direction(-0.28, -0.12, 0.93), size: 0.24, spin: 1, seed: 2, twist: 3 },
            { at: direction(0.18, 0.42, 0.88), size: 0.15, spin: -1, seed: 5 },
            { at: direction(0.05, -0.62, 0.78), size: 0.12, spin: 1, seed: 9 },
          ],
        },
      }),
  },
  // Shapla: rice, in fields the size of counties.
  'swamp-1': {
    at: [0.34, 0.37],
    radius: 315,
    sun: [0.72, 0.28, 0.45],
    tone: WARM,
    dim: 0.85,
    make: (s, sun) =>
      green(s, 'shapla', sun, {
        axis: [0.2, -0.95, 0.2],
        fields: 0.7,
        terrain: { sea: 0.36, size: 2.6, belts: 0.12, steps: 8 },
        sea: [
          [0, '#45503c'],
          [0.4, '#2f3a32'],
          [1, '#1b2523'],
        ],
        shallow: '#59623f',
        shelf: 0.5,
        land: [
          [0, '#2f3a20'],
          [0.5, '#4b5430'],
          [1, '#75764a'],
        ],
        dry: [
          [0, '#6b6440'],
          [1, '#8d825a'],
        ],
        sand: '#77724f',
        dryness: -0.1,
        riverColor: '#1f2a22',
        rivers: -4.1,
        relief: 0.008,
        weather: { cover: 0.6, veil: 0.5, eddies: 0.04, jets: 0.2 },
        cloudColor: '#d6d7c8',
        air: air('#b9bd92', 0.009, 0.05, 0.22, { fill: 0.14 }),
      }),
  },
  // Pasang: twice a day the tide runs miles inland over the mud.
  'swamp-2': {
    at: [0.665, 0.57],
    radius: 400,
    sun: [-0.66, -0.4, 0.45],
    tone: WHITE,
    make: (s, sun) =>
      green(s, 'pasang', sun, {
        axis: [0.2, -0.93, 0.3],
        terrain: { sea: 0.52, size: 1.9, belts: 0.15, steps: 10 },
        sea: [
          [0, '#5f6f66'],
          [0.25, '#3c5552'],
          [1, '#132c33'],
        ],
        shallow: '#8d8f76',
        shelf: 0.9,
        land: [
          [0, '#2c4030'],
          [0.5, '#4a5e3f'],
          [1, '#76805a'],
        ],
        dry: [
          [0, '#6d6a4c'],
          [1, '#8f8968'],
        ],
        sand: '#8f8a70',
        dryness: -0.2,
        riverColor: '#5d7270',
        rivers: -4.6,
        ice: 2,
        relief: 0.007,
        after: tidelands,
        weather: {
          cover: 0.42,
          veil: 0.4,
          storms: [{ at: direction(0.2, 0.42, 0.88), size: 0.2, spin: -1, seed: 4 }],
        },
        air: air('#a3bdb8', 0.0085, 0.04, 0.26, { fill: 0.14 }),
      }),
  },
  // Muskeg: brown bog, black pools, mist.
  'swamp-3': {
    at: [0.67, 0.55],
    radius: 420,
    sun: [-0.72, -0.34, 0.42],
    tone: WHITE,
    dim: 0.9,
    make: (s, sun) =>
      green(s, 'muskeg', sun, {
        axis: [0.2, -0.95, 0.2],
        terrain: { sea: 0.06, size: 2.4, belts: 0.1, steps: 8 },
        ice: 2,
        after: pools,
        sea: [
          [0, '#2a241c'],
          [0.5, '#1a1815'],
          [1, '#100f10'],
        ],
        shallow: '#4a3d28',
        shelf: 0.4,
        land: [
          [0, '#2e281e'],
          [0.5, '#4d4231'],
          [1, '#75664c'],
        ],
        dry: [
          [0, '#5a4530'],
          [1, '#836a4c'],
        ],
        sand: '#6b5a3a',
        dryness: 0.02,
        riverColor: '#1c1813',
        rivers: -4.2,
        relief: 0.007,
        weather: { cover: 0.5, veil: 0.7, heaps: 0.3, eddies: 0.05, jets: 0.2 },
        cloudColor: '#cfcabb',
        air: air('#b9b4a2', 0.009, 0.03, 0.2, { fill: 0.14 }),
      }),
  },
};

/** Salt dries into plates with raised edges, large ones made of small ones. */
function salted(sphere, seed, maps) {
  const cells = makeCells(`${seed}-plates`);
  const wide = makeNoise(`${seed}-brine`);
  const a = new Float32Array(6);
  const brine = light('#7fa3a1');
  const c = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    for (let q = 0; q < 3; q++) c[q] = maps.color[q][i];
    // Only the pale ground is salt.
    const salt = smooth(0.3, 0.6, c[2]);
    if (salt === 0) continue;
    const w = 0.05 * fbm(wide, x * 6, y * 6, z * 6, 6, 0.6);
    // The plates show in some places more than in others.
    const some = smooth(-0.3, 0.35, fbm(wide, x * 3 + 30, y * 3, z * 3, 5, 0.6));
    let edge = 0;
    for (const [size, strength] of [
      [24, 0.42],
      [70, 0.3],
    ]) {
      cells((x + w) * size, (y - w) * size, z * size, a);
      edge = Math.max(edge, (1 - smooth(0.02, 0.12, a[1] - a[0])) * strength * some);
    }
    // Brine stands in some places, ankle-deep.
    const wet = smooth(0.2, 0.27, fbm(wide, x * 2.6 + 7, y * 2.6, z * 2.6, 9, 0.6));
    tint(c, brine, salt * wet * 0.62);
    for (let q = 0; q < 3; q++) maps.color[q][i] = c[q] * (1 - salt * edge * 0.55);
  }
  return maps;
}

function green(sphere, seed, sun, options) {
  const { axis, fields = 0, ...rest } = options;
  return living(sphere, seed, sun, {
    axis: direction(...axis),
    terrain: { sea: 0.4, size: 1.35 },
    sea: [
      [0, '#1f5a6b'],
      [0.4, '#0f3b52'],
      [1, '#08263c'],
    ],
    shallow: '#3f8f8c',
    shelf: 0.45,
    land: [
      [0, '#1d3a1c'],
      [0.5, '#2f5226'],
      [1, '#5a6f35'],
    ],
    dry: [
      [0, '#6f6a3c'],
      [1, '#a08d5c'],
    ],
    rock: '#6d6455',
    sand: '#a99a72',
    dryness: -0.1,
    rivers: -3.6,
    riverColor: '#17363d',
    ice: 0.96,
    weather: {},
    air: air('#86b4dc', 0.0065, 0.026, 0.3, { fill: 0.12 }),
    after: fields > 0 ? (maps) => plough(maps, fields) : undefined,
    ...rest,
  });
}

/** Mud that falls dry at low tide, cut by branching channels. */
function tidelands({ sphere, color, gloss, height, fine, moist }) {
  const mud = ramp([
    [0, '#4c5049'],
    [0.5, '#6d6e63'],
    [1, '#928f7f'],
  ]);
  const c = [0, 0, 0];
  const d = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const m = fbm(moist, x * 4 + 20, y * 4, z * 4, 5, 0.55);
    const g = fbm(fine, x * 40, y * 40, z * 40, 4, 0.6);
    const h = height[i] + 0.05 * g;
    const flat = smooth(-0.34, -0.12, h + 0.3 * m) * smooth(0.03, 0, height[i]);
    if (flat === 0) continue;
    const w = 0.09 * fbm(moist, x * 8, y * 8 + 5, z * 8, 4, 0.6);
    const broad = ridged(moist, (x + w) * 5, (y - w) * 5, z * 5, 2, 0.4);
    const thin = ridged(fine, (x - w) * 13, (y + w) * 13, z * 13, 4, 0.62);
    const channel = Math.max(smooth(0.76, 0.86, broad), smooth(0.6, 0.76, thin) * 0.85);
    mud(clamp01(0.5 + 0.8 * m + 0.4 * g), d);
    for (let q = 0; q < 3; q++) c[q] = color[q][i];
    tint(c, d, flat * (1 - channel) * 0.9);
    for (let q = 0; q < 3; q++) color[q][i] = c[q];
    // Wet mud shines a little, water in the channels more.
    gloss[i] *= 1 - 0.6 * flat * (1 - channel);
  }
}

/** Thousands of small black pools, in strings along the slope of the bog. */
function pools({ sphere, color, gloss, height, fine, moist }) {
  const water = light('#0f0e0f');
  const moss = light('#5b6236');
  const c = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i] || height[i] < 0) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const m = fbm(moist, x * 3 + 50, y * 3, z * 3, 5, 0.6);
    const w = 0.03 * fbm(moist, x * 11, y * 11, z * 11, 3, 0.6);
    const n =
      0.75 * fbm(fine, (x + w) * 8, (y + w) * 15, z * 8, 4, 0.6) +
      0.6 * fbm(fine, (x - w) * 24, (y + w) * 42, z * 24, 4, 0.6);
    const low = smooth(0.75, 0.2, height[i]);
    const pool = smooth(0.06, 0.12, n + 0.4 * m) * low;
    const shore = smooth(-0.1, 0.06, n + 0.4 * m) * low * (1 - pool);
    for (let q = 0; q < 3; q++) c[q] = color[q][i];
    tint(c, moss, shore * 0.55);
    tint(c, water, pool * 0.92);
    for (let q = 0; q < 3; q++) color[q][i] = c[q];
    gloss[i] = pool * 0.2;
  }
}

/** Farmland: a patchwork of fields on the gentle land. */
function plough({ sphere, color, height, fine, moist }, amount) {
  const cells = makeCells('fields');
  const cell = new Float32Array(6);
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i] || height[i] < 0.01) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const where =
      smooth(-0.1, 0.3, fbm(moist, x * 3 + 9, y * 3, z * 3, 4)) *
      smooth(0.5, 0.15, height[i]) *
      amount;
    if (where === 0) continue;
    // Fields of every shape, small ones in groups, and no two borders alike.
    const w = 0.012 * fbm(moist, x * 30, y * 30, z * 30, 3, 0.6);
    cells((x + w) * 120, (y - w) * 120, z * 120, cell);
    const own = cell[5] - 0.5;
    const group = fine(x * 21 + 4, y * 21, z * 21);
    const k = 1 + where * (0.34 * own + 0.3 * group);
    color[0][i] *= k * (1 + where * 0.12);
    color[1][i] *= k;
    color[2][i] *= k * (1 - where * 0.1);
  }
}

/** A world like any other, until people covered it. `spread`: how far the city reaches, 0 to 1. */
function settled(sphere, seed, sun, { spread, lights, terrain, ...look }) {
  let glow;
  const maps = green(sphere, seed, sun, {
    axis: [0.2, -0.93, 0.3],
    terrain: { size: 1.2, belts: 0.35, ...terrain },
    relief: 0.009,
    land: [
      [0, '#3a4636'],
      [0.5, '#565c48'],
      [1, '#7d7a60'],
    ],
    weather: { cover: 0.36, heaps: 0.4 },
    ...look,
    after: ({ color, height, inland }) => {
      const wide = makeNoise(`${seed}-crowd`);
      const crowd = sphere.fill((x, y, z, i) => {
        if (height[i] < 0.004) return 0;
        const high = Math.max(0, height[i] - 0.35) * 1.3;
        const rest = fbm(wide, x * 2.6, y * 2.6, z * 2.6, 4, 0.55);
        return clamp01(spread - inland[i] * 0.35 - high + 0.9 * rest);
      });
      glow = build(sphere, seed, color, crowd, lights);
    },
  });
  return { ...maps, glow };
}
