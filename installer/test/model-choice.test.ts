import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { AnswersSchema, layoutOf, loadAnswers, type Answers } from '../src/answers.js';
import { applyInstall } from '../src/apply.js';
import { resolveInstall } from '../src/config.js';
import { syntheticMachine } from '../src/hardware.js';
import { addGeneratorToAnswers, missingDependencies, suggestGenerators } from '../src/models.js';
import { plainUi } from '../src/ui.js';
import { catalog, GB, MACHINES, repo, tempDir } from './helpers.js';

const EXAMPLE = join(repo, 'installer', 'examples', 'answers.no-video-avatar.json');
const serverDist = join(repo, 'apps', 'server', 'dist');
const on = (suggestions: ReturnType<typeof suggestGenerators>): string[] => Object.entries(suggestions).filter(([, value]) => value.choice === 'install').map(([id]) => id).sort();

describe('model choice: suggestions by hardware', () => {
  it('every generator kind is in the catalogue, with download size, VRAM, RAM and a licence', () => {
    expect(catalog.generators.map((model) => model.id).sort()).toEqual(['3d', 'avatar', 'cutout', 'image', 'image-vulkan', 'sound', 'sound-sa3', 'video', 'voice', 'voice-cosyvoice', 'voice-indextts']);
    for (const model of catalog.generators) {
      expect(model.vram_mb, model.id).toBeGreaterThan(0);
      expect(model.host_ram_mb, model.id).toBeGreaterThan(0);
      expect(model.license.name, model.id).not.toBe('');
      expect(model.download_bytes, model.id).toBeGreaterThan(0);
    }
    const three = catalog.generators.find((model) => model.id === '3d')!;
    expect(three.also_needs).toEqual(['cutout']);
    expect(three.includes.map((extra) => extra.id)).toEqual(['3d-post']);
    // 3d-post's 8 GB of host RAM counts towards the 3D choice.
    expect(three.host_ram_mb).toBe(30000 + 8000);
    expect(catalog.generators.find((model) => model.id === 'avatar')!.also_needs).toEqual(['voice']);
    expect(catalog.generators.find((model) => model.id === 'avatar')!.license.commercial_use).toBe('no');
    expect(catalog.generators.find((model) => model.id === 'sound-sa3')!.license.commercial_use).toBe('restricted');
  });

  it('no GPU: nothing; 1 x 8 GB: background removal and the small stable-diffusion.cpp image model', () => {
    expect(on(suggestGenerators(catalog, MACHINES.none, { llmOnGpu: false }))).toEqual([]);
    expect(on(suggestGenerators(catalog, MACHINES.one8, { llmOnGpu: true }))).toEqual(['cutout', 'image-vulkan']);
  });

  it('1 x 24 GB, 64 GB RAM: image, cutout, 3D, sound, voice; video stays off (one card) but is offered with a warning', () => {
    const suggestions = suggestGenerators(catalog, MACHINES.one24, { llmOnGpu: true });
    expect(on(suggestions)).toEqual(['3d', 'cutout', 'image', 'sound', 'voice']);
    expect(suggestions.video!.reason).toMatch(/two GPUs/);
    expect(suggestions.video!.warning).toBeTruthy();
    expect(suggestions.avatar!.reason).toMatch(/not for commercial use/);
    expect(suggestions['sound-sa3']!.reason).toMatch(/Stability AI Community License/);
  });

  it('video: on only with two 24 GB cards besides the LLM and enough RAM for its 62 GB pin', () => {
    expect(suggestGenerators(catalog, MACHINES.two24, { llmOnGpu: true }).video!.choice).toBe('skip');
    expect(suggestGenerators(catalog, MACHINES.two24, { llmOnGpu: false }).video!.choice).toBe('install');
    expect(suggestGenerators(catalog, MACHINES.four32, { llmOnGpu: true }).video!.choice).toBe('install');
    const lowRam = suggestGenerators(catalog, syntheticMachine([32 * GB, 32 * GB, 32 * GB, 32 * GB], 64 * GB), { llmOnGpu: true });
    expect(lowRam.video!.choice).toBe('skip');
    expect(lowRam.video!.reason).toMatch(/RAM/);
    expect(on(lowRam)).toEqual(['3d', 'cutout', 'image', 'sound', 'voice']);
  });

  it('3D needs about 42 GB of RAM (TRELLIS.2 + 3d-post); a 32 GB machine does not get it by default', () => {
    expect(suggestGenerators(catalog, syntheticMachine([24 * GB], 32 * GB), { llmOnGpu: true })['3d']!.choice).toBe('skip');
  });

  it('a model whose dependency is off is off too, and a selection is completed with what it needs', () => {
    const noVoice = { generators: catalog.generators.map((model) => (model.id === 'voice' ? { ...model, min_gpu_vram_mb: 999_999 } : model.id === 'avatar' ? { ...model, default_choice: 'install' as const, license: { ...model.license, commercial_use: 'yes' as const } } : model)) };
    const suggestions = suggestGenerators(noVoice, MACHINES.four32, { llmOnGpu: true });
    expect(suggestions.voice!.choice).toBe('skip');
    expect(suggestions.avatar!.choice).toBe('skip');
    expect(suggestions.avatar!.reason).toMatch(/needs voice/);
    expect(missingDependencies(catalog, ['3d', 'avatar'])).toEqual(['cutout', 'voice']);
    expect(missingDependencies(catalog, ['image'])).toEqual([]);
  });
});

