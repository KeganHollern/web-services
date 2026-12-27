// @vitest-environment node
//
// Asserts core/ runs in the default Vitest environment (Node) with zero DOM
// coupling (src/core/README.md). The explicit `node` directive pins the env
// for this file regardless of what other test files in the same pool may
// opt into; if a future change flips the project default away from `node`,
// this test still verifies the Node-purity invariant rather than silently
// following the new default.
//
// If a future change accidentally pulls a DOM-dependent module into core/
// (e.g. importing three, importing from `@render/`, calling `document.…`),
// the offending import either crashes the suite at load time or this test's
// assertions about missing globals start failing.
//
// This is the structural complement to the `rng.jsdom.test.ts` cross-env
// determinism check: that file proves seedrandom output matches Node↔jsdom;
// this file proves nothing in core/ requires a DOM in the first place.

import { describe, expect, test } from 'vitest';

// Importing the public barrel is the load-time check: any new core/ file
// pulling in DOM-only code would throw here under Node.
import * as core from '../index';

describe('core/ DOM-free invariant', () => {
  test('the default test environment is Node — no window, no document', () => {
    // This file deliberately omits the `// @vitest-environment jsdom`
    // directive, so it runs under whatever vite.config.ts defaults to. If
    // someone flips the default to jsdom, both assertions fail and the
    // contract is reviewed.
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('the core/ barrel imports cleanly under Node', () => {
    // Spot-check a value export from each module reachable through the
    // barrel; the import statement above is the actual structural check.
    expect(typeof core.SIM_TICK_HZ).toBe('number');
    expect(typeof core.createClock).toBe('function');
    expect(typeof core.RngStream).toBe('function');
    expect(typeof core.seedBattle).toBe('function');
    expect(typeof core.applyBattleResult).toBe('function');
  });

  test('createClock works without DOM globals when injected with fake deps', () => {
    // The browser-deps shim is the only wall-clock boundary; with custom
    // deps we should never reach it. This proves the sim path is DOM-free.
    let virtualTime = 0;
    const queue: Array<() => void> = [];
    const clock = core.createClock({
      now: () => virtualTime,
      schedule: (cb) => {
        queue.push(cb);
      },
    });

    let ticks = 0;
    clock.setSimCallback(() => {
      ticks++;
    });
    clock.start();

    // Drive enough simulated wall time for one sim period and fire the
    // pending frame.
    virtualTime += 1000 / core.SIM_TICK_HZ;
    queue.shift()?.();

    expect(ticks).toBe(1);
    expect(clock.getTick()).toBe(1);
  });
});
