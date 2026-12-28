// node scripts/baseline/compare.ts results.json            print one result file
// node scripts/baseline/compare.ts old.json new.json       compare two
//
// Exit code 1 when a number moved by more than 3 standard errors. With 34 numbers
// per map, chance alone does that in about one comparison in five.

import { readFileSync } from 'node:fs';

import { estimate, METRICS, show, summarise, type Results } from './results.ts';

const read = (file: string): Results => JSON.parse(readFileSync(file, 'utf8')) as Results;
const [oldFile, newFile] = process.argv.slice(2);

if (oldFile === undefined) {
  console.error('usage: compare.ts <results.json> [<newer results.json>]');
  process.exitCode = 2;
} else if (newFile === undefined) {
  console.log(summarise(read(oldFile)));
} else {
  const [before, after] = [read(oldFile), read(newFile)];
  if (before.jitter !== after.jitter) console.log('Careful: the two files used another jitter.\n');
  let found = 0;
  for (const [map, oldRows] of Object.entries(before.maps)) {
    const newRows = after.maps[map];
    if (newRows === undefined) continue;
    const bySeed = new Map(newRows.map((r) => [r[0], r.join()]));
    const shared = oldRows.filter((r) => bySeed.has(r[0]));
    const same = shared.filter((r) => bySeed.get(r[0]) === r.join()).length;
    console.log(`${map}: ${same} of ${shared.length} matches with the same seed are identical`);
    if (same === shared.length && oldRows.length === newRows.length) continue;
    for (const metric of METRICS) {
      const [x, y] = [estimate(oldRows, metric), estimate(newRows, metric)];
      const error = Math.hypot(x.se, y.se);
      const z = error === 0 ? (x.mean === y.mean ? 0 : Infinity) : (y.mean - x.mean) / error;
      const flag = Math.abs(z) >= 3 ? 'DIFFERENT' : '';
      if (flag !== '') found++;
      const [was, now] = [show(oldRows, metric), show(newRows, metric)];
      console.log(`  ${metric.name.padEnd(26)} ${was.padEnd(26)} -> ${now.padEnd(26)} ${flag}`);
    }
  }
  console.log(found === 0 ? '\nNo real difference.' : `\n${found} numbers really differ.`);
  process.exitCode = found === 0 ? 0 : 1;
}
