// @vitest-environment node

import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';

import { sideAbout, sideColor, sideText } from '../sideText';

describe('sideText', () => {
  test('knows both sides by id', () => {
    expect(sideText('charter').title).toBe('The Charter');
    expect(sideText('marshalate').inText).toBe('the Marshalate');
    expect(sideColor('charter')).toBe(SIDES.charter.color);
    expect(sideAbout('marshalate')).toBe(SIDES.marshalate.about);
  });

  test('an unknown side shows its fallback, or its id', () => {
    expect(sideText('ghost').name).toBe('ghost');
    expect(sideText('ghost', 'Ghosts').inText).toBe('Ghosts');
    expect(sideAbout('ghost')).toBe('');
  });
});
