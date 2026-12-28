// @vitest-environment node
import { describe, expect, test } from 'vitest';

import { inviteLink, readInvite } from '../invite';

describe('invite links', () => {
  test('lead to the game itself, whatever else is in the address', () => {
    expect(inviteLink('https://lystic.dev/armistice/?stats=1#x', 'ABC123')).toBe(
      'https://lystic.dev/armistice/?room=ABC123',
    );
  });

  test('are read back, and the code leaves the address bar', () => {
    expect(readInvite(inviteLink('https://lystic.dev/armistice/', 'ABC123'))).toEqual({
      roomId: 'ABC123',
      rest: 'https://lystic.dev/armistice/',
    });
    expect(readInvite('https://lystic.dev/armistice/?room=%20abc123&stats=1')).toEqual({
      roomId: 'ABC123',
      rest: 'https://lystic.dev/armistice/?stats=1',
    });
  });

  test('an address without a code is no invitation', () => {
    expect(readInvite('https://lystic.dev/armistice/')).toBeNull();
    expect(readInvite('https://lystic.dev/armistice/?room=')).toBeNull();
  });
});
