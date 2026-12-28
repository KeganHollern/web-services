// @vitest-environment node
//
// Only the names of the ships; what the panel draws is checked in the browser.

import { describe, expect, test } from 'vitest';

import { shipClassShortName } from '../shipNaming';
import { createShipLabels } from '../BattleTacticalPanel';

type Ship = Parameters<ReturnType<typeof createShipLabels>>[0];

const ship = (entityId: number, factionId: string, shipClass: Ship['shipClass']): Ship =>
  ({ entityId, factionId, shipClass }) as Ship;

describe('createShipLabels', () => {
  test('counts per side and class, and keeps a number when others are lost', () => {
    const label = createShipLabels();
    const witness = shipClassShortName('frigate', 'charter');
    const billhook = shipClassShortName('frigate', 'marshalate');

    expect(label(ship(4, 'charter', 'frigate'))).toBe(`${witness} 1`);
    expect(label(ship(7, 'charter', 'frigate'))).toBe(`${witness} 2`);
    expect(label(ship(9, 'marshalate', 'frigate'))).toBe(`${billhook} 1`);
    // The first one is gone by now.
    expect(label(ship(7, 'charter', 'frigate'))).toBe(`${witness} 2`);
    // A reinforcement.
    expect(label(ship(12, 'charter', 'frigate'))).toBe(`${witness} 3`);
  });
});
