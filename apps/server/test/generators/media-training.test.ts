import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { autoImageLoraSteps, estimateImageLora, readingSeconds, triggerFromName } from '@moonpie/shared';
import { Generators } from '../../src/generators/kinds.js';
import { captionMessages, cleanCaption, fallbackPrompts, parsePrompts, promptMessages, withTrigger, type ImageLoras } from '../../src/generators/training/image-loras.js';
import { parseScript, scriptMessages, writeVoiceScript } from '../../src/generators/training/voice-scripts.js';
import type { TeacherCall } from '../../src/generators/training/synth.js';
import { StubDatasetTools, multipart } from './dataset-tools-stub.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Voices and images in the Training studio (docs/TRAINING.md "Image LoRAs", docs/VOICE-PROFILES.md "Speech voice
 * models"): the teacher's prompts and parsers, the estimates, an image LoRA run from an image dataset on the fake
 * image worker (teacher stubbed) and its use in image generation, and a speech model trained on a voice profile and
 * used when that voice speaks with Chatterbox.
 */

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('teacher prompts and estimates', () => {
  it('asks for captions that leave the subject to the trigger, and cleans the answer', () => {
    const character = captionMessages('character', 'ohwx', 'a woman with red hair on a beach', ['beach']);
    expect(character[1]!.content).toMatch(/Do NOT describe the subject's fixed features/);
    expect(character[1]!.content).toContain('Caption: a woman with red hair on a beach');
    expect(captionMessages('style', 'zzstyle', 'a cat', [])[1]!.content).toMatch(/Never name or describe the style/);
    expect(cleanCaption('Caption: "ohwx standing on a beach at sunset"', 'ohwx', 'character')).toBe('ohwx standing on a beach at sunset');
    expect(cleanCaption('<think>hmm</think>\nstanding on a beach', 'ohwx', 'character')).toBe('ohwx, standing on a beach');
    expect(cleanCaption('a cat on a roof', 'zz', 'style')).toBe('zz style, a cat on a roof');
    expect(cleanCaption('', 'ohwx', 'character')).toBeNull();
    expect(withTrigger('', 'ohwx', 'character')).toBe('ohwx');
    expect(withTrigger('ohwx at home', 'ohwx', 'product')).toBe('ohwx at home');
    expect(withTrigger('a dog', 'zz', 'style')).toBe('zz style, a dog');
  });

  it('asks for preview prompts with the trigger and parses them', () => {
    expect(promptMessages('product', 'mug1', ['mug1 on a desk'], 3)[1]!.content).toContain('Write 3 short');
    expect(parsePrompts('{"prompts": ["mug1 on a boat", "a kitchen with the mug", "x"]}', 'mug1', 3)).toEqual(['mug1 on a boat', 'mug1, a kitchen with the mug']);
    expect(parsePrompts('no json', 'mug1', 3)).toEqual([]);
    expect(fallbackPrompts('style', 'zz').every((p) => p.startsWith('zz style'))).toBe(true);
  });

  it('estimates steps and time', () => {
    expect(autoImageLoraSteps(4)).toBe(500);
    expect(autoImageLoraSteps(25)).toBe(1250);
    expect(autoImageLoraSteps(400)).toBe(2000);
    const e = estimateImageLora({ pictures: 25, resolution: 768 });
    expect(e.steps).toBe(1250);
    expect(e.minutes).toBeGreaterThan(30);
    expect(e.minutes).toBeLessThan(60);
    expect(estimateImageLora({ pictures: 5 }).advice.join(' ')).toMatch(/Fewer than 10/);
    expect(triggerFromName('Grandma Rose')).toBe('grndmrs_lora');
    expect(readingSeconds('one two three four five')).toBe(2);
  });

  it('writes a reading script in batches, without repeats', async () => {
    expect(scriptMessages({ lines: 10, style: 'narration', topic: 'bedtime stories', language: 'English' })[1]!.content).toMatch(/bedtime stories/);
    expect(parseScript('{"lines": [{"text": "The quick brown fox jumps over the dog.", "note": "calm"}, {"text": "Hi"}, "Where did you put the blue umbrella yesterday?"]}')).toEqual([
      { text: 'The quick brown fox jumps over the dog.', note: 'calm' },
      { text: 'Where did you put the blue umbrella yesterday?', note: null },
    ]);
    let n = 0;
    const teacher: TeacherCall = async () => JSON.stringify({ lines: Array.from({ length: 30 }, () => ({ text: `This is line number ${n++} of the long reading script.` })) });
    const script = await writeVoiceScript(teacher, { minutes: 3 }, 'm', new AbortController().signal);
    expect(script.lines).toHaveLength(36);
    expect(new Set(script.lines.map((l) => l.text)).size).toBe(36);
    expect(script.seconds).toBeGreaterThan(100);
    await expect(writeVoiceScript(async () => 'nothing', {}, 'm', new AbortController().signal)).rejects.toThrow(/no usable lines/);
  });
});

describe('image LoRAs and speech models on a server', () => {
  let server: GenServer;
  let ann: string;
  let bob: string;
  const tools = new StubDatasetTools();

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
      }),
      llm: { llm: [{ id: 'teacher', type: 'external', url: 'http://127.0.0.1:9', slots: 2, upstream_model: 'fake' }] },
      generators: { voices: { max_per_owner: 6, creates_per_hour: 20 } },
    });
    server.generators.training!.library.tools = tools;
    ann = server.createKey({ name: 'ann', scopes: ['training', 'llm', 'images', 'voice'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['training', 'images', 'voice'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const ok = async (path: string, options: Parameters<GenServer['call']>[1] = {}, status = 200): Promise<Any> => {
    const response = await server.call(path, { key: ann, ...options });
    expect(response.status, `${path}: ${response.text}`).toBe(status);
    return response.json as Any;
  };

  it('trains an image LoRA from an image dataset with the teacher, and uses it in image generation', async () => {
    const pics = await ok('/v1/training/datasets/new', { body: { name: 'Mugs', template: 'image-lora' } }, 201);
    const names = ['a', 'b', 'c', 'd', 'e'];
    names.forEach((name, i) => tools.measure.set(`${name}.png`, { phash: `${i}0f0f0f0f0f0f0f`.slice(0, 16), sharpness: 150 }));
    const form = multipart([
      ...names.map((name, i) => ({ name: `${name}.png`, bytes: png(64 + i * 8, 64, 'opaque'), type: 'image/png' })),
      ...names.slice(0, 4).map((name) => ({ name: `${name}.txt`, bytes: Buffer.from(`a blue mug ${name} on a table\n`), type: 'text/plain' })),
    ]);
    await ok(`/v1/training/datasets/${pics.id}/images`, { body: form.body, headers: { 'content-type': form.type } }, 201);

    // Refusals: not an image set, too few fields, another person's dataset.
    const text = await ok('/v1/training/datasets/new', { body: { name: 'Text', template: 'chat-assistant' } }, 201);
    expect((await server.call('/v1/training/image-loras', { key: ann, body: { name: 'x', kind: 'product', dataset: text.id } })).json.error.param).toBe('dataset');
    expect((await server.call('/v1/training/image-loras', { key: ann, body: { name: 'x', kind: 'robot', dataset: pics.id } })).status).toBe(400);
    expect((await server.call('/v1/training/image-loras', { key: bob, body: { name: 'x', kind: 'product', dataset: pics.id, teacher: null } })).status).toBe(404);

    // The teacher (stubbed): rewrites captions, writes prompts.
    const asked: string[] = [];
    const service = server.generators.training!.imageLoras as unknown as { deps: { teacherFor: (p: unknown, m: string) => TeacherCall } };
    service.deps.teacherFor = (_p, model) => async (messages) => {
      asked.push(model);
      const last = String(messages.at(-1)!.content);
      if (last.startsWith('Write 3')) return JSON.stringify({ prompts: ['mug9 in the snow', 'mug9 on a boat'] });
      const caption = /Caption: (.*)/.exec(last)![1]!;
      return `mug9 ${caption.replace(/a blue mug \w/, '').trim()}`;
    };
    const estimate = await ok('/v1/training/image-loras/estimate', { body: { pictures: 5, resolution: 512 } });
    expect(estimate.steps).toBe(500);
    const made = await ok('/v1/training/image-loras', { body: { name: 'Blue mug', kind: 'product', dataset: pics.id, trigger: 'mug9', resolution: 512, steps: 200, checkpoints: 1, teacher: { model: 'teacher' } } }, 202);
    expect(made).toMatchObject({ name: 'Blue mug', kind: 'product', trigger: 'mug9', pictures: 5, steps: 200 });
    expect(made.notes.join(' ')).toMatch(/1 of 5 pictures have no caption/);
    let lora: Any = made;
    for (let i = 0; i < 200 && !['succeeded', 'failed', 'cancelled'].includes(lora.state); i += 1) {
      await new Promise((ok) => setTimeout(ok, 50));
      lora = await ok(`/v1/training/image-loras/${made.id}`);
    }
    expect(lora.state, JSON.stringify(lora)).toBe('succeeded');
    expect(asked.length).toBe(5); // four captions and the prompts; the uncaptioned picture is not sent
    expect(asked.every((model) => model === 'teacher')).toBe(true);
    expect(lora.sample_prompts).toEqual(['mug9 in the snow', 'mug9 on a boat']);
    expect(lora.samples).toHaveLength(2);
    expect(lora.checkpoints).toEqual([100, 200]);
    expect(lora.notes.join(' ')).toMatch(/The teacher rewrote 4 captions/);
    expect(lora.file_url).toBe(`/v1/training/image-loras/${made.id}/files/lora.safetensors`);
    expect(lora.trained_on).toBe('base');
    // What the worker was given: every picture, rewritten captions with the trigger, crops, the checkpoint interval.
    const dir = (server.generators.jobs as unknown as { dirOf(r: unknown): string }).dirOf(server.generators.jobs!.get(made.id));
    const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8')) as Any;
    expect(spec.images).toHaveLength(5);
    expect(spec.images.map((i: Any) => i.caption).sort()).toEqual(['mug9', 'mug9 on a table', 'mug9 on a table', 'mug9 on a table', 'mug9 on a table']);
    expect(spec.images.every((i: Any) => Array.isArray(i.crop) && i.crop.length === 4 && existsSync(i.path))).toBe(true);
    expect(spec).toMatchObject({ steps: 200, rank: 16, resolution: 512, sample_every: 100, flip: false, trigger: 'mug9' });
    // Files are served; not to Bob.
    const file = await server.call(lora.file_url, { key: ann });
    expect([file.status, file.headers['content-type']]).toEqual([200, 'application/octet-stream']);
    expect((await server.call(lora.samples[0].url, { key: ann })).status).toBe(200);
    expect((await server.call(lora.file_url, { key: bob })).status).toBe(404);
    expect((await server.call(`/v1/training/image-loras/${made.id}/files/../../secret`, { key: ann })).status).toBe(404);
    // Listed for image generation (scope images); not under the LLM runs.
    expect((await ok('/v1/images/loras')).data).toEqual([expect.objectContaining({ id: made.id, trigger: 'mug9', checkpoints: [100, 200] })]);
    expect((await ok('/v1/images/loras', { key: bob })).data).toEqual([]);
    expect((await ok('/v1/training/runs')).runs ?? []).toEqual([]);

    const specOf = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const r = await server.call('/v1/images/generations', { key: ann, body: { prompt: 'mug9 on the moon', loras: [{ id: made.id, scale: 0.8 }, { id: made.id, step: 100 }] } });
      expect(r.status, r.text).toBe(202);
      const built = specOf.mock.calls.find((c) => c[0] === 'image')![2] as Any;
      expect(built.loras).toEqual([{ path: expect.stringMatching(/lora\.safetensors$/), scale: 0.8 }, { path: expect.stringMatching(/checkpoints\/step-00100\.safetensors$/), scale: 1 }]);
    } finally {
      specOf.mockRestore();
    }
    expect((await server.call('/v1/images/generations', { key: bob, body: { prompt: 'x', loras: [{ id: made.id }] } })).status).toBe(404);
    expect((await server.call('/v1/images/generations', { key: ann, body: { prompt: 'x', loras: [{ id: made.id, step: 7 }] } })).status).toBe(404);
    expect((await server.call('/v1/images/generations', { key: ann, body: { prompt: 'x', loras: [made.id, made.id, made.id, made.id] } })).status).toBe(400);
    // Deleting removes it.
    expect((await ok(`/v1/training/image-loras/${made.id}`, { method: 'DELETE' })).deleted).toBe(true);
    expect((await ok('/v1/images/loras')).data).toEqual([]);
  }, 60_000);

  it('trains without a teacher when the chat model fails', async () => {
    const pics = (await ok('/v1/training/datasets?limit=50')).datasets.find((d: Any) => d.name === 'Mugs');
    const service = server.generators.training!.imageLoras as unknown as { deps: { teacherFor: (p: unknown, m: string) => TeacherCall } };
    service.deps.teacherFor = () => async () => {
      throw new Error('upstream down');
    };
    const made = await ok('/v1/training/image-loras', { body: { name: 'Style', kind: 'style', dataset: pics.id, steps: 100, checkpoints: 0, teacher: { model: 'teacher' } } }, 202);
    let lora: Any = made;
    for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(lora.state); i += 1) {
      await new Promise((ok) => setTimeout(ok, 50));
      lora = await ok(`/v1/training/image-loras/${made.id}`);
    }
    expect(lora.state).toBe('succeeded');
    expect(lora.notes.join(' ')).toMatch(/teacher model failed \(upstream down\)/);
    expect(lora.trigger).toBe('styl_lora');
    expect(lora.sample_prompts[0]).toMatch(/^styl_lora style, /);
    expect(lora.request.flip ?? true).toBe(true);
  }, 30_000);

  it('trains a speech model for a voice profile and speaks with it on Chatterbox', async () => {
    const tone = (seconds: number, rate = 24000): Buffer => {
      const n = Math.round(seconds * rate);
      const data = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i += 1) data.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
      const head = Buffer.alloc(44);
      head.write('RIFF', 0);
      head.writeUInt32LE(36 + data.length, 4);
      head.write('WAVEfmt ', 8);
      head.writeUInt32LE(16, 16);
      head.writeUInt16LE(1, 20);
      head.writeUInt16LE(1, 22);
      head.writeUInt32LE(rate, 24);
      head.writeUInt32LE(rate * 2, 28);
      head.writeUInt16LE(2, 32);
      head.writeUInt16LE(16, 34);
      head.write('data', 36);
      head.writeUInt32LE(data.length, 40);
      return Buffer.concat([head, data]);
    };
    const made = await ok('/v1/audio/voices/profiles', { body: { name: 'Ann', consent: true } }, 201);
    const id = made.id as string;
    expect(made.speech_model).toMatchObject({ state: 'none' });
    const audio = `data:audio/wav;base64,${tone(25).toString('base64')}`;
    await ok(`/v1/audio/voices/${id}/samples`, { body: { audio, kind: 'speech' } }, 201);
    // Too little speech.
    const short = await server.call(`/v1/audio/voices/${id}/train`, { key: ann, body: { target: 'speech' } });
    expect([short.status, short.json.error.message]).toEqual([422, expect.stringMatching(/at least 60 s of kept speech/)]);
    expect((await server.call(`/v1/audio/voices/${id}/train`, { key: ann, body: { target: 'humming' } })).json.error.param).toBe('target');
    await ok(`/v1/audio/voices/${id}/samples`, { body: { audio, kind: 'speech', task: 'read', expected_text: 'The birch canoe slid on the smooth planks.' } }, 201);
    await ok(`/v1/audio/voices/${id}/samples`, { body: { audio, kind: 'speech' } }, 201);
    const started = await ok(`/v1/audio/voices/${id}/train`, { body: { target: 'speech' } }, 202);
    expect(started.model).toMatchObject({ state: 'training' });
    expect((await waitJob(server, ann, started.job_id)).state).toBe('succeeded');
    let profile: Any = {};
    for (let i = 0; i < 50 && profile.speech_model?.state !== 'ready'; i += 1) {
      profile = await ok(`/v1/audio/voices/${id}/profile`);
      if (profile.speech_model?.state !== 'ready') await new Promise((ok) => setTimeout(ok, 50));
    }
    expect(profile.speech_model).toMatchObject({ state: 'ready', samples: 3, stale: false, used_for: ['speech'] });
    expect(profile.model.state).toBe('none'); // the singing model is separate
    const listed = (await ok('/v1/audio/voices')).library.find((v: Any) => v.id === id);
    expect(listed.profile.speech_model).toBe('ready');

    const specOf = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      expect((await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello there.', voice: id } })).status).toBe(200);
      const auto = specOf.mock.calls.filter((c) => c[0] === 'voice').at(-1)![2] as Any;
      expect(auto.engine).toBe('chatterbox');
      expect(String(auto.speech_adapter?.path)).toMatch(new RegExp(`${id}/speech/speech_adapter\\.safetensors$`));
      expect(auto.references?.length).toBe(3);
      await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello there.', voice: id, speech_model: false } });
      expect((specOf.mock.calls.filter((c) => c[0] === 'voice').at(-1)![2] as Any).speech_adapter).toBeUndefined();
    } finally {
      specOf.mockRestore();
    }
    expect((await ok(`/v1/audio/voices/${id}/model?target=speech`, { method: 'DELETE' })).deleted).toBe(true);
    expect((await ok(`/v1/audio/voices/${id}/profile`)).speech_model.state).toBe('none');
  }, 60_000);
});
