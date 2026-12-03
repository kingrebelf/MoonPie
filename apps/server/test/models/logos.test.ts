import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ENGINE_MAKERS, GENERATOR_WORKER_MAKERS, anyKnownMaker, baseModelsOf, generatorMaker, generatorMakersOf, knownMakerLoose, makerOf } from '@moonpie/shared';
import { buildGguf, parseGgufHeader, summarizeGguf } from '../../src/models/gguf.js';
import { ApiError } from '../../src/http/errors.js';
import type { HubClient } from '../../src/models/hub.js';
import { HubLogos, sniffImage } from '../../src/models/logos.js';
import { familyOf } from '../../src/models/meta.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

describe('makerOf: the original maker, not the uploader', () => {
  const maker = (id: string, bases: string[] = []) => makerOf({ id, family: familyOf(id), baseModels: bases });

  it('looks through quantisers and fine-tuners to the family maker', () => {
    expect(maker('unsloth/Qwen3.8-27B-GGUF')).toBe('Qwen');
    expect(maker('ggml-org/gpt-oss-120b-GGUF')).toBe('openai');
    expect(maker('unsloth/gemma-4-12b-it-GGUF')).toBe('google');
    expect(maker('unsloth/Llama-3.2-3B-Instruct-GGUF')).toBe('meta-llama');
    expect(maker('unsloth/Phi-4-mini-instruct-GGUF')).toBe('microsoft');
    expect(maker('unsloth/GLM-4.7-Flash-GGUF')).toBe('zai-org');
    expect(maker('unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF')).toBe('mistralai');
    expect(maker('unsloth/MiniMax-H3-GGUF')).toBe('MiniMaxAI');
    expect(maker('ISTA-DASLab/DeepSeek-V4.1-Flash-GGUF')).toBe('deepseek-ai');
    expect(maker('huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF')).toBe('Qwen');
  });

  it('prefers a known maker among the base models, and the owner when it is a maker itself', () => {
    expect(maker('someone/Fancy-Merge-GGUF', ['google/gemma-4-12b-it'])).toBe('google');
    expect(maker('Qwen/Qwen3-8B-GGUF')).toBe('Qwen');
    expect(maker('qwen/qwen3-8b-gguf')).toBe('Qwen');
    expect(maker('NousResearch/Hermes-4-Llama-70B', ['meta-llama/Llama-3.1-70B'])).toBe('NousResearch');
  });

  it('falls back to an unknown base owner, then to nothing', () => {
    expect(maker('quanter/Cool-Model-GGUF', ['cool-lab/Cool-Model'])).toBe('cool-lab');
    expect(maker('quanter/Cool-Model-GGUF', ['quanter/Cool-Model'])).toBeNull();
    expect(maker('audio-cpp/audio.cpp-gguf')).toBeNull();
  });

  it('reads base models from the card and the base_model tags', () => {
    expect(baseModelsOf(['Qwen/Qwen3-8B', 'bad value'], ['gguf', 'base_model:quantized:Qwen/Qwen3-8B', 'base_model:finetune:google/gemma-3'])).toEqual(['Qwen/Qwen3-8B', 'google/gemma-3']);
    expect(baseModelsOf('meta-llama/Llama-3.1-8B')).toEqual(['meta-llama/Llama-3.1-8B']);
    expect(baseModelsOf(undefined, [])).toEqual([]);
  });
});

describe('local GGUFs: the maker from the file', () => {
  it('reads general.organization, general.basename and the base models on huggingface.co', () => {
    const summary = summarizeGguf(parseGgufHeader(buildGguf({
      'general.architecture': 'llama', 'general.organization': 'Meta Llama', 'general.basename': 'Llama-3.2', 'general.base_model.count': { type: 'u32', value: 2 },
      'general.base_model.0.repo_url': 'https://huggingface.co/meta-llama/Llama-3.2-3B', 'general.base_model.1.repo_url': 'https://example.com/elsewhere/x',
    })));
    expect(summary).toMatchObject({ organization: 'Meta Llama', basename: 'Llama-3.2', base_models: ['meta-llama/Llama-3.2-3B'] });
    expect(summarizeGguf(parseGgufHeader(buildGguf({ 'general.architecture': 'llama' })))).toMatchObject({ organization: null, basename: null, base_models: [] });
  });

  it('knows makers by the spelling converters and model cards use, but not uploaders', () => {
    expect(knownMakerLoose('Meta Llama')).toBe('meta-llama');
    expect(knownMakerLoose('Deepseek Ai')).toBe('deepseek-ai');
    expect(knownMakerLoose('Zai Org')).toBe('zai-org');
    expect(knownMakerLoose('Zhipu AI')).toBe('zai-org');
    expect(knownMakerLoose('Mistral AI')).toBe('mistralai');
    expect(knownMakerLoose('Minimaxai')).toBe('MiniMaxAI');
    expect(knownMakerLoose('Qwen')).toBe('Qwen');
    expect(knownMakerLoose('Unsloth')).toBeNull();
    expect(knownMakerLoose(null)).toBeNull();
  });
});

