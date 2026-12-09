import type { Answers, GeneratorAnswer } from './answers.js';
import { fitGenerator, type Catalog, type FitResult } from './catalog.js';
import type { Machine } from './hardware.js';

/**
 * Which generator models to download and keep ready. The wizard ticks the suggestions below; the person can opt out
 * of any model (or opt in to one that is off by default, with a warning). Only the models chosen here are written to
 * `config.pool.models`, so only they are registered by the server and listed by `GET /v1/capabilities`: agent
 * sessions offer exactly what is installed. `moonpie-setup add-model <id>` adds one later.
 *
 * Suggested by default (all rules in one place, `suggestGenerators`):
 *  1. A model that does not fit (no GPU, no card large enough, too little RAM) is off.
 *  2. A two-GPU model (video) is on only with two cards large enough BESIDES the LLM's card; on one large card it
 *     still runs (slower) but stays off by default.
 *  3. A model whose licence forbids commercial use (avatar) is off: opt in knowingly.
 *  4. Otherwise the catalogue's `default_choice` (Stable Audio 3 is off: its licence has a revenue threshold).
 *  5. A model whose dependency is off is off too (avatar needs voice; 3D needs cutout).
 *  6. No card can run its engine (an AMD card, a CUDA-only worker): off, and written to the config switched off.
 *  7. An alternative engine (`alternative_of`: image-vulkan for image) is on only where the main one cannot run.
 */

export interface GeneratorSuggestion {
  choice: 'install' | 'skip';
  /** One short phrase: why it is (not) suggested. */
  reason: string;
  /** Shown when the person ticks a model that is off by default for this machine. */
  warning: string | null;
  fit: FitResult;
}

const gb = (mb: number): string => `${Math.round(mb / 1024)} GB`;

export function suggestGenerators(catalog: Pick<Catalog, 'generators'>, machine: Pick<Machine, 'gpus' | 'ram_mb'> & { detected?: Machine['detected'] }, options: { llmOnGpu: boolean }): Record<string, GeneratorSuggestion> {
  const out: Record<string, GeneratorSuggestion> = {};
  for (const model of catalog.generators) {
    const fit = fitGenerator(model, machine);
    if (fit.fit === 'no-support') {
      out[model.id] = { choice: 'skip', reason: `no card here runs it: ${fit.reason}`, warning: `${model.title}: ${fit.reason}. It will be written to the config switched off; Settings → Hardware switches it on after a card change`, fit };
      continue;
    }
    if (fit.fit === 'no-gpu' || fit.fit === 'too-small' || fit.fit === 'low-ram') {
      out[model.id] = { choice: 'skip', reason: `does not fit: ${fit.reason}`, warning: `${model.title} ${fit.reason}; it will be written to the config disabled unless the hardware changes`, fit };
      continue;
    }
    if (model.gpus === 2) {
      // The default LLM keeps the first card it fits on (plan.ts); the pair has to come from the others.
      const others = options.llmOnGpu ? machine.gpus.slice(1) : machine.gpus;
      const able = others.filter((gpu) => gpu.vram_mb >= model.min_gpu_vram_mb).length;
      if (able < 2) {
        const solo = others.some((gpu) => gpu.vram_mb >= model.vram_mb);
        const why = `wants two GPUs with ${gb(model.min_gpu_vram_mb)} or more${options.llmOnGpu ? ' besides the LLM\'s' : ''} and about ${gb(model.host_ram_mb)} of RAM`;
        out[model.id] = {
          choice: 'skip',
          reason: `off by default: ${why}`,
          warning: solo ? `${model.title} ${why}; here it would run on one card, slower, and its first load takes a long time` : `${model.title} ${why}; this machine has no such pair or single large card, so it will be written to the config disabled`,
          fit,
        };
        continue;
      }
    }
    if (model.license.commercial_use === 'no') {
      out[model.id] = { choice: 'skip', reason: `off by default: ${model.license.name} (not for commercial use)`, warning: `${model.title}: ${model.license.note}`, fit };
      continue;
    }
    if (model.default_choice === 'skip') {
      out[model.id] = { choice: 'skip', reason: `off by default: ${model.license.commercial_use === 'yes' ? 'optional' : `${model.license.name} (conditions apply)`}`, warning: model.license.commercial_use === 'yes' ? null : `${model.title}: ${model.license.note}`, fit };
      continue;
    }
    out[model.id] = { choice: 'install', reason: fit.fit === 'fits' ? 'suggested: fits here' : `suggested: ${fit.reason}`, warning: null, fit };
  }
  // Another engine for the same job (image-vulkan for image): only where the main one cannot run, never both.
  for (const model of catalog.generators) {
    const main = model.alternative_of ? out[model.alternative_of] : undefined;
    const own = out[model.id]!;
    if (!main) continue;
    if (main.choice === 'install' || main.fit.fit === 'fits' || main.fit.fit === 'tight') {
      out[model.id] = { ...own, choice: 'skip', reason: `off: ${model.alternative_of} runs here (the faster PyTorch build)`, warning: `${model.title} and ${model.alternative_of} serve the same routes; only one of them is installed` };
    } else if (own.choice === 'install' || own.fit.fit === 'fits' || own.fit.fit === 'tight') {
      out[model.id] = { ...own, choice: 'install', reason: `suggested: ${model.alternative_of} cannot run here (${main.fit.reason})`, warning: null };
    }
  }
  // A model whose dependency is off is off too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const model of catalog.generators) {
      const own = out[model.id]!;
      if (own.choice !== 'install') continue;
      const missing = model.also_needs.filter((id) => out[id]?.choice !== 'install');
      if (missing.length > 0) {
        out[model.id] = { ...own, choice: 'skip', reason: `off by default: needs ${missing.join(', ')}, which is off here` };
        changed = true;
      }
    }
  }
  return out;
}

