// @vitest-environment node
//
// Economic-tier labelling for display (`incomeTierLabel`). The bands mirror the
// authored income tiers in `content/map`; this pins the band
// boundaries so the PlanetPanel "Value:" line grades worlds consistently.

import { describe, expect, test } from 'vitest';

import { incomeTierLabel } from '@core/balance';

describe('incomeTierLabel', () => {
  test.each([
    [24, 'Capital'],
    [21, 'Capital'], // lower boundary of Capital
    [20, 'Major'],
    [17, 'Major'], // lower boundary of Major
    [16, 'Rich'], // the richest worlds on the map
    [13, 'Rich'], // lower boundary of Rich
    [12, 'Prosperous'], // prosperous mid-worlds baseline band
    [9, 'Prosperous'], // lower boundary of Prosperous
    [8, 'Modest'], // modest frontier / war-torn worlds
    [6, 'Modest'], // lower boundary of Modest
    [5, 'Backwater'], // wastelands / primitive backwaters
    [3, 'Backwater'], // the poorest world on the map
    [0, 'Backwater'], // floor
  ])('income %d → %s', (income, expected) => {
    expect(incomeTierLabel(income)).toBe(expected);
  });
});