describe('generator models: the maker from the worker manifest', () => {
  const workers = join(dirname(fileURLToPath(import.meta.url)), '../../../../workers');
  const manifests = readdirSync(workers, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'dev' && d.name !== 'common')
    .flatMap((d) => readdirSync(join(workers, d.name)).filter((f) => /^manifest(\.[\w-]+)?\.json$/.test(f)).map((f) => join(workers, d.name, f)))
    .map((file) => JSON.parse(readFileSync(file, 'utf8')) as { id: string; kind: string; model_id?: string; downloads?: unknown[] })
    .filter((m) => m.kind !== 'decisions');

  it('agrees with the hand-checked table for every worker in the repository', () => {
    expect(manifests.length).toBeGreaterThan(10);
    for (const manifest of manifests) {
      expect(manifest.id in GENERATOR_WORKER_MAKERS, `${manifest.id} is missing from GENERATOR_WORKER_MAKERS`).toBe(true);
      expect(generatorMakersOf(manifest)[0] ?? null, manifest.id).toBe(GENERATOR_WORKER_MAKERS[manifest.id]);
    }
  });

  it('names every maker of a worker with several models, re-uploads mapped to the original maker', () => {
    const of = (id: string) => generatorMakersOf(manifests.find((m) => m.id === id)!);
    expect(of('voice')).toEqual(['hexgrad', 'ResembleAI', 'Systran']);
    expect(of('avatar')).toEqual(['TMElyralab', 'KlingTeam']);
    expect(of('video')).toEqual(['Wan-AI']);
    expect(of('music-levo')).toEqual(['tencent']);
    expect(of('music-voice')).toEqual(['Plachta']);
    expect(of('train')).toEqual(['unsloth']);
    expect(of('3d-post')).toEqual([]);
    expect(generatorMakersOf({ id: 'someone-elses', model_id: 'lab/Model + lightx2v/LoRA' })).toEqual(['lab']);
  });

  it('knows the studio engines, and the logo route serves known makers only', () => {
    expect(generatorMaker('trellis2')).toBe('microsoft');
    expect(generatorMaker('chatterbox_mtl')).toBe('ResembleAI');
    expect(generatorMaker('sound-sa3')).toBe('stabilityai');
    expect(generatorMaker('3d-post')).toBeNull();
    // The legacy pool's model names, still in some configurations.
    expect(generatorMaker('flux2-klein-4b')).toBe('black-forest-labs');
    expect(generatorMaker('stable-audio-3')).toBe('stabilityai');
    expect(generatorMakersOf({ id: 'wan22-vace-fun' })).toEqual(['Wan-AI']);
    expect(generatorMaker('nope')).toBeNull();
    for (const maker of Object.values(ENGINE_MAKERS)) expect(anyKnownMaker(maker)).toBe(maker);
    expect(anyKnownMaker('black-forest-labs')).toBe('black-forest-labs');
    expect(anyKnownMaker('QWEN')).toBe('Qwen');
    expect(anyKnownMaker('random-person')).toBeNull();
  });
});

describe('sniffImage', () => {
  it('knows PNG, JPEG, WebP and GIF by their bytes and nothing else', () => {
    expect(sniffImage(PNG)).toBe('png');
    expect(sniffImage(JPG)).toBe('jpg');
    expect(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))).toBe('webp');
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('gif');
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImage(Buffer.from('<html>'))).toBeNull();
  });
});