describe('model choice: the generated config registers only installed generators', () => {
  const resolveExample = (home: string): { answers: Answers; resolved: ReturnType<typeof resolveInstall> } => {
    const answers = loadAnswers(EXAMPLE);
    answers.home = home;
    answers.repo = repo;
    return { answers, resolved: resolveInstall(answers, catalog, MACHINES.four32, layoutOf(answers, repo)) };
  };

  it(`${'examples/answers.no-video-avatar.json'}: no video, no avatar; the others (and 3d-post) are registered`, async () => {
    const home = tempDir('novideo');
    const { answers, resolved } = resolveExample(home);
    expect(resolved.errors).toEqual([]);
    expect(resolved.selected.generators.sort()).toEqual(['3d', 'cutout', 'image', 'sound', 'sound-sa3', 'voice']);
    const models = (resolved.config.pool as unknown as { models: Record<string, { enabled: boolean }> }).models;
    expect(Object.keys(models).sort()).toEqual(['3d', '3d-post', 'cutout', 'image', 'sound', 'sound-post', 'sound-sa3', 'voice']);
    for (const model of Object.values(models)) expect(model.enabled).toBe(true);
    expect(models.video).toBeUndefined();
    expect(models.avatar).toBeUndefined();
    expect(resolved.downloads.some((item) => item.model === 'video' || item.model === 'avatar')).toBe(false);
    expect(resolved.downloads.some((item) => item.model === 'image')).toBe(true);
    expect(answers.first_key.scopes).toEqual(expect.arrayContaining(['images', '3d', 'sound', 'voice', 'video', 'avatar']));

    // The non-interactive install, as a dry run: it plans every step, downloads nothing and writes nothing.
    const lines: string[] = [];
    const result = await applyInstall(answers, layoutOf(answers, repo), resolved, plainUi({ assumeYes: true, write: (line) => lines.push(line) }), { dryRun: true });
    expect(result.ok, result.problems.join('; ')).toBe(true);
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    const text = lines.join('\n');
    expect(text).toMatch(/would write .*config\.json/);
    expect(text).toMatch(/would download .*FLUX\.2-klein-4B/);
    expect(text).not.toMatch(/wan|Wan2\.2|MuseTalk|LivePortrait/i);
  });

  it.runIf(existsSync(join(serverDist, 'pool', 'registry.js')))('the server\'s own registry holds exactly those generators', async () => {
    const { resolved } = resolveExample(tempDir('registry'));
    const { buildRegistry } = (await import(pathToFileURL(join(serverDist, 'pool', 'registry.js')).href)) as { buildRegistry(config: unknown, pool: unknown, options: unknown): { models: Record<string, { external: boolean }>; llm: Set<string>; problems: { model: string; reason: string }[] } };
    const { PoolConfigSchema } = (await import(pathToFileURL(join(serverDist, 'pool', 'config.js')).href)) as { PoolConfigSchema: { parse(value: unknown): { gpus: { index: number }[] } } };
    const config = ConfigSchema.parse(JSON.parse(JSON.stringify(resolved.configInput)));
    const pool = PoolConfigSchema.parse(config.pool);
    const registry = buildRegistry(config, pool, { gpus: pool.gpus.map((gpu) => gpu.index), activated: new Set(), home: tempDir('registry-home') });
    const generators = Object.keys(registry.models).filter((id) => !registry.llm.has(id) && !registry.models[id]!.external).sort();
    expect(generators).toEqual(['3d', '3d-post', 'cutout', 'image', 'sound', 'sound-post', 'sound-sa3', 'voice']);
    expect(registry.problems).toEqual([]);
  });

  it('a dependency left out comes along; one skipped on purpose is a problem', () => {
    const base = { home: tempDir('deps'), repo };
    const along = resolveInstall(AnswersSchema.parse({ ...base, generators: { '3d': { choice: 'install' } } }), catalog, MACHINES.four32, layoutOf(AnswersSchema.parse(base), repo));
    expect(along.selected.generators.sort()).toEqual(['3d', 'cutout']);
    expect(along.warnings).toContain('cutout is added: 3d needs it');
    const refused = resolveInstall(AnswersSchema.parse({ ...base, generators: { avatar: { choice: 'install' }, voice: { choice: 'skip' } } }), catalog, MACHINES.four32, layoutOf(AnswersSchema.parse(base), repo));
    expect(refused.errors.join(' ')).toMatch(/avatar needs voice, which the answers skip/);
  });
});

