// Same result in a browser as in Node? The local stand-in for
// `pnpm test:determinism` on a computer without Playwright's browsers.
//
//   <a Chromium-based browser with --remote-debugging-port=9333> must be running, then:
//   node scripts/baseline/browser.ts [--devtools http://127.0.0.1:9333] [--port 5192]
//
// It opens the repo's own test pages plus two whole computer matches and
// compares every value with Node. It covers one browser engine, not Firefox.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { createServer } from 'vite';

import type { DeterminismReport } from '../../tests/determinism/harness.ts';
import type { BrowserCanaryReport } from '../../tests/replay/canary-harness.ts';
import type { GalaxyBrowserReport } from '../../tests/replay/galaxy-canary-harness.ts';
import { load, ROOT, spyOnReplays } from './bundle.ts';
import { CURRENT_SIDES } from './ids.ts';
import type * as MatchModule from './match.ts';
import type * as ReplayModule from './replays.ts';

const MATCHES: readonly MatchModule.MatchOptions[] = [
  { map: 'authored', seed: 101, jitter: 3, fingerprintEvery: 100 },
  { map: 'symmetric', seed: 101, jitter: 3, fingerprintEvery: 100 },
];

const { values: options } = parseArgs({
  options: {
    devtools: { type: 'string', default: 'http://127.0.0.1:9333' },
    port: { type: 'string', default: '5192' },
  },
});

type Page = {
  open(url: string): Promise<void>;
  /** Run an expression in the page and return its value as JSON. */
  ask<T>(expression: string): Promise<T>;
  close(): void;
};

