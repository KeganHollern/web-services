// @vitest-environment node
//
// The pure half of LaunchErrorScreen: which sentence the player reads. The
// rendering is checked by hand, like the other `src/ui/**` screens.

import { describe, expect, test } from 'vitest';

import { SaveLoadError } from '@lobby/bootstrap';

import { LAUNCH_FAILED_TEXT, launchErrorText } from '../LaunchErrorScreen';

describe('launchErrorText', () => {
  test('a save from an older version is named as such', () => {
    const error = new SaveLoadError('autosave', { kind: 'version-too-old', detail: 'version 1' });
    expect(launchErrorText(error)).toBe(
      "This save is from an older version of the game and can't be loaded.",
    );
  });

  test('anything else gets the general sentence, without technical details', () => {
    expect(launchErrorText(new Error('seedArmistice: boom'))).toBe(LAUNCH_FAILED_TEXT);
    expect(launchErrorText(undefined)).toBe(LAUNCH_FAILED_TEXT);
  });
});
