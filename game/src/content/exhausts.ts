// Where each ship's exhaust leaves the hull. In the units of its model: x to
// starboard, y up, z towards the stern. Nozzles that lie close together count as
// one, because they are less than 3 pixels apart in a battle.
//
// Belongs to the models in `ships/`: a new model needs its new places here.

import type { ShipClassId } from '@core/types';
import type { Vec3 } from './ships/types';
import type { SideId } from './text/sides';

export type Exhaust = { readonly at: Vec3; readonly radius: number };

export const EXHAUSTS: Readonly<Record<SideId, Readonly<Record<ShipClassId, readonly Exhaust[]>>>> =
  {
    charter: {
      frigate: [{ at: [0, -1.4, 22.4], radius: 2.6 }],
      cruiser: [
        { at: [0, -0.7, 61.4], radius: 3.7 },
        { at: [-4.8, -7.7, 61.4], radius: 2.5 },
        { at: [4.8, -7.7, 61.4], radius: 2.5 },
      ],
      destroyer: [
        { at: [0, -3.4, 91], radius: 6.4 },
        { at: [-29.8, -4, 90], radius: 4.8 },
        { at: [29.8, -4, 90], radius: 4.8 },
      ],
    },
    marshalate: {
      frigate: [{ at: [0, -1.4, 35.5], radius: 3.9 }],
      cruiser: [
        { at: [0, -0.6, 63], radius: 4.2 },
        { at: [-12.4, -1.5, 60.2], radius: 3.4 },
        { at: [12.4, -1.5, 60.2], radius: 3.4 },
      ],
      destroyer: [
        { at: [0, -4.6, 98.2], radius: 6.6 },
        { at: [-20.3, -6.4, 96], radius: 5.2 },
        { at: [20.3, -6.4, 96], radius: 5.2 },
      ],
    },
  };