async function openPage(): Promise<Page> {
  const url = `${options.devtools}/json/new?about:blank`;
  const target = (await (await fetch(url, { method: 'PUT' })).json()) as {
    id: string;
    webSocketDebuggerUrl: string;
  };
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  type Reply = {
    id?: number;
    error?: { message: string };
    result?: {
      result?: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
  };
  const waiting = new Map<number, (reply: Reply) => void>();
  socket.onmessage = (event) => {
    const reply = JSON.parse(String(event.data)) as Reply;
    if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
  };
  let last = 0;
  const send = async (method: string, params: object): Promise<NonNullable<Reply['result']>> => {
    const id = ++last;
    const reply = await new Promise<Reply>((resolve) => {
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    waiting.delete(id);
    if (reply.error !== undefined) throw new Error(reply.error.message);
    return reply.result ?? {};
  };
  return {
    async open(to) {
      await send('Page.navigate', { url: to });
    },
    async ask<T>(expression: string): Promise<T> {
      const { result, exceptionDetails: failed } = await send('Runtime.evaluate', {
        expression: `(async () => JSON.stringify(await (${expression})))()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (failed) throw new Error(failed.exception?.description ?? failed.text);
      return (result?.value === undefined ? undefined : JSON.parse(String(result.value))) as T;
    },
    close() {
      void fetch(`${options.devtools}/json/close/${target.id}`).catch(() => {});
      socket.close();
    },
  };
}

/** Wait for a test page to put its report (or its error) on `window`. */
async function reportOf<T>(page: Page, url: string, report: string, error: string): Promise<T> {
  await page.open(url);
  for (let tries = 0; tries < 150; tries++) {
    await sleep(200);
    // A page can be reloaded by Vite while it finds its dependencies.
    const failed = await page.ask<string | null>(`window.${error} ?? null`).catch(() => null);
    if (failed !== null) throw new Error(`${url}: ${failed}`);
    const found = await page.ask<T | null>(`window.${report} ?? null`).catch(() => null);
    if (found !== null) return found;
  }
  throw new Error(`${url}: no report after 30 s`);
}

/** The repo's math test page also runs in Node once it has somewhere to write. */
async function mathInNode(): Promise<DeterminismReport> {
  const window: { __determinism__?: DeterminismReport; __determinism_error__?: string } = {};
  Object.assign(globalThis, { window, document: { getElementById: () => null } });
  await load('../../tests/determinism/harness.ts');
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
  if (window.__determinism__ === undefined) throw new Error(window.__determinism_error__);
  return window.__determinism__;
}

let wrong = 0;
function compare(name: string, node: readonly string[], browser: readonly string[]): void {
  const size = Math.max(node.length, browser.length);
  const at = Array.from({ length: size }, (_, i) => i).find((i) => node[i] !== browser[i]);
  if (at !== undefined) wrong++;
  const verdict = at === undefined ? 'same' : `DIFFERENT from entry ${at}`;
  console.log(`${name.padEnd(50)} ${String(size).padStart(5)} values  ${verdict}`);
}

const fixture = (file: string): never =>
  JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures', file), 'utf8')) as never;

const server = await createServer({
  configFile: path.join(ROOT, 'vite.config.ts'),
  root: ROOT,
  logLevel: 'error',
  server: { host: '127.0.0.1', port: Number(options.port), strictPort: true, hmr: false },
});
await server.listen();
const base = `http://127.0.0.1:${options.port}`;
const page = await openPage();
try {
  const math = await reportOf<DeterminismReport>(
    page,
    `${base}/tests/determinism/harness.html`,
    '__determinism__',
    '__determinism_error__',
  );
  console.log(`Browser: ${math.userAgent}\nNode:    ${process.version} ${process.arch}\n`);
  const nodeMath = await mathInNode();
  const vectors = (r: DeterminismReport): string[] => Object.values(r.vector3Ops);
  const trig = (r: DeterminismReport): string[] =>
    Object.values(r.moduleLoadTrig).flatMap((t) => [t.cos, t.sin]);
  const spawn = (r: DeterminismReport): string[] => [r.spawnState, r.finalSimState];
  compare('vector maths', vectors(nodeMath), vectors(math));
  compare('sqrt', [nodeMath.mathPrimitives.sqrt], [math.mathPrimitives.sqrt]);
  compare('cos and sin of the turn rates the game uses', trig(nodeMath), trig(math));
  compare('battle start and end state', spawn(nodeMath), spawn(math));
  compare('100 ticks of aiming and moving', nodeMath.simTickHashes, math.simTickHashes);
  // Engines may round cos and sin differently, so other inputs only get a note.
  for (const f of ['cos', 'sin'] as const) {
    const numbers = (r: DeterminismReport): string[] => r.mathPrimitives[f].match(/.{16}/g) ?? [];
    const there = numbers(math);
    const off = numbers(nodeMath).filter((x, i) => x !== there[i]).length;
    if (off > 0) console.log(`  note: ${f} differs for ${off} of ${there.length} test inputs`);
  }

  const replays = await load<typeof ReplayModule>('replays.ts', [spyOnReplays()]);
  const node = await replays.playReplays(
    fixture('replay/v0-battle-only.json'),
    fixture('replays/v1-mp-galaxy-ai.json'),
    CURRENT_SIDES,
  );
  const hashes = (list: readonly { readonly hash: string }[]): string[] => list.map((h) => h.hash);
  const battle = await reportOf<BrowserCanaryReport>(
    page,
    `${base}/tests/replay/canary-harness.html`,
    '__replay__',
    '__replay_error__',
  );
  compare('replay v0-battle-only', node.battle.raw, hashes(battle.hashes));
  const galaxy = await reportOf<GalaxyBrowserReport>(
    page,
    `${base}/tests/replay/galaxy-canary-harness.html`,
    '__galaxyReplay__',
    '__galaxyReplay_error__',
  );
  compare(
    'replay v1-mp-galaxy-ai, against the AI',
    node.galaxyWithAi.raw,
    hashes(galaxy.loopbackAi),
  );
  compare('replay v1-mp-galaxy-ai, host', node.galaxyTwoPlayers.raw, hashes(galaxy.webrtcHost));
  compare('replay v1-mp-galaxy-ai, guest', node.galaxyTwoPlayers.raw, hashes(galaxy.webrtcGuest));

  const { playMatch } = await load<typeof MatchModule>('match.ts');
  for (const match of MATCHES) {
    const there = await page.ask<ReturnType<typeof playMatch>>(
      `import('/scripts/baseline/match.ts').then((m) => m.playMatch(${JSON.stringify(match)}))`,
    );
    const here = playMatch(match);
    compare(`match ${match.map} ${match.seed}`, here.fingerprint.raw, there.fingerprint.raw);
    if (JSON.stringify(here.record) !== JSON.stringify(there.record)) wrong++;
  }
} finally {
  page.close();
  await server.close();
}
console.log(wrong === 0 ? '\nThe browser agrees with Node.' : `\n${wrong} comparisons failed.`);
process.exit(wrong === 0 ? 0 : 1);
