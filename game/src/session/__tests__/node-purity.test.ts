// The session/ module depends only on `core/` and runs in Node without
// anything from the browser, so the determinism tests can use it
// unchanged.
//
// The default Vitest environment in vite.config.ts is `node`; this test
// pins that promise as a contract by asserting the import succeeds with no
// `window` / `document` in scope, then exercising the API end-to-end.

import { describe, expect, test } from 'vitest';
import * as sessionModule from '../index';

describe('session/ Node purity', () => {
  test('runs in a Node-flavored environment (no window / document globals)', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('barrel exports the public TS.1 surface', () => {
    expect(typeof sessionModule.createLoopbackPair).toBe('function');
    expect(typeof sessionModule.encodeCommands).toBe('function');
    expect(typeof sessionModule.decodeCommands).toBe('function');
  });

  test('end-to-end: encode → loopback send → decode in Node', async () => {
    const { createLoopbackPair, encodeCommands, decodeCommands } = sessionModule;
    const [a, b] = createLoopbackPair('a', 'b');

    const sent = [
      {
        scope: { kind: 'galaxy' as const },
        type: 'noop',
        payload: { hello: 'world' },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];

    const received: ReturnType<typeof decodeCommands>[] = [];
    b.onMessage((bytes) => received.push(decodeCommands(bytes)));

    a.send(encodeCommands(sent));
    await Promise.resolve();

    expect(received).toEqual([sent]);
  });
});
