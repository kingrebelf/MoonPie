import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrainingExportRequestSchema, TrainingRunRequestSchema, estimateVramGb, type DatasetSynthesize } from '@moonpie/shared';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { estimateRun, paramsFromName, scratchParamsB, scratchShape } from '../../src/generators/training/estimate.js';
import { applyMapping, guessFormat, sniffDataset, textRows } from '../../src/generators/training/formats.js';
import { latestCheckpoint } from '../../src/generators/training/files.js';
import { parseJsonObject, rowFromAnswer, runSynthesis, synthMessages } from '../../src/generators/training/synth.js';
import { exportSpec, importSpec, inspectSpec, sampleSpec, trainSpec, workerBase, withResumeCheckpoint } from '../../src/generators/training/worker-spec.js';
import { REPO, fakeModel, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * The Training studio's server side (`/v1/training/*`, docs/TRAINING.md): datasets (upload, rows through the mapping,
 * patch, delete, ownership, synthesis with a stubbed teacher), runs (validation, metrics as JSON and as server-sent
 * events from a `metrics.jsonl` fixture, logs, resume from the newest checkpoint, export bookkeeping) and the
 * estimate. The training worker is played by `workers/dev/fake_worker.py`.
 */

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const jsonl = (rows: unknown[]): string => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;

