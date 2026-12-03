import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnswersSchema, layoutOf, type AnswersInput } from '../src/answers.js';
import { loadCatalog } from '../src/catalog.js';
import { resolveInstall } from '../src/config.js';
import { syntheticMachine } from '../src/hardware.js';
import { repoRoot } from '../src/util.js';

export const GB = 1024;
// `existing: {}`: the same catalogue on every machine, whether or not this checkout has workers/paths.local.json.
export const catalog = loadCatalog({ existing: {} });
export const repo = repoRoot();
export const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `moonpie-installer-${name}-`));

export const MACHINES = {
  none: syntheticMachine([], 32 * GB),
  one8: syntheticMachine([8 * GB], 32 * GB),
  one24: syntheticMachine([24 * GB], 64 * GB),
  two24: syntheticMachine([24 * GB, 24 * GB], 128 * GB),
  four32: syntheticMachine([32 * GB, 32 * GB, 32 * GB, 32 * GB], 252 * GB, 'Tesla V100-PCIE-32GB'),
  eight80: syntheticMachine(new Array<number>(8).fill(80 * GB), 1024 * GB),
};

/** Answers that select every catalogue model for download into a fresh data directory. */
export function everything(home: string, extra: AnswersInput = {}): AnswersInput {
  return {
    home,
    repo,
    llm: { models: catalog.llm.map((entry) => ({ id: entry.id, choice: 'install' as const, mmproj: { choice: 'install' as const } })) },
    generators: Object.fromEntries(catalog.generators.map((model) => [model.id, { choice: 'install' as const, env: 'build' as const }])),
    ...extra,
  };
}

export function resolveFor(machine: keyof typeof MACHINES, input: AnswersInput) {
  const answers = AnswersSchema.parse(input);
  const layout = layoutOf(answers, repo);
  return { answers, layout, resolved: resolveInstall(answers, catalog, MACHINES[machine], layout) };
}
