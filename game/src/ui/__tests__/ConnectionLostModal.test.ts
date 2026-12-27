// @vitest-environment node
//
// Connection-lost modal copy. `src/ui/**` rendering is coverage-exempt
// (verified by the manual MP smoke), but `connectionLostCopy` is a pure
// reason→copy mapping, so it is unit-tested here (the same posture as
// GameOverScreen's `gameOverCopy`).

import { describe, expect, test } from 'vitest';

import { CONNECTION_LOST } from '@content/text/connection';
import type { CloseReason } from '@session/peer';

import { connectionLostCopy } from '../ConnectionLostModal';

describe('connectionLostCopy', () => {
  test('a remote hang-up reads as the other player disconnecting', () => {
    expect(connectionLostCopy({ kind: 'remote' })).toEqual(CONNECTION_LOST.remote);
  });

  test('a transport error reads as a failed P2P connection', () => {
    const reason: CloseReason = { kind: 'transport-error', detail: 'ICE failed' };
    expect(connectionLostCopy(reason)).toEqual(CONNECTION_LOST['transport-error']);
  });

  test('a local close has neutral copy (the host filters it before showing)', () => {
    expect(connectionLostCopy({ kind: 'local' })).toEqual(CONNECTION_LOST.local);
  });

  test('says something different, and never nothing, for each reason', () => {
    const details = Object.values(CONNECTION_LOST).map((copy) => copy.detail);
    expect(new Set(details).size).toBe(3);
    expect(details).not.toContain('');
  });
});
