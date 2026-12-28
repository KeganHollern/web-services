// @vitest-environment node
//
// `createReturnToLobby` coverage. The teardown order and idempotency are the
// load-bearing contract: the Session is disposed, the SceneManager is torn
// down, and the lobby is remounted — once, in that order, regardless of how
// many times the button is clicked.

import { describe, expect, test, vi } from 'vitest';

import { createReturnToLobby } from '../returnToLobby';

describe('createReturnToLobby', () => {
  test('disposes session, then scene manager, then remounts lobby — in order', () => {
    const calls: string[] = [];
    const returnToLobby = createReturnToLobby({
      disposeSession: () => calls.push('session'),
      disposeSceneManager: () => calls.push('scene'),
      remountLobby: () => calls.push('lobby'),
    });

    returnToLobby();

    expect(calls).toEqual(['session', 'scene', 'lobby']);
  });

  test('is idempotent — a second invocation is a no-op', () => {
    const disposeSession = vi.fn();
    const disposeSceneManager = vi.fn();
    const remountLobby = vi.fn();
    const returnToLobby = createReturnToLobby({
      disposeSession,
      disposeSceneManager,
      remountLobby,
    });

    returnToLobby();
    returnToLobby();
    returnToLobby();

    expect(disposeSession).toHaveBeenCalledTimes(1);
    expect(disposeSceneManager).toHaveBeenCalledTimes(1);
    expect(remountLobby).toHaveBeenCalledTimes(1);
  });
});