describe('HubLogos: the disk cache', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-logos-'));
    dirs.push(dir);
    let now = 1_000_000_000_000;
    const calls = { url: 0, image: 0 };
    const fake = {
      offline: false,
      image: PNG as Buffer,
      urls: { Qwen: 'https://cdn-avatars.huggingface.co/qwen.png' } as Record<string, string | null>,
    };
    const hub = {
      avatarUrl: async (name: string) => {
        calls.url += 1;
        if (fake.offline) throw new ApiError(502, 'upstream_error', 'Hugging Face could not be reached');
        return fake.urls[name] ?? null;
      },
      logoImage: async (_url: string, max: number) => {
        calls.image += 1;
        return { status: 200, type: 'image/png', body: fake.image.subarray(0, max), truncated: fake.image.length > max };
      },
    } as unknown as HubClient;
    const logos = new HubLogos(dir, hub, () => 7, null, { now: () => now });
    return { dir, logos, calls, fake, tick: (ms: number) => { now += ms; } };
  };

  it('fetches once, then serves from disk until the TTL; after it, a stale logo is served while the hub is down', async () => {
    const { dir, logos, calls, fake, tick } = setup();
    const first = await logos.get('Qwen');
    expect(first).toMatchObject({ type: 'image/png', stale: false });
    expect(existsSync(join(dir, 'qwen.png'))).toBe(true);
    await logos.get('qwen');
    expect(calls.url).toBe(1);

    tick(8 * 86_400_000);
    fake.offline = true;
    const stale = await logos.get('Qwen');
    expect(stale).toMatchObject({ stale: true });
    expect(Buffer.compare(stale!.data, PNG)).toBe(0);
    // A failure is not retried on every view.
    await logos.get('Qwen');
    expect(calls.url).toBe(2);

    fake.offline = false;
    tick(11 * 60_000);
    expect(await logos.get('Qwen')).toMatchObject({ stale: false });
    expect(calls.url).toBe(3);
  });

  it('remembers a name without a logo for a day; offline without a cached logo it answers null', async () => {
    const { logos, calls, fake, tick } = setup();
    expect(await logos.get('nobody')).toBeNull();
    expect(await logos.get('nobody')).toBeNull();
    expect(calls.url).toBe(1);
    tick(25 * 3600_000);
    fake.offline = true;
    await expect(logos.get('nobody')).rejects.toThrow(/could not be reached/);
  });

  it('refuses SVG and pictures over the size cap, and keeps the cache under its cap', async () => {
    const { dir, logos, fake } = setup();
    fake.image = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(await logos.get('Qwen')).toBeNull();
    expect(readdirSync(dir).some((f) => f.endsWith('.svg') || f.endsWith('.png'))).toBe(false);

    const big = setup();
    big.fake.image = Buffer.concat([PNG, Buffer.alloc(600 * 1024)]);
    await expect(big.logos.get('Qwen')).rejects.toThrow(/larger than/);

    for (const [i, name] of ['a', 'b', 'c'].entries()) {
      writeFileSync(join(dir, `${name}.png`), Buffer.alloc(1000));
      writeFileSync(join(dir, `${name}.json`), '{}');
      utimesSync(join(dir, `${name}.png`), 1000 + i, 1000 + i);
    }
    logos.prune(2500);
    expect(existsSync(join(dir, 'a.png'))).toBe(false);
    expect(existsSync(join(dir, 'a.json'))).toBe(false);
    expect(existsSync(join(dir, 'c.png'))).toBe(true);
  });

  it('refuses names that are not hub names', async () => {
    const { logos } = setup();
    await expect(logos.get('../etc')).rejects.toThrow(/not a Hugging Face/);
    await expect(logos.get('a/b')).rejects.toThrow(/not a Hugging Face/);
  });
});

describe('familyOfName (chat model picker and the library)', () => {
  it('finds the family from an id or label, and the maker whose logo the picker shows', async () => {
    const { familyOfName, FAMILY_MAKERS } = await import('@moonpie/shared');
    expect(familyOfName('qwen3.8-27b', 'Qwen3.8 27B (Standard)')).toBe('qwen');
    expect(familyOfName('gemma-4-e4b-uncensored')).toBe('gemma');
    expect(familyOfName('deepseek-v4.1-flash')).toBe('deepseek');
    expect(familyOfName('inkling-2-mini', 'Inkling 2 Mini')).toBe('other');
    expect(familyOfName(undefined, null)).toBe('other');
    expect(FAMILY_MAKERS[familyOfName('qwen3.8-27b')]).toBe('Qwen');
  });
});
