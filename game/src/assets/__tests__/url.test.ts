import { afterEach, describe, expect, it, vi } from 'vitest';

import { publicUrl } from '../url';

describe('publicUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts at the top of the address in a normal build', () => {
    expect(publicUrl('draco/')).toBe('/draco/');
  });

  it('puts the folder in front when the game lives in one', () => {
    vi.stubEnv('BASE_URL', '/armistice/');
    expect(publicUrl('version.json')).toBe('/armistice/version.json');
  });
});
