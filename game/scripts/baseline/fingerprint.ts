// The fingerprint of the rules: hashes of two recorded replays and ten matches.
//
//   node scripts/baseline/fingerprint.ts check            compare with the saved one
//   node scripts/baseline/fingerprint.ts record           save a new one
//   node scripts/baseline/fingerprint.ts rehearse <a> <b> rename the sides in memory, then check
//   node scripts/baseline/fingerprint.ts dump <map> <seed> <tick>   print one state, ids neutral
//
// What the results mean, and when to use which: docs/baseline.md.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Plugin } from 'vite';

import { FIXTURES, load, recordedIdText, renameSides, ROOT, spyOnReplays } from './bundle.ts';
import { CURRENT_SIDES, NEUTRAL_SIDES, RECORDED_SIDES, type SideIds } from './ids.ts';
import type * as MatchModule from './match.ts';
import type * as ReplayModule from './replays.ts';

const FILE = path.join(FIXTURES, 'fingerprints.json');
const EVERY = 100;
const JITTER = 3;
const MATCHES = (['authored', 'symmetric'] as const).flatMap((map) =>
  [101, 102, 103, 104, 105].map((seed) => ({ map, seed })),
);

type Run = { readonly name: string; readonly every: number; raw: string; neutral: string };
type Saved = { readonly recordedWith: SideIds; readonly jitter: number; readonly runs: Run[] };

const readJson = (file: string): never =>
  JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures', file), 'utf8')) as never;

async function takeAll(sides: SideIds, plugins: readonly Plugin[]): Promise<Run[]> {
  const replays = await load<typeof ReplayModule>('replays.ts', [...plugins, spyOnReplays()]);
  const { playMatch } = await load<typeof MatchModule>('match.ts', plugins);
  const played = await replays.playReplays(
    readJson('replay/v0-battle-only.json'),
    readJson('replays/v1-mp-galaxy-ai.json'),
    sides,
  );
  const run = (name: string, every: number, f: MatchModule.Fingerprint): Run => ({
    name,
    every,
    raw: f.raw.join(' '),
    neutral: f.neutral.join(' '),
  });
  const runs = [
    run('replay v0-battle-only', 1, played.battle),
    run('replay v1-mp-galaxy-ai, against the AI', 1, played.galaxyWithAi),
    run('replay v1-mp-galaxy-ai, two players', 1, played.galaxyTwoPlayers),
  ];
  for (const { map, seed } of MATCHES) {
    const match = playMatch({ map, seed, jitter: JITTER, sides, fingerprintEvery: EVERY });
    runs.push(run(`match ${map} ${seed}`, EVERY, match.fingerprint));
  }
  return runs;
}

/** The first tick where two hash lists differ, or null. */
function firstDifference(a: string, b: string, every: number): number | null {
  const [x, y] = [a.split(' '), b.split(' ')];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i * every;
  return null;
}

function report(saved: Saved, now: readonly Run[], which: 'raw' | 'neutral'): number {
  let same = 0;
  for (const old of saved.runs) {
    const run = now.find((r) => r.name === old.name);
    if (run === undefined) throw new Error(`no run called '${old.name}'`);
    const at = firstDifference(old[which], run[which], old.every);
    if (at === null) same++;
    else {
      const from = old.every === 1 ? '' : ` (looked at every ${old.every} ticks)`;
      console.log(`    ${old.name}: differs from tick ${at}${from}`);
    }
  }
  console.log(`  ${which} fingerprint: ${same} of ${saved.runs.length} identical`);
  return saved.runs.length - same;
}

async function check(sides: SideIds, rename: readonly Plugin[]): Promise<number> {
  const saved = JSON.parse(readFileSync(FILE, 'utf8')) as Saved;
  const renamed = sides.a !== saved.recordedWith.a || sides.b !== saved.recordedWith.b;
  if (!renamed) {
    const now = await takeAll(sides, rename);
    return report(saved, now, 'raw') + report(saved, now, 'neutral');
  }
  console.log(`Sides are now '${sides.a}' and '${sides.b}'.`);
  console.log('As the game would really play:');
  report(saved, await takeAll(sides, rename), 'neutral');
  console.log('With the two places that read id text given the recorded ids:');
  const help = recordedIdText(sides, saved.recordedWith);
  return report(saved, await takeAll(sides, [...rename, help]), 'neutral');
}

const [command = 'check', ...args] = process.argv.slice(2);
if (command === 'record') {
  const saved: Saved = {
    recordedWith: CURRENT_SIDES,
    jitter: JITTER,
    runs: await takeAll(CURRENT_SIDES, []),
  };
  writeFileSync(FILE, `${JSON.stringify(saved, null, 2)}\n`);
  console.log(`saved ${saved.runs.length} runs to ${path.relative(ROOT, FILE)}`);
} else if (command === 'check') {
  process.exitCode = (await check(CURRENT_SIDES, [])) === 0 ? 0 : 1;
} else if (command === 'rehearse' && args.length === 2) {
  const sides: SideIds = { a: args[0]!, b: args[1]! };
  const left = await check(sides, [renameSides(CURRENT_SIDES, sides)]);
  process.exitCode = left === 0 ? 0 : 1;
} else if (command === 'dump' && args.length === 3) {
  const { playMatch, neutralState } = await load<typeof MatchModule>('match.ts');
  const tick = Number(args[2]);
  playMatch({
    map: args[0] as MatchModule.MapName,
    seed: Number(args[1]),
    jitter: JITTER,
    ticks: tick + 1,
    onTick(galaxy) {
      if (galaxy.tick !== tick) return;
      console.log(JSON.stringify(neutralState(galaxy, CURRENT_SIDES), null, 2));
    },
  });
} else {
  console.error(
    'usage: fingerprint.ts check | record | rehearse <a> <b> | dump <map> <seed> <tick>',
  );
  console.error(
    `(sides now: ${CURRENT_SIDES.a}, ${CURRENT_SIDES.b}; recorded: ${RECORDED_SIDES.a},`,
  );
  console.error(`${RECORDED_SIDES.b}; placeholders: ${NEUTRAL_SIDES.a}, ${NEUTRAL_SIDES.b})`);
  process.exitCode = 2;
}