describe('moonpie-setup add-model', () => {
  it('adds video to an install that skipped it: config.json registers it afterwards, nothing else changes', async () => {
    const home = tempDir('addmodel');
    // An earlier install of the example, with weights already in place (so this test downloads nothing).
    const first = loadAnswers(EXAMPLE);
    first.home = home;
    first.repo = repo;
    first.service.mode = 'none';
    first.llm.models = [];
    for (const answer of Object.values(first.generators)) if (answer.choice === 'install') Object.assign(answer, { choice: 'existing', env: 'existing' });
    const ui = plainUi({ assumeYes: true, write: () => undefined });
    const layout = layoutOf(first, repo);
    const before = resolveInstall(first, catalog, MACHINES.four32, layout);
    expect((await applyInstall(first, layout, before, ui, { dryRun: false, noServer: true, modelsOnly: true })).ok).toBe(true);
    const written = (): Record<string, unknown> => (JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { pool: { models: Record<string, unknown> } }).pool.models;
    expect(written().video).toBeUndefined();

    const added = addGeneratorToAnswers(first, catalog, 'video', 'existing');
    expect(added.errors).toEqual([]);
    expect(added.answers.generators.video).toMatchObject({ choice: 'existing', env: 'existing' });
    const after = resolveInstall(added.answers, catalog, MACHINES.four32, layout);
    expect(after.errors).toEqual([]);
    expect((await applyInstall(added.answers, layout, after, ui, { dryRun: false, noServer: true, modelsOnly: true })).ok).toBe(true);
    expect(written().video).toMatchObject({ enabled: true, pairs: [[1, 0]] });
    expect(Object.keys(written()).sort()).toEqual(['3d', '3d-post', 'cutout', 'image', 'sound', 'sound-post', 'sound-sa3', 'video', 'voice']);
    // modelsOnly: no owner, key, units or smoke test.
    expect(existsSync(join(home, 'install', 'last-run.json'))).toBe(false);
  });

  it('adding a model brings what it needs; removing one that another needs is refused', () => {
    const answers = AnswersSchema.parse({ home: tempDir('addmodel2'), repo, generators: { image: { choice: 'install' } } });
    const avatar = addGeneratorToAnswers(answers, catalog, 'avatar', 'install');
    expect(Object.keys(avatar.answers.generators).sort()).toEqual(['avatar', 'image', 'voice']);
    expect(avatar.notes).toContain('voice is added too: avatar needs it');
    expect(addGeneratorToAnswers(avatar.answers, catalog, 'voice', 'skip').errors.join(' ')).toMatch(/needed by avatar/);
    const removed = addGeneratorToAnswers(avatar.answers, catalog, 'avatar', 'skip');
    expect(removed.errors).toEqual([]);
    expect(removed.answers.generators.avatar!.choice).toBe('skip');
    expect(resolveInstall(removed.answers, catalog, MACHINES.four32, layoutOf(removed.answers, repo)).selected.generators.sort()).toEqual(['image', 'voice']);
  });
});