/** Ids of the models a selection needs that it does not hold (transitively), in catalogue order. */
export function missingDependencies(catalog: Pick<Catalog, 'generators'>, selected: string[]): string[] {
  const chosen = new Set(selected);
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of [...chosen]) {
      for (const needed of catalog.generators.find((model) => model.id === id)?.also_needs ?? []) {
        if (!chosen.has(needed)) {
          chosen.add(needed);
          changed = true;
        }
      }
    }
  }
  return catalog.generators.map((model) => model.id).filter((id) => chosen.has(id) && !selected.includes(id));
}

/** Models that need this one (so removing it breaks them). */
export function dependents(catalog: Pick<Catalog, 'generators'>, id: string): string[] {
  return catalog.generators.filter((model) => model.also_needs.includes(id)).map((model) => model.id);
}

/**
 * `moonpie-setup add-model <id>` for a generator: the answers of the existing install with this model (and what it
 * needs) added, or removed with `skip`. Pure. `notes` are shown to the person.
 */
export function addGeneratorToAnswers(answers: Answers, catalog: Pick<Catalog, 'generators'>, id: string, choice: 'install' | 'existing' | 'skip', options: { envPath?: string } = {}): { answers: Answers; notes: string[]; errors: string[] } {
  const next: Answers = { ...answers, generators: { ...answers.generators } };
  const notes: string[] = [];
  const errors: string[] = [];
  const isOn = (other: string): boolean => (next.generators[other]?.choice ?? 'skip') !== 'skip';
  const answerFor = (how: 'install' | 'existing', path?: string): GeneratorAnswer => ({ choice: how, env: how === 'install' ? 'build' : 'existing', optional_downloads: false, ...(path ? { env_path: path } : {}) });
  if (choice === 'skip') {
    const broken = dependents(catalog, id).filter(isOn);
    if (broken.length > 0) {
      errors.push(`${id} is needed by ${broken.join(', ')}; remove ${broken.length === 1 ? 'it' : 'them'} first (moonpie-setup add-model ${broken[0]} --choice skip)`);
      return { answers, notes, errors };
    }
    next.generators[id] = { ...(next.generators[id] ?? answerFor('install')), choice: 'skip' };
    notes.push(`${id} is removed from the config (its files are kept); the server stops offering it`);
    return { answers: next, notes, errors };
  }
  next.generators[id] = answerFor(choice, options.envPath);
  for (const needed of missingDependencies(catalog, Object.keys(next.generators).filter(isOn))) {
    next.generators[needed] = answerFor(choice);
    notes.push(`${needed} is added too: ${id} needs it`);
  }
  return { answers: next, notes, errors };
}

/** What to tell the person after `add-model` wrote the config. */
export function addModelNextSteps(answers: Answers, id: string): string {
  const restart = answers.service.mode === 'system' ? 'sudo systemctl restart moonpie-server' : answers.service.mode === 'user' ? 'systemctl --user restart moonpie-server' : 'apps/server/bin/moonpie-server start';
  return [
    `config.json now ${(answers.generators[id]?.choice ?? 'install') === 'skip' ? `leaves out ${id}` : `registers ${id}`}. A running server reloads config.json by itself within a second:`,
    `the model then shows in GET /v1/capabilities and agent sessions offer it. If the server was not running, or the`,
    `model does not show up (Settings → Models, or moonpie-setup doctor), restart it: ${restart}`,
  ].join('\n   ');
}
