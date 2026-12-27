import { describe, expect, test } from 'vitest';
import { SHIPS, type Ship } from '..';

const all: [id: string, ship: Ship][] = [
  ['charter-frigate', SHIPS.charter.frigate],
  ['charter-cruiser', SHIPS.charter.cruiser],
  ['charter-destroyer', SHIPS.charter.destroyer],
  ['marshalate-frigate', SHIPS.marshalate.frigate],
  ['marshalate-cruiser', SHIPS.marshalate.cruiser],
  ['marshalate-destroyer', SHIPS.marshalate.destroyer],
];

const SVG_PATH = /^M[\d\s.,MLHVCSQTAZ-]+$/i;

describe('ship folders', () => {
  test('list every ship once, in a fixed order', () => {
    const joined = Object.entries(SHIPS).flatMap(([side, ships]) =>
      Object.entries(ships).map(([shipClass, ship]) => [`${side}-${shipClass}`, ship]),
    );
    expect(joined).toEqual(all);
  });

  test.each(all)('%s has names, its own model and an outline', (id, ship) => {
    expect(ship.name.full).not.toBe('');
    expect(ship.name.short).not.toBe('');
    expect(ship.model).toMatch(new RegExp(`/${id}\\.glb$`));
    expect(ship.outline.hull).toMatch(SVG_PATH);
    expect(ship.outline.lines).toMatch(SVG_PATH);
  });

  test('both sides have a fleet marker', () => {
    for (const { destroyer } of Object.values(SHIPS)) {
      expect(destroyer.marker.model).toMatch(/\.glb$/);
    }
  });
});
