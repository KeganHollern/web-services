// Drawing the outline needs a browser (`solid-js/html` is a stub in Node), so
// this checks which ship the panels pick, not the picture.

import { SHIPS } from '@content/ships';
import { describe, expect, test } from 'vitest';
import { shipClassName, shipClassShortName } from '../shipNaming';
import { shipOutline } from '../shipSilhouette';

const CLASSES = ['frigate', 'cruiser', 'destroyer'] as const;
const SIDES = ['charter', 'marshalate'] as const;

describe('ships in the panels', () => {
  for (const side of SIDES) {
    test.each(CLASSES)(`${side} %s has its own names and outline`, (shipClass) => {
      const ship = SHIPS[side][shipClass];
      expect(shipClassName(shipClass, side)).toBe(ship.name.full);
      expect(shipClassShortName(shipClass, side)).toBe(ship.name.short);
      expect(shipOutline(shipClass, side)).toBe(ship.outline);
    });
  }

  test.each([null, undefined, 'someone-else'])('side %s gets the class name', (side) => {
    expect(shipClassName('cruiser', side)).toBe('Cruiser');
    expect(shipClassShortName('cruiser', side)).toBe('Cruiser');
    expect(shipOutline('cruiser', side)).toBe(SHIPS.charter.cruiser.outline);
  });
});
