// @vitest-environment node

import { describe, expect, test } from 'vitest';

import { plural, withA } from '../plural';

describe('plural', () => {
  test('ordinary English', () => {
    expect(['Witness', 'Assize', 'Torch', 'Galley', 'Ferry'].map(plural)).toEqual([
      'Witnesses',
      'Assizes',
      'Torches',
      'Galleys',
      'Ferries',
    ]);
  });

  test('puts the right article in front', () => {
    expect(['Witness', 'Assize', 'Mattock'].map(withA)).toEqual([
      'a Witness',
      'an Assize',
      'a Mattock',
    ]);
  });
});
