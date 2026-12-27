// Computer against computer, many times, on three threads.
//
//   node scripts/baseline/measure.ts --out new.json [--map authored|symmetric] [--seeds 1-400]
//        [--jitter 3] [--rehearse <a>,<b>] [--recorded-id-text] [--threads 3]
//
// An existing --out file made with the same code and settings is added to, so a
// long run can be split: --seeds 1-100, then --seeds 101-200, and so on.
// Then: node scripts/baseline/compare.ts old.json new.json

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

import type * as MatchModule from './match.ts';
import type { SideIds } from './ids.ts';
import { summarise, toRow, type Results } from './results.ts';

type Job = { readonly map: MatchModule.MapName; readonly seed: number };
type Task = {
  readonly file: string;
  readonly jobs: readonly Job[];
  readonly jitter: number;
  readonly sides: SideIds;
};

async function work(task: Task): Promise<void> {
  const { playMatch } = (await import(pathToFileURL(task.file).href)) as typeof MatchModule;
  for (const job of task.jobs) {
    const { record } = playMatch({ ...job, jitter: task.jitter, sides: task.sides });
    parentPort!.postMessage({ map: job.map, row: toRow(record) });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      map: { type: 'string' },
      seeds: { type: 'string', default: '1-400' },
      jitter: { type: 'string', default: '3' },
      threads: { type: 'string', default: '3' },
      rehearse: { type: 'string' },
      'recorded-id-text': { type: 'boolean', default: false },
    },
  });
  if (values.out === undefined) throw new Error('--out <file.json> is needed');
  const { bundle, discard, recordedIdText, renameSides, ROOT } = await import('./bundle.ts');
  const { CURRENT_SIDES, RECORDED_SIDES } = await import('./ids.ts');

  const maps = (
    values.map === undefined ? ['authored', 'symmetric'] : [values.map]
  ) as Job['map'][];
  const [from, to] = values.seeds.split('-').map(Number) as [number, number];
  const jobs = maps.flatMap((map) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ map, seed: from + i })),
  );
  const [a, b] = values.rehearse?.split(',') ?? [];
  const sides = a !== undefined && b !== undefined ? { a, b } : CURRENT_SIDES;
  const file = await bundle('match.ts', [
    ...(sides === CURRENT_SIDES ? [] : [renameSides(CURRENT_SIDES, sides)]),
    ...(values['recorded-id-text'] ? [recordedIdText(sides, RECORDED_SIDES)] : []),
  ]);
  const jitter = Number(values.jitter);
  const threads = Number(values.threads);

  const started = Date.now();
  const rows: Record<string, number[][]> = {};
  await Promise.all(
    Array.from({ length: threads }, (_, k) => {
      const task: Task = { file, jitter, sides, jobs: jobs.filter((_, i) => i % threads === k) };
      return new Promise<void>((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: task });
        worker.on('message', (m: { map: string; row: number[] }) =>
          (rows[m.map] ??= []).push(m.row),
        );
        worker.on('error', reject);
        worker.on('exit', () => resolve());
      });
    }),
  );
  discard(file);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  const settings = {
    // The last commit that touched the game or the match code.
    code: git('log', '-1', '--format=%H', '--', 'src', 'tests/ai'),
    uncommittedChanges: git('status', '--porcelain', '--', 'src', 'tests/ai') !== '',
    node: process.version,
    sides,
    recordedIdText: values['recorded-id-text'],
    jitter,
  };
  if (existsSync(values.out)) {
    const { maps: earlier, ...rest } = JSON.parse(readFileSync(values.out, 'utf8')) as Results;
    if (JSON.stringify(rest) !== JSON.stringify(settings)) {
      throw new Error(`${values.out} was made with other code or settings`);
    }
    for (const [map, list] of Object.entries(earlier)) {
      const fresh = new Set(rows[map]?.map((r) => r[0]));
      rows[map] = [...(rows[map] ?? []), ...list.filter((r) => !fresh.has(r[0]!))] as number[][];
    }
  }
  for (const list of Object.values(rows)) list.sort((x, y) => x[0]! - y[0]!);
  const order = Object.keys(rows).sort();
  const results: Results = {
    ...settings,
    maps: Object.fromEntries(order.map((map) => [map, rows[map]!])),
  };
  writeFileSync(values.out, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`${jobs.length} matches in ${Math.round((Date.now() - started) / 1000)} s\n`);
  console.log(summarise(results));
}

if (isMainThread) await main();
else await work(workerData as Task);
