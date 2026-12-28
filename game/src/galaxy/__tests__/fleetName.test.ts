// @vitest-environment node
//
// `fleetDisplayName` determinism + shape coverage. The name is presentation
// only (never stored on sim state), but it must be a stable pure function of
// the fleet id and its owner so every peer renders the same name and re-renders
// don't flicker. The distribution check guards against a future word-list / hash
// change collapsing every fleet to one name.

import { describe, expect, test } from 'vitest';

import { FLEET_NAMES, type FleetNameText } from '@content/text/fleet-names';
import { seedArmistice } from '@core/scenarios/index';

import { fleetDisplayName } from '../fleetName';

/** Every name a side's fleets can have. */
function possibleNames({ officers, ordinals, name }: FleetNameText): Set<string> {
  return new Set(
    officers.flatMap((officer) => ordinals.map((ordinal) => name({ officer, ordinal }))),
  );
}

describe.each(['charter', 'marshalate'] as const)('fleetDisplayName for the %s', (owner) => {
  const possible = possibleNames(FLEET_NAMES[owner]);

  test('returns the same name for the same id across calls', () => {
    for (const id of ['peer-A-fleet-0', 'peer-A-fleet-1', 'peer-B-fleet-7', 'x']) {
      expect(fleetDisplayName(id, owner)).toBe(fleetDisplayName(id, owner));
    }
  });

  test("builds every name from the owner's words, also for an empty id", () => {
    expect(possible.size).toBeGreaterThanOrEqual(100);
    for (const id of ['peer-A-fleet-0', 'fleet-charter-home', 'x', '']) {
      expect(possible).toContain(fleetDisplayName(id, owner));
    }
  });

  test('spreads sequential fleet ids across many distinct names', () => {
    const names = new Set<string>();
    for (let i = 0; i < 40; i++) {
      names.add(fleetDisplayName(`peer-A-fleet-${i}`, owner));
    }
    // A healthy hash spread should not collapse 40 sequential ids onto a
    // handful of names; require comfortably more than one bucket.
    expect(names.size).toBeGreaterThan(20);
  });
});

describe('the form of the names', () => {
  test('a Charter fleet starts with its commander, a Marshalate fleet ends with one', () => {
    for (let i = 0; i < 40; i++) {
      expect(fleetDisplayName(`peer-A-fleet-${i}`, 'charter')).toMatch(/^[A-Z][a-z]+’s \w+ Fleet$/);
      expect(fleetDisplayName(`peer-A-fleet-${i}`, 'marshalate')).toMatch(
        /^\w+ Convoy, [A-Z][a-z]+$/,
      );
    }
  });

  test('a new game starts with a fleet of Halloran’s and one of Reeve’s', () => {
    for (const fleet of seedArmistice(1, 'charter', 'marshalate').fleets) {
      expect(fleetDisplayName(fleet.id, fleet.ownerFactionId)).toMatch(/Halloran|Reeve/);
    }
  });
});
