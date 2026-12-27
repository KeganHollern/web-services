// @vitest-environment node
// Real headless wars, using the shipped commanders and encounter simulation.
// pnpm vitest run -c scripts/vitest.playtest.config.ts scripts/ai-playtest.test.ts
// Optional comparison against a saved previous commander module:
// AI_BASELINE_DRIVER=/absolute/path/commander/driver.ts <command above>
// Keep that module's relative imports alongside it (including ../power.ts).
import { test } from 'vitest';
import { CommanderAiDriver } from '@ai/index';
import { RngStream } from '@core/rng';
import type { AiDriver } from '@session/aiPeer';
import { runHeadlessMatch } from '../tests/ai/headlessMatch';
import { createBenchmarkGalaxy } from '../tests/ai/benchmarkGalaxy';

test('commander benchmark, equal credits and cadence, both faction starts', async () => {
  const candidatePath = process.env.AI_CANDIDATE_DRIVER;
  const Candidate = candidatePath
    ? ((await import(/* @vite-ignore */ candidatePath))
        .CommanderAiDriver as typeof CommanderAiDriver)
    : CommanderAiDriver;
  const baselinePath = process.env.AI_BASELINE_DRIVER;
  const baseline = baselinePath
    ? ((await import(/* @vite-ignore */ baselinePath)) as {
        CommanderAiDriver: typeof CommanderAiDriver;
      })
    : null;
  for (const map of ['authored', 'symmetric'] as const) {
    for (const seed of [0xa15ed, 0xfa11b4ce, 2026]) {
      for (const side of ['charter', 'marshalate'] as const) {
        const other = side === 'charter' ? 'marshalate' : 'charter';
        const options = (factionId: string) => ({
          factionId,
          cadenceK: 20,
          rng: new RngStream(`benchmark:${seed}:${factionId}`),
          perfectInfo: true,
        });
        const commander = new Candidate(options(side));
        const opponent: AiDriver = baseline
          ? new baseline.CommanderAiDriver(options(other))
          : new CommanderAiDriver(options(other));
        const result = runHeadlessMatch({
          initialGalaxy: map === 'symmetric' ? createBenchmarkGalaxy(seed) : undefined,
          seed,
          drivers: {
            charter: side === 'charter' ? commander : opponent,
            marshalate: side === 'marshalate' ? commander : opponent,
          },
        });
        console.log(
          JSON.stringify({
            seed,
            map,
            commander: side,
            opponent: baseline ? 'previous-commander' : 'current-commander',
            ...result,
          }),
        );
      }
    }
  }
}, 600_000);