describe('training (pure)', () => {
  it('sniffs dataset files by content, then by name', () => {
    expect(sniffDataset(Buffer.from('{"a":1}\n{"a":2}\n'), 'x.txt')).toBe('jsonl');
    expect(sniffDataset(Buffer.from('[{"a":1}]'), 'x')).toBe('json');
    expect(sniffDataset(Buffer.from('{"data": [1, 2]}'), 'x.json')).toBe('json');
    expect(sniffDataset(Buffer.from('a,b\n1,2\n'), 'x.csv')).toBe('csv');
    expect(sniffDataset(Buffer.from('# Title\n\ntext'), 'notes.md')).toBe('md');
    expect(sniffDataset(Buffer.from('plain words'), 'notes')).toBe('txt');
    expect(sniffDataset(Buffer.from('PAR1....'), 'x.bin')).toBe('parquet');
    expect(sniffDataset(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]), 'x.zip')).toBe('zip');
    expect(sniffDataset(Buffer.from([1, 2, 0, 4]), 'x.bin')).toBeNull();
  });

  it('guesses formats from columns and applies mappings', () => {
    expect(guessFormat(['messages'])).toBe('chat');
    expect(guessFormat(['instruction', 'input', 'output'])).toBe('instruction');
    expect(guessFormat(['prompt', 'chosen', 'rejected'])).toBe('preference');
    expect(guessFormat(['prompt', 'completion', 'label'])).toBe('kto');
    expect(guessFormat(['question', 'answer'])).toBe('prompt_answer');
    expect(guessFormat(['body'])).toBe('text');
    expect(applyMapping({ q: 'Why?', a: 'Because.' }, 'instruction', { instruction: 'q', output: 'a' })).toEqual({ instruction: 'Why?', output: 'Because.' });
    // ShareGPT turns become role/content messages.
    expect(applyMapping({ conversations: [{ from: 'human', value: 'hi' }, { from: 'gpt', value: 'hello' }] }, 'chat', {})).toEqual({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] });
    expect(textRows('one\n\ntwo\n\n\nthree', 8)).toEqual([{ text: 'one\n\ntwo' }, { text: 'three' }]);
  });

  it('estimates steps, VRAM and minutes', () => {
    const base = { method: 'sft' as const, adapter: 'qlora' as const, paramsB: 1, batchSize: 2, gradAccum: 4, maxSeqLen: 2048, epochs: 1, maxSteps: 0, evalSplit: 0, packing: false, loraR: 16, numGenerations: 4 };
    const result = estimateRun({ ...base, rows: 1000, tokens: 500_000 });
    // 1000 rows / (2 x 4) per step = 125 steps; 500 tokens per row x 8 rows per step x 125 steps at 2500 tokens/s.
    expect(result.steps).toBe(125);
    expect(result.tokens_per_s).toBe(2500);
    expect(result.minutes).toBe(Math.max(1, Math.round((125 * 8 * 500) / 2500 / 60)));
    expect(result.vram_gb).toBe(estimateVramGb({ params_b: 1, adapter: 'qlora', method: 'sft', batch_size: 2, max_seq_len: 2048, lora_r: 16, num_generations: 4 }));
    expect(result.fits).toBe(true);
    expect(result.warnings.some((warning) => /rough/i.test(warning))).toBe(true);
    // An 8B model is about 8 times slower; max_steps wins over epochs; full fine-tuning of 14B does not fit.
    expect(estimateRun({ ...base, paramsB: 8, rows: 1000, tokens: 500_000 }).tokens_per_s).toBe(313);
    expect(estimateRun({ ...base, maxSteps: 40, rows: 1000, tokens: 500_000 }).steps).toBe(40);
    expect(estimateRun({ ...base, paramsB: 14, adapter: 'full', rows: null, tokens: null })).toMatchObject({ fits: false, steps: null, minutes: null });
    expect(paramsFromName('unsloth/Qwen3-4B')).toBe(4);
    expect(paramsFromName('HuggingFaceTB/SmolLM2-360M')).toBe(0.36);
    expect(paramsFromName('mistralai/Mixtral-8x7B-v0.1')).toBe(56);
    const micro = scratchParamsB(scratchShape({ preset: 'micro' }));
    expect(micro).toBeGreaterThan(0.1);
    expect(micro).toBeLessThan(0.5);
  });

  it('builds the worker spec and resumes from the newest checkpoint', () => {
    const request = { name: 'r', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, adapter: 'qlora', lora: {}, hyper: {}, options: {}, chat_template: null, gpus: 'auto', sample_prompts: [], datasets: ['ds_abcdefgh'] } as never;
    const spec = trainSpec(request, { datasets: [{ path: '/d/data.jsonl', format: 'chat', mapping: {} }], evalFile: null, base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, resumeCheckpoint: null });
    // The worker's names: base {repo} | {local_path} | {scratch: true}, eval_file null when there is none.
    expect(spec).toMatchObject({ method: 'sft', dataset_files: [{ path: '/d/data.jsonl', format: 'chat', mapping: {} }], base: { repo: 'unsloth/Qwen3-0.6B' }, eval_file: null, gpus: 'auto' });
    expect(workerBase({ kind: 'local', path: '/o/train/tr_x/adapter', adapter_of: { repo: 'r/m' } })).toEqual({ local_path: '/o/train/tr_x/adapter' });
    expect(workerBase({ kind: 'scratch' })).toEqual({ scratch: true });
    expect(exportSpec({ runDir: '/r', base: { kind: 'hub', repo: 'a/b' }, adapter: 'qlora', maxSeqLen: 1024, request: { merged: true, gguf: ['q4_k_m'], adapter: false, register: false, adapter_gguf: false, adapter_gguf_type: 'f16' } })).toEqual({ run_dir: '/r', adapter_kind: 'qlora', base: { repo: 'a/b' }, merged: true, gguf: ['q4_k_m'], adapter: false, checkpoint: null, max_seq_len: 1024, stem: 'model', adapter_gguf: false, adapter_gguf_type: 'f16' });
    expect(sampleSpec({ weights: { adapter_dir: '/r/adapter' }, base: { kind: 'hub', repo: 'a/b' }, prompts: ['hi'], maxNewTokens: 64, temperature: 0, compareBase: true, chatTemplate: null, maxSeqLen: 2048, loadIn4bit: true })).toMatchObject({ adapter_dir: '/r/adapter', base: { repo: 'a/b' }, compare_base: true, load_in_4bit: true });
    expect(spec).not.toHaveProperty('resume_checkpoint');
    expect(spec).not.toHaveProperty('datasets');
    expect(withResumeCheckpoint(spec, '/r/checkpoint-30').resume_checkpoint).toBe('/r/checkpoint-30');
  });

  const manifestFile = join(REPO, 'workers', 'train', 'manifest.json');
  it.skipIf(!existsSync(manifestFile))('the real training worker takes exactly the specs the server sends', () => {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
    const request = TrainingRunRequestSchema.parse({ name: 'x', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: ['ds_abcdefgh'], system_prompt: 'be kind', gpus: [1], export: { gguf: ['q8_0'] } });
    const ds = { path: '/o/train-data/ds_x/data.jsonl', format: 'chat' as const, mapping: { messages: 'conversations' } };
    const cases: [string, Record<string, unknown>][] = [
      ['train', trainSpec(request, { datasets: [ds], evalFile: null, base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, resumeCheckpoint: '/o/train/tr_x/checkpoints/checkpoint-10' })],
      ['train', trainSpec(TrainingRunRequestSchema.parse({ name: 'p', method: 'pretrain', adapter: 'full', base: { kind: 'scratch' }, datasets: ['ds_abcdefgh'], pretrain: { preset: 'nano' } }), { datasets: [{ ...ds, format: 'text' }], evalFile: { ...ds, format: 'text' }, base: { kind: 'scratch' }, resumeCheckpoint: null })],
      ['train', trainSpec(request, { datasets: [ds], evalFile: null, base: { kind: 'local', path: '/o/train/tr_x/adapter', adapter_of: { repo: 'a/b' } }, resumeCheckpoint: null })],
      ['export', exportSpec({ runDir: '/o/train/tr_x', base: { kind: 'hub', repo: 'a/b' }, adapter: 'qlora', maxSeqLen: 2048, request: TrainingExportRequestSchema.parse({ checkpoint: 20, gguf: ['q4_k_m', 'f16'] }) })],
      ['sample', sampleSpec({ weights: { model_dir: '/o/train/tr_x/model' }, base: { kind: 'scratch' }, prompts: ['hi'], maxNewTokens: 256, temperature: 0.7, compareBase: true, systemPrompt: 's', chatTemplate: 'chatml', maxSeqLen: 2048, loadIn4bit: false })],
      ['sample', sampleSpec({ weights: { adapter_dir: '/o/train/tr_x/adapter' }, base: { kind: 'hub', repo: 'a/b' }, prompts: ['hi'], maxNewTokens: 64, temperature: 0, compareBase: true, chatTemplate: null, maxSeqLen: 2048, loadIn4bit: true })],
      ['dataset_import', importSpec({ repo: 'a/b', subset: 'main', split: 'train', revision: 'abc', maxRows: 100 })],
      ['dataset_inspect', inspectSpec('/o/train-data/ds_x/source.csv')],
    ];
    for (const [op, spec] of cases) expect(() => validate(manifest.ops[op]!.job_schema, JSON.parse(JSON.stringify(spec))), op).not.toThrow();
  });

  it('parses teacher answers into rows of the right format', () => {
    expect(parseJsonObject('```json\n{"a": "x}"}\n``` trailing')).toEqual({ a: 'x}' });
    expect(parseJsonObject('<think>{"no": 1}</think>{"yes": 2}')).toEqual({ yes: 2 });
    expect(rowFromAnswer('reasoning', { prompt: 'p', reasoning: 'r', answer: 'a' })).toEqual({ messages: [{ role: 'user', content: 'p' }, { role: 'assistant', content: '<think>\nr\n</think>\n\na' }] });
    expect(rowFromAnswer('preference', { prompt: 'p', chosen: 'same', rejected: 'same' })).toBeNull();
    expect(rowFromAnswer('chat', { answer: 'hi' }, { prompt: 'hello', systemPrompt: 'be brief' })).toEqual({ messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
    const messages = synthMessages({ kind: 'prompt_answer', brief: 'arithmetic', seeds: ['addition'], turns: 1, count: 3 }, 0);
    expect(messages[1]?.content).toMatch(/addition/);
    expect(messages[1]?.content).toMatch(/short, checkable/);
  });

  it('runs a synthesis with bounded concurrency and a quality pass', async () => {
    let inFlight = 0;
    let peak = 0;
    const request = { name: 'x', teacher: 't', kind: 'instruction', brief: 'b', seeds: [], count: 10, temperature: 0.5, max_tokens: 100, turns: 1, min_quality: 6, concurrency: 3 } as DatasetSynthesize;
    const rows: Record<string, unknown>[] = [];
    let n = 0;
    const result = await runSynthesis({
      request,
      prompts: null,
      count: 10,
      signal: new AbortController().signal,
      onRow: (row) => rows.push(row),
      onProgress: () => undefined,
      teacher: async (messages) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        if (/grade/i.test(messages[0]?.content ?? '')) {
          n += 1;
          return JSON.stringify({ score: n % 2 === 0 ? 9 : 3 });
        }
        return JSON.stringify({ instruction: `task ${Math.random()}`, input: '', output: 'done' });
      },
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(result.kept + result.dropped).toBe(10);
    expect(result.kept).toBe(5);
    expect(rows).toHaveLength(5);
  });
});

describe('training (server)', () => {
  let server: GenServer;
  let alice: string;
  let bob: string;
  let admin: string;
  const dir = (id: string): string => join(server.home, 'outputs', 'train', id);

  beforeAll(async () => {
    server = await startGenServer({
      models: {
        train: fakeModel({ kind: 'train', eligible: [0, 1, 2, 3], vram_mb: 31000, duration_s: 1.2, steps: 4, files: [{ name: 'run.json', bytes: 64 }, { name: 'model-q4_k_m.gguf', bytes: 512 }, { name: 'merged.safetensors', bytes: 256 }, { name: 'lora-f16.gguf', bytes: 128 }] }),
      },
      llm: { llm: [{ id: 'teacher', type: 'external', url: 'http://127.0.0.1:9', slots: 2, upstream_model: 'fake-model' }, { id: 'base-llm', type: 'llama-server', gguf: '/models/base.gguf', min_replicas: 0, home: [] }] },
    });
    alice = server.createKey({ name: 'alice', scopes: ['training', 'llm'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['training'] }).key;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  const upload = async (key: string, filename: string, text: string, extra: Record<string, unknown> = {}): Promise<Any> => {
    const response = await server.call('/v1/training/datasets/upload', { key, body: { filename, data: b64(text), ...extra } });
    expect(response.status, response.text).toBe(201);
    return response.json as Any;
  };

  it('migration 11 made the datasets table', () => {
    expect(server.app.ctx.db.schemaVersion()).toBe(MIGRATIONS.length);
    const columns = server.app.ctx.db.all<{ name: string }>('PRAGMA table_info(training_datasets)').map((column) => column.name);
    for (const name of ['id', 'owner', 'name', 'format', 'source', 'origin', 'state', 'job_id', 'error', 'rows', 'tokens_est', 'columns', 'mapping', 'preview', 'bytes', 'created_at', 'file']) expect(columns).toContain(name);
  });

  it('needs the training scope', async () => {
    const images = server.createKey({ name: 'img', scopes: ['images'] }).key;
    expect((await server.call('/v1/training/datasets', { key: images })).status).toBe(403);
    expect((await server.call('/v1/training/info', { key: alice })).status).toBe(200);
  });

  it('uploads JSON lines, guesses the format, pages rows through the mapping, patches and deletes', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ question: `q${i}`, response: `r${i}` }));
    const created = await upload(alice, 'qa.jsonl', jsonl(rows));
    expect(created).toMatchObject({ state: 'ready', rows: 7, source: 'upload', origin: 'qa.jsonl', format: 'completion', columns: ['question', 'response'] });
    expect(created.preview).toHaveLength(5);
    expect(created.tokens_est).toBeGreaterThan(0);
    expect(existsSync(join(server.home, 'outputs', 'train-data', created.id, 'data.jsonl'))).toBe(true);

    // As an instruction dataset with an explicit mapping.
    const patched = await server.call(`/v1/training/datasets/${created.id}`, { key: alice, method: 'PATCH', body: { format: 'instruction', mapping: { instruction: 'question', output: 'response' }, name: 'QA' } });
    expect(patched.status, patched.text).toBe(200);
    expect(patched.json).toMatchObject({ name: 'QA', format: 'instruction', mapping: { instruction: 'question', output: 'response' } });
    const page = (await server.call(`/v1/training/datasets/${created.id}/rows?offset=2&limit=3`, { key: alice })).json as Any;
    expect(page).toMatchObject({ total: 7, offset: 2, limit: 3 });
    expect(page.rows).toEqual([
      { instruction: 'q2', output: 'r2', _usable: true },
      { instruction: 'q3', output: 'r3', _usable: true },
      { instruction: 'q4', output: 'r4', _usable: true },
    ]);
    expect((await server.call(`/v1/training/datasets/${created.id}`, { key: alice, method: 'PATCH', body: { format: 'nope' } })).status).toBe(422);

    const removed = await server.call(`/v1/training/datasets/${created.id}`, { key: alice, method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(existsSync(join(server.home, 'outputs', 'train-data', created.id))).toBe(false);
    expect((await server.call(`/v1/training/datasets/${created.id}`, { key: alice })).status).toBe(404);
  });

  it('takes plain text as text rows and multipart forms', async () => {
    const boundary = 'xBOUNDARYx';
    const form = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nNotes\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n`),
      Buffer.from('First paragraph.\n\nSecond paragraph.\n'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const response = await server.call('/v1/training/datasets/upload', { key: alice, body: form, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(response.status, response.text).toBe(201);
    expect(response.json).toMatchObject({ name: 'Notes', format: 'text', rows: 1, state: 'ready' });
  });

  it('hands other formats to the worker (dataset_inspect) and refuses binary files', async () => {
    const created = await upload(alice, 'table.csv', 'a,b\n1,2\n');
    expect(created.state).toBe('importing');
    expect(created.job_id).toMatch(/^tr_/);
    const job = await waitJob(server, admin, created.job_id);
    expect(job.op === 'cpu' || job.op === 'dataset_inspect').toBe(true);
    // The stand-in writes no data.jsonl: the dataset says so.
    for (let i = 0; i < 50; i += 1) {
      const view = (await server.call(`/v1/training/datasets/${created.id}`, { key: alice })).json as Any;
      if (view.state !== 'importing') {
        expect(view).toMatchObject({ state: 'failed' });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const binary = await server.call('/v1/training/datasets/upload', { key: alice, body: { filename: 'x.bin', data: Buffer.from([1, 0, 2, 0]).toString('base64') } });
    expect(binary.status).toBe(422);
  });

  it('keeps datasets to their owner; admins see all', async () => {
    const mine = await upload(alice, 'mine.jsonl', jsonl([{ text: 'a' }, { text: 'b' }]));
    expect((await server.call(`/v1/training/datasets/${mine.id}`, { key: bob })).status).toBe(404);
    expect((await server.call(`/v1/training/datasets/${mine.id}/rows`, { key: bob })).status).toBe(404);
    expect((await server.call(`/v1/training/datasets/${mine.id}`, { key: bob, method: 'DELETE' })).status).toBe(404);
    const bobs = (await server.call('/v1/training/datasets', { key: bob })).json as Any;
    expect(bobs.datasets.map((d: Any) => d.id)).not.toContain(mine.id);
    const all = (await server.call('/v1/training/datasets', { key: admin })).json as Any;
    expect(all.datasets.map((d: Any) => d.id)).toContain(mine.id);
    expect((await server.call(`/v1/training/datasets/${mine.id}`, { key: admin })).status).toBe(200);
  });

  it('mixes datasets of one format', async () => {
    const a = await upload(alice, 'a.jsonl', jsonl([{ text: '1' }, { text: '2' }]));
    const b = await upload(alice, 'b.jsonl', jsonl([{ body: '3' }]), { format: 'text', mapping: { text: 'body' } });
    const mixed = await server.call('/v1/training/datasets/mix', { key: alice, body: { sources: [a.id, b.id], name: 'All', seed: 7 } });
    expect(mixed.status, mixed.text).toBe(201);
    expect(mixed.json).toMatchObject({ rows: 3, format: 'text', source: 'mix', state: 'ready' });
    const chat = await upload(alice, 'c.jsonl', jsonl([{ messages: [{ role: 'user', content: 'x' }] }]));
    expect((await server.call('/v1/training/datasets/mix', { key: alice, body: { sources: [a.id, chat.id], name: 'Bad' } })).status).toBe(422);
  });

  it('synthesizes a dataset with the teacher (stubbed) and needs the llm scope', async () => {
    const store = server.generators.training!.datasets;
    const original = store.teacherFor;
    store.teacherFor = () => async (messages) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      const asked = messages[1]?.content ?? '';
      const n = /example (\d+)/.exec(asked)?.[1] ?? '0';
      return `Here you go:\n{"prompt": "What is ${n} + ${n}?", "answer": "${Number(n) * 2}"}`;
    };
    try {
      expect((await server.call('/v1/training/datasets/synthesize', { key: bob, body: { name: 'm', teacher: 'teacher', kind: 'prompt_answer', brief: 'sums', count: 3 } })).status).toBe(403);
      expect((await server.call('/v1/training/datasets/synthesize', { key: alice, body: { name: 'm', teacher: 'nobody', kind: 'prompt_answer', brief: 'sums', count: 3 } })).status).toBe(404);
      const started = await server.call('/v1/training/datasets/synthesize', { key: alice, body: { name: 'Math', teacher: 'teacher', kind: 'prompt_answer', brief: 'sums', count: 6, concurrency: 2 } });
      expect(started.status, started.text).toBe(202);
      expect(started.json).toMatchObject({ state: 'generating', source: 'synthetic', origin: 'teacher', format: 'prompt_answer' });
      let view: Any = {};
      for (let i = 0; i < 100; i += 1) {
        view = (await server.call(`/v1/training/datasets/${(started.json as Any).id}`, { key: alice })).json as Any;
        if (view.state !== 'generating') break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(view).toMatchObject({ state: 'ready', rows: 6, progress: 1, format: 'prompt_answer' });
      const rows = (await server.call(`/v1/training/datasets/${view.id}/rows?limit=10`, { key: alice })).json as Any;
      expect(rows.rows[0]).toMatchObject({ prompt: expect.stringMatching(/What is \d+ \+ \d+\?/), answer: expect.any(String) });
    } finally {
      store.teacherFor = original;
    }
  });

  let dataset: Any;
  let run: Any;

  it('refuses run requests that do not fit: format vs method, register without admin, GPUs, base', async () => {
    dataset = await upload(alice, 'sft.jsonl', jsonl(Array.from({ length: 40 }, (_, i) => ({ instruction: `do ${i}`, output: `done ${i}` }))));
    expect(dataset.format).toBe('instruction');
    const good = { name: 'First', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [dataset.id] };
    const refused = async (body: Any, status: number, pattern: RegExp, key = alice): Promise<void> => {
      const response = await server.call('/v1/training/runs', { key, body });
      expect(response.status, response.text).toBe(status);
      expect((response.json as Any).error.message).toMatch(pattern);
    };
    await refused({ ...good, method: 'dpo' }, 422, /dpo trains on preference/);
    await refused({ ...good, export: { register: true } }, 403, /admin/);
    await refused({ ...good, gpus: [9] }, 422, /GPU 9/);
    await refused({ ...good, gpus: [0, 1] }, 422, /one GPU per run/);
    await refused({ ...good, base: { kind: 'scratch' } }, 422, /scratch/);
    await refused({ ...good, method: 'pretrain' }, 422, /pretrain/);
    await refused({ ...good, datasets: ['ds_doesnotexist0'] }, 404, /Unknown dataset/);
    await refused({ ...good, datasets: [dataset.id] }, 404, /Unknown dataset/, bob);
    await refused({ name: 'x' }, 422, /method/);
    // SEC-22: the teacher and the tokenizer are Hub names, never paths.
    for (const path of ['/tmp/x', '../x', 'a/..', 'x']) {
      await refused({ ...good, method: 'distill', options: { distill_mode: 'logits', teacher_hf: path } }, 422, /owner\/name/);
      await refused({ ...good, method: 'pretrain', base: { kind: 'scratch' }, pretrain: { tokenizer_from: path } }, 422, /owner\/name/);
    }
  });

  it('starts a run on one GPU and shows it', async () => {
    const response = await server.call('/v1/training/runs', { key: alice, body: { name: 'First', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [dataset.id], gpus: [2], sample_prompts: ['Hi'] } });
    expect(response.status, response.text).toBe(201);
    run = response.json as Any;
    expect(run).toMatchObject({ name: 'First', method: 'sft', base_label: 'unsloth/Qwen3-0.6B', request: { gpus: [2], datasets: [dataset.id] } });
    expect(run.id).toMatch(/^tr_[a-z0-9]{20}$/);
    const record = server.generators.jobs!.get(run.id)!;
    expect(record.params.meta).toMatchObject({ run: true, wait_forever: true, gpu: { exclude_gpus: [0, 1, 3] } });
    const done = await waitJob(server, alice, run.id);
    expect(done.state).toBe('succeeded');
    expect(done.gpu).toBe(2);
    // Listed among runs, not among the helper jobs; Bob does not see it.
    const list = (await server.call('/v1/training/runs', { key: alice })).json as Any;
    expect(list.runs.map((r: Any) => r.id)).toContain(run.id);
    expect((await server.call(`/v1/training/runs/${run.id}`, { key: bob })).status).toBe(404);
    // A dataset a run that has not finished uses cannot go; this one finished.
  });

  it('serves metrics from metrics.jsonl as JSON (after a step) and as server-sent events', async () => {
    const lines = Array.from({ length: 5 }, (_, i) => ({ t: 1_800_000_000 + i, step: (i + 1) * 10, loss: 2 - i * 0.2, learning_rate: 2e-4, ...(i === 4 ? { eval_loss: 1.5 } : {}) }));
    writeFileSync(join(dir(run.id), 'metrics.jsonl'), `${jsonl(lines)}{"step": 6`);
    const page = (await server.call(`/v1/training/runs/${run.id}/metrics?after=20`, { key: alice })).json as Any;
    expect(page.points.map((p: Any) => p.step)).toEqual([30, 40, 50]);
    expect(page.done).toBe(true);
    const view = (await server.call(`/v1/training/runs/${run.id}`, { key: alice })).json as Any;
    expect(view).toMatchObject({ step: 50, best_eval_loss: 1.5, last: { step: 50, eval_loss: 1.5 }, state: 'succeeded' });
    const sse = await server.call(`/v1/training/runs/${run.id}/metrics?after=30`, { key: alice, headers: { accept: 'text/event-stream' } });
    expect(sse.headers['content-type']).toMatch(/text\/event-stream/);
    const events = sse.text.split('\n\n').filter((block) => block.includes('data:'));
    expect(events.filter((block) => block.startsWith('data:'))).toHaveLength(2);
    expect(events.at(-1)).toMatch(/event: done/);
  });

  it('streams new metric points while a run trains, then ends with the run', async () => {
    const created = (await server.call('/v1/training/runs', { key: alice, body: { name: 'Live', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [dataset.id] } })).json as Any;
    await waitJob(server, alice, created.id, { until: (job) => job.state === 'running' });
    const file = join(dir(created.id), 'metrics.jsonl');
    const received: string[] = [];
    const finished = new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: server.port, path: `/v1/training/runs/${created.id}/metrics`, headers: { authorization: `Bearer ${alice}`, accept: 'text/event-stream' } }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => received.push(chunk));
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    appendFileSync(file, `${JSON.stringify({ t: 1, step: 1, loss: 3 })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    appendFileSync(file, `${JSON.stringify({ t: 2, step: 2, loss: 2.5 })}\n`);
    await finished;
    const text = received.join('');
    expect(text).toMatch(/"step":1/);
    expect(text).toMatch(/"step":2/);
    expect(text).toMatch(/event: done/);
  });

  it('keeps the worker log lines of a run', async () => {
    const record = server.generators.jobs!.get(run.id)!;
    for (let i = 0; i < 3; i += 1) server.generators.training!.runs.onWorkerEvent(record, { type: 'log', level: 'info', message: `line ${i}` } as never);
    const logs = (await server.call(`/v1/training/runs/${run.id}/logs?tail=2`, { key: alice })).json as Any;
    expect(logs.lines).toHaveLength(2);
    expect(logs.lines[1]).toMatch(/INFO line 2$/);
    expect(readFileSync(join(dir(run.id), 'worker.log'), 'utf8')).toMatch(/line 0/);
  });

  it('resumes from the newest checkpoint, by request and after a restart', async () => {
    // No checkpoint yet: nothing to resume from.
    expect((await server.call(`/v1/training/runs/${run.id}/resume`, { key: alice, body: {} })).status).toBe(409);
    for (const step of [10, 30, 20]) mkdirSync(join(dir(run.id), 'checkpoints', `checkpoint-${step}`), { recursive: true });
    expect(latestCheckpoint(dir(run.id))?.step).toBe(30);
    const view = (await server.call(`/v1/training/runs/${run.id}`, { key: alice })).json as Any;
    expect(view.checkpoints.map((c: Any) => c.step)).toEqual([10, 20, 30]);
    const resumed = await server.call(`/v1/training/runs/${run.id}/resume`, { key: alice, body: { hyper: { learning_rate: 1e-4 } } });
    expect(resumed.status, resumed.text).toBe(201);
    expect(resumed.json).toMatchObject({ name: 'First (resumed)', resume_from: run.id, request: { resume_from: run.id, hyper: { learning_rate: 1e-4, batch_size: 2 } } });
    await waitJob(server, alice, (resumed.json as Any).id);

    // A run the server stopped under is picked up again from its newest checkpoint.
    const long = (await server.call('/v1/training/runs', { key: alice, body: { name: 'Long', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [dataset.id] } })).json as Any;
    await waitJob(server, alice, long.id, { until: (job) => job.state === 'running' });
    mkdirSync(join(dir(long.id), 'checkpoint-5'), { recursive: true });
    mkdirSync(join(dir(long.id), 'checkpoints', 'checkpoint-8'), { recursive: true });
    await server.stopApp();
    await server.restartApp();
    const again = server.generators.jobs!.get(long.id)!;
    expect(again.params.spec.resume_checkpoint).toBe(join(dir(long.id), 'checkpoints', 'checkpoint-8'));
    expect(again.params.meta.resumed_at_step).toBe(8);
    await waitJob(server, alice, long.id);
  }, 30_000);

  it('samples a finished run', async () => {
    // No final weights on disk yet (the stand-in writes none).
    expect((await server.call(`/v1/training/runs/${run.id}/sample`, { key: alice, body: { prompts: ['Hello'] } })).status).toBe(409);
    mkdirSync(join(dir(run.id), 'adapter'), { recursive: true });
    const response = await server.call(`/v1/training/runs/${run.id}/sample`, { key: alice, body: { prompts: ['Hello'], compare_base: true } });
    expect(response.status, response.text).toBe(200);
    expect(response.json).toMatchObject({ object: 'training.sample', state: 'succeeded', samples: [] });
    expect((await server.call(`/v1/training/runs/${run.id}/sample`, { key: alice, body: { prompts: [] } })).status).toBe(422);
  });

  it('exports: register needs admin; the run lists what the export made', async () => {
    expect((await server.call(`/v1/training/runs/${run.id}/export`, { key: alice, body: { register: true } })).status).toBe(403);
    const started = await server.call(`/v1/training/runs/${run.id}/export`, { key: admin, body: { gguf: ['q4_k_m'], register: true, model_id: 'first-trained' } });
    expect(started.status, started.text).toBe(202);
    const jobId = (started.json as Any).job_id;
    await waitJob(server, admin, jobId);
    let view: Any = {};
    for (let i = 0; i < 50; i += 1) {
      view = (await server.call(`/v1/training/runs/${run.id}`, { key: alice })).json as Any;
      if (view.exports.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const gguf = view.exports.find((entry: Any) => entry.kind === 'gguf');
    expect(gguf).toMatchObject({ quant: 'q4_k_m', file: 'model-q4_k_m.gguf', job_id: jobId });
    // The stand-in's file is not a real GGUF: registering it fails, and the export says why.
    expect(gguf.register_error).toMatch(/GGUF/);
    expect(view.exports.some((entry: Any) => entry.kind === 'merged')).toBe(true);
    expect(view.export_job).toBeNull();
    // The export job is hidden and kept.
    expect(server.generators.jobs!.get(jobId)!.params.meta).toMatchObject({ hidden: true, keep: true, parent_id: run.id, finalized: true });
  });

  it('exports the LoRA as an adapter GGUF and adds it to chat on a library model (admins)', async () => {
    const body = { merged: false, gguf: [], adapter: false, adapter_gguf: true, register_adapter: { base_model: 'base-llm', scale: 0.8 } };
    expect((await server.call(`/v1/training/runs/${run.id}/export`, { key: alice, body })).status).toBe(403);
    const external = await server.call(`/v1/training/runs/${run.id}/export`, { key: admin, body: { ...body, register_adapter: { base_model: 'teacher' } } });
    expect(external.status, external.text).toBe(422);
    expect(external.json.error.message).toMatch(/not a managed/);
    const noGguf = await server.call(`/v1/training/runs/${run.id}/export`, { key: admin, body: { ...body, adapter_gguf: false } });
    expect(noGguf.status).toBe(422);
    expect((await server.call(`/v1/training/runs/${run.id}/export`, { key: admin, body: { merged: false, gguf: [], adapter: false } })).status).toBe(422);
    const started = await server.call(`/v1/training/runs/${run.id}/export`, { key: admin, body });
    expect(started.status, started.text).toBe(202);
    const jobId = (started.json as Any).job_id;
    const job = server.generators.jobs!.get(jobId)!;
    expect(job.params.meta.register_adapter).toEqual({ base_model: 'base-llm', scale: 0.8 });
    await waitJob(server, admin, jobId);
    let view: Any = {};
    for (let i = 0; i < 50; i += 1) {
      view = (await server.call(`/v1/training/runs/${run.id}`, { key: alice })).json as Any;
      if (view.exports.some((entry: Any) => entry.job_id === jobId)) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const lora = view.exports.find((entry: Any) => entry.job_id === jobId && entry.kind === 'adapter_gguf');
    expect(lora).toMatchObject({ file: 'lora-f16.gguf', quant: 'f16' });
    // The stand-in's file is not a GGUF adapter: the library refuses it, and the export says why.
    expect(lora.register_error).toMatch(/could not be read|not a LoRA adapter|GGUF/);
    expect(server.app.ctx.models.all().some((m) => m.type === 'lora')).toBe(false);
  });

  it('brings in outside adapters as run-like records and checks uploads', async () => {
    const hub = await server.call('/v1/training/adapters/import', { key: alice, body: { repo: 'someone/pirate-lora', revision: 'v1' } });
    expect(hub.status, hub.text).toBe(202);
    expect(hub.json).toMatchObject({ name: 'pirate-lora', origin: 'import', method: 'sft', request: { adapter: 'qlora', datasets: [] } });
    const record = server.generators.jobs!.get((hub.json as Any).id)!;
    expect(record.params.meta).toMatchObject({ run: true, origin: 'import', source: 'someone/pirate-lora@v1' });
    expect(record.params.spec).toMatchObject({});
    await waitJob(server, alice, (hub.json as Any).id);
    const listed = (await server.call('/v1/training/runs', { key: alice })).json as Any;
    expect(listed.runs.find((r: Any) => r.id === (hub.json as Any).id)).toMatchObject({ origin: 'import', state: 'succeeded' });
    expect(server.generators.jobs!.get((hub.json as Any).id)!.params.meta.adapter_done).toBe(true);

    const refuse = async (files: { filename: string; data: string }[], pattern: RegExp) => {
      const response = await server.call('/v1/training/adapters/upload', { key: alice, body: { files } });
      expect(response.status, response.text).toBe(422);
      expect(response.text).toMatch(pattern);
    };
    await refuse([{ filename: 'adapter_model.bin', data: b64('x') }], /pickle/);
    await refuse([{ filename: 'adapter_model.safetensors', data: b64('x') }], /adapter_config.json is missing/);
    await refuse([{ filename: 'adapter_config.json', data: b64('{}') }], /weights/);
    await refuse([{ filename: 'a.zip', data: b64('x') }, { filename: 'adapter_config.json', data: b64('{}') }], /zip alone/);
    await refuse([{ filename: 'run.py', data: b64('x') }], /not an adapter file/);
    await refuse([{ filename: '../adapter_config.json', data: b64('{}') }], /file name/);
    const config = JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: 'unsloth/Qwen3-0.6B', r: 8, lora_alpha: 16 });
    const up = await server.call('/v1/training/adapters/upload', { key: alice, body: { name: 'Pie', files: [{ filename: 'adapter_config.json', data: b64(config) }, { filename: 'adapter_model.safetensors', data: b64('weights') }] } });
    expect(up.status, up.text).toBe(202);
    expect(up.json).toMatchObject({ name: 'Pie', origin: 'import', base_label: 'unsloth/Qwen3-0.6B', request: { base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, lora: { r: 8, alpha: 16 } } });
    const staged = server.generators.jobs!.get((up.json as Any).id)!.params.meta.upload_dir as string;
    expect(readFileSync(join(staged, 'adapter_config.json'), 'utf8')).toBe(config);
    await waitJob(server, alice, (up.json as Any).id);
    for (let i = 0; i < 50 && existsSync(staged); i += 1) await new Promise((resolve) => setTimeout(resolve, 40));
    expect(existsSync(staged)).toBe(false);
  });

  it('mixes adapters of one base, and refuses other bases and ranks', async () => {
    const adapterOf = (id: string, base: string, r: number): void => {
      mkdirSync(join(dir(id), 'adapter'), { recursive: true });
      writeFileSync(join(dir(id), 'adapter', 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: base, r, lora_alpha: r, target_modules: ['q_proj'] }));
    };
    const second = (await server.call('/v1/training/runs', { key: alice, body: { name: 'Second', method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-0.6B' }, datasets: [dataset.id] } })).json as Any;
    await waitJob(server, alice, second.id);
    adapterOf(run.id, 'unsloth/Qwen3-0.6B-unsloth-bnb-4bit', 16);
    adapterOf(second.id, 'unsloth/Qwen3-0.6B', 16);
    const seen = (await server.call(`/v1/training/runs/${run.id}`, { key: alice })).json as Any;
    expect(seen.adapter_info).toMatchObject({ base_model: 'unsloth/Qwen3-0.6B-unsloth-bnb-4bit', r: 16, target_modules: ['q_proj'] });
    const mix = (body: Record<string, unknown>) => server.call('/v1/training/adapters/mix', { key: alice, body: { name: 'Both', sources: [{ run: run.id, weight: 0.7 }, { run: second.id, weight: 0.3 }], ...body } });
    const ok = await mix({ combination: 'ties', density: 0.4 });
    expect(ok.status, ok.text).toBe(202);
    expect(ok.json).toMatchObject({ origin: 'mix', base_label: 'unsloth/Qwen3-0.6B-unsloth-bnb-4bit', name: 'Both' });
    const job = server.generators.jobs!.get((ok.json as Any).id)!;
    expect(job.params.meta).toMatchObject({ origin: 'mix', mix: { combination: 'ties', density: 0.4 } });
    await waitJob(server, alice, (ok.json as Any).id);
    adapterOf(second.id, 'unsloth/Qwen3-0.6B', 8);
    const ranks = await mix({ combination: 'linear' });
    expect(ranks.status).toBe(422);
    expect(ranks.text).toMatch(/same rank/);
    expect((await mix({ combination: 'svd' })).status).toBe(202);
    adapterOf(second.id, 'unsloth/Qwen3-4B', 16);
    const bases = await mix({ combination: 'cat' });
    expect(bases.status).toBe(422);
    expect(bases.text).toMatch(/different bases/);
    expect((await server.call('/v1/training/adapters/mix', { key: bob, body: { name: 'x', sources: [{ run: run.id }, { run: second.id }] } })).status).toBe(404);
  }, 30_000);

  it('estimates a draft with its datasets, and reports what can be trained', async () => {
    const estimate = await server.call('/v1/training/estimate', { key: alice, body: { method: 'sft', base: { kind: 'hub', repo: 'unsloth/Qwen3-4B' }, datasets: [dataset.id], hyper: { eval_split: 0 } } });
    expect(estimate.status, estimate.text).toBe(200);
    expect(estimate.json).toMatchObject({ steps: 5, fits: true, params_b: 4, rows: 40, rough: true });
    const info = (await server.call('/v1/training/info', { key: alice })).json as Any;
    expect(info).toMatchObject({ available: true, can_register: false, methods: expect.arrayContaining(['sft', 'grpo']), chat_templates: expect.arrayContaining(['chatml', 'qwen-3']) });
    expect(info.gpus).toHaveLength(4);
    expect(info.gpus[0]).toMatchObject({ vram_mb: 32768, bf16: false });
    expect(info.teachers).toEqual([{ id: 'teacher', label: 'teacher' }, { id: 'base-llm', label: 'base-llm' }]);
    expect(info.base_models.length).toBeGreaterThan(5);
    expect(((await server.call('/v1/training/info', { key: admin })).json as Any).can_register).toBe(true);
  });

  it('lists runs in the shared job surface but not in the media library, and deletes a run', async () => {
    const jobs = (await server.call('/v1/jobs?kind=train', { key: alice })).json as Any;
    expect(jobs.jobs.some((job: Any) => job.id === run.id)).toBe(true);
    const removed = await server.call(`/v1/training/runs/${run.id}`, { key: alice, method: 'DELETE' });
    expect(removed.status, removed.text).toBe(200);
    expect(existsSync(dir(run.id))).toBe(false);
  });
});
