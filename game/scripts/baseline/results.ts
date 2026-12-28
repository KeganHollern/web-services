// The result file of measure.ts: one row of numbers per match, and the sums.

import type { SideIds } from './ids.ts';
import type { MatchRecord } from './match.ts';

export type Results = {
  readonly code: string;
  readonly uncommittedChanges: boolean;
  readonly node: string;
  readonly sides: SideIds;
  readonly recordedIdText: boolean;
  readonly jitter: number;
  /** Per map, one row per match, in the order of `FIELDS`. */
  readonly maps: Readonly<Record<string, readonly (readonly number[])[]>>;
};

export const FIELDS = [
  'seed',
  'winner', // 1 = side a, 2 = side b, 0 = nobody within 20 minutes
  'ticks',
  'battles',
  'battleTicks',
  ...['built', 'lost'].flatMap((what) =>
    ['A', 'B'].flatMap((side) =>
      ['frigate', 'cruiser', 'destroyer'].map((cls) => `${what}${side}.${cls}`),
    ),
  ),
  'lostCapturingA',
  'lostCapturingB',
  'worldsAtEndA',
  'worldsAtEndB',
  'fleetValueAtEndA',
  'fleetValueAtEndB',
  // … then worlds held by a and b at minute 0, 1, 2 and so on
];

export function toRow(r: MatchRecord): number[] {
  return [
    ...[r.seed, r.winner, r.ticks, r.battles, r.battleTicks],
    ...[...r.built, ...r.lost, r.lostCapturing, r.worldsAtEnd, r.fleetValueAtEnd].flat(),
    ...r.worlds.flat(),
  ];
}

type Row = readonly number[];
const at = (row: Row, field: string): number => row[FIELDS.indexOf(field)]!;
const TICKS_A_MINUTE = 1800;

/** Worlds held at a given minute; a finished match keeps its final count. */
function worldsAt(row: Row, minute: number, side: 0 | 1): number {
  const i = FIELDS.length + minute * 2 + side;
  return i < row.length ? row[i]! : at(row, side === 0 ? 'worldsAtEndA' : 'worldsAtEndB');
}

export type Metric = { readonly name: string; readonly of: (row: Row) => number };

const SHIPS: readonly Metric[] = FIELDS.filter((f) => /^(built|lost)[AB]\./.test(f)).map((f) => ({
  name: f.replace(
    /^(built|lost)([AB])\./,
    (_, what: string, side: string) => `${what} by ${side.toLowerCase()}: `,
  ),
  of: (row) => at(row, f),
}));

export const METRICS: readonly Metric[] = [
  { name: 'won by a', of: (r) => (at(r, 'winner') === 1 ? 1 : 0) },
  { name: 'won by b', of: (r) => (at(r, 'winner') === 2 ? 1 : 0) },
  { name: 'nobody won', of: (r) => (at(r, 'winner') === 0 ? 1 : 0) },
  { name: 'length, minutes', of: (r) => at(r, 'ticks') / TICKS_A_MINUTE },
  { name: 'battles', of: (r) => at(r, 'battles') },
  {
    name: 'battle length, seconds',
    of: (r) => (at(r, 'battles') === 0 ? 0 : at(r, 'battleTicks') / at(r, 'battles') / 30),
  },
  ...SHIPS,
  { name: 'worn out capturing, a', of: (r) => at(r, 'lostCapturingA') },
  { name: 'worn out capturing, b', of: (r) => at(r, 'lostCapturingB') },
  ...[2, 4, 6, 8, 10, 12, 15].flatMap((minute): Metric[] => [
    { name: `worlds of a, minute ${minute}`, of: (r) => worldsAt(r, minute, 0) },
    { name: `worlds of b, minute ${minute}`, of: (r) => worldsAt(r, minute, 1) },
  ]),
];

export type Estimate = { readonly mean: number; readonly se: number };

export function estimate(rows: readonly Row[], metric: Metric): Estimate {
  const values = rows.map(metric.of);
  const n = values.length;
  const mean = values.reduce((sum, v) => sum + v, 0) / n;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / Math.max(1, n - 1);
  return { mean, se: Math.sqrt(variance / n) };
}

const Z = 1.96;

/** 95% interval of a share, by Wilson's formula (it stays sensible at 0% and 100%). */
export function shareInterval(share: number, n: number): readonly [number, number] {
  const middle = share + Z ** 2 / (2 * n);
  const half = Z * Math.sqrt((share * (1 - share)) / n + Z ** 2 / (4 * n * n));
  const scale = 1 + Z ** 2 / n;
  return [Math.max(0, (middle - half) / scale), Math.min(1, (middle + half) / scale)];
}

const isShare = (metric: Metric): boolean => /won/.test(metric.name);
const percent = (x: number): string => `${(100 * x).toFixed(1)}%`;

export function show(rows: readonly Row[], metric: Metric): string {
  const { mean, se } = estimate(rows, metric);
  if (isShare(metric)) {
    const [low, high] = shareInterval(mean, rows.length);
    return `${percent(mean)} (${percent(low)} to ${percent(high)})`;
  }
  return `${mean.toFixed(2)} ± ${(Z * se).toFixed(2)}`;
}

export function summarise(results: Results): string {
  const lines: string[] = [];
  for (const [map, rows] of Object.entries(results.maps)) {
    const distinct = new Set(rows.map((r) => r.slice(1).join())).size;
    lines.push(
      `${map}: ${rows.length} matches, ${distinct} of them different; ` +
        `a = ${results.sides.a}, b = ${results.sides.b}, jitter ${results.jitter}; mean, 95% interval`,
    );
    for (const m of METRICS) lines.push(`  ${m.name.padEnd(26)} ${show(rows, m)}`);
    lines.push('');
  }
  return lines.join('\n');
}
