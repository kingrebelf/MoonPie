/**
 * LoRA adapters in the LLM library (docs/LORA.md): the adapter GGUF check against its base, the llama-server flags,
 * the per-request scales, and an adapter entry served on its base's replica (the fake llama-server echoes the `lora`
 * field it got), "restart to apply" included.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LoraLlmModelSchema, ManagedLlmModelSchema, adapterFilesFor, type LlmModel } from '@moonpie/shared';
import { buildLlamaCommand, loraArgs } from '../../src/llm/command.js';
import { LlmGateway } from '../../src/llm/gateway.js';
import { buildGguf, parseGgufHeader } from '../../src/models/gguf.js';
import { adapterFacts, adapterMismatch, baseFacts } from '../../src/models/lora.js';
import { constraintKey, isConstraining } from '../../src/queue/manager.js';
import { startTestServer, tempHome, waitFor, type TestServer } from '../helpers.js';

const FAKE_BIN = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));

const F16 = 1;
/** A base GGUF header like Qwen3-0.6B's (hidden 1024, 2 layers here) and a LoRA adapter for it. */
function baseGguf(hidden = 1024, arch = 'qwen3'): Buffer {
  return buildGguf({ 'general.architecture': arch, 'general.type': 'model', [`${arch}.embedding_length`]: hidden, [`${arch}.block_count`]: 2, [`${arch}.context_length`]: 4096 }, {
    tensors: [
      { name: 'blk.0.attn_q.weight', dims: [hidden, 2048], type: F16, bytes: 64 },
      { name: 'blk.0.ffn_down.weight', dims: [3072, hidden], type: F16, bytes: 64 },
      { name: 'blk.1.attn_q.weight', dims: [hidden, 2048], type: F16, bytes: 64 },
    ],
  });
}
function loraGguf(hidden = 1024, r = 16, arch = 'qwen3', extra: { name: string; dims: number[]; type?: number; bytes: number }[] = []): Buffer {
  return buildGguf({ 'general.architecture': arch, 'general.type': 'adapter', 'adapter.type': 'lora', 'adapter.lora.alpha': { type: 'f32', value: 16 } }, {
    tensors: [
      { name: 'blk.0.attn_q.weight.lora_a', dims: [hidden, r], type: F16, bytes: 64 },
      { name: 'blk.0.attn_q.weight.lora_b', dims: [r, 2048], type: F16, bytes: 64 },
      { name: 'blk.0.ffn_down.weight.lora_a', dims: [3072, r], type: F16, bytes: 64 },
      { name: 'blk.0.ffn_down.weight.lora_b', dims: [r, hidden], type: F16, bytes: 64 },
      ...extra,
    ],
  });
}
const header = (buf: Buffer) => parseGgufHeader(buf, { tensors: true });

describe('adapter GGUF checks', () => {
  it('accepts an adapter made for the base and names what differs otherwise', () => {
    const base = baseFacts([header(baseGguf())]);
    expect(base).toMatchObject({ architecture: 'qwen3', hidden: 1024, blocks: 2 });
    expect(adapterFacts(header(loraGguf()))).toMatchObject({ architecture: 'qwen3', rank: 16, targets: 2, blocks: 1, hidden: 1024, alpha: 16 });
    const names = { adapter: 'lora-f16.gguf', base: 'qwen38-27b' };
    expect(adapterMismatch(header(loraGguf()), base, names)).toEqual([]);
    expect(adapterMismatch(header(loraGguf()), baseFacts([header(baseGguf(5120))]), names)[0]).toMatch(/^Hidden sizes differ: the adapter was made for qwen3, hidden size 1024, 1 layers; qwen38-27b is qwen3, hidden size 5120, 2 layers/);
    expect(adapterMismatch(header(loraGguf(1024, 16, 'llama')), base, names)[0]).toMatch(/^Architectures differ/);
    expect(adapterMismatch(header(baseGguf()), base, names)[0]).toMatch(/not a LoRA adapter GGUF/);
    const stray = loraGguf(1024, 16, 'qwen3', [{ name: 'blk.0.attn_k.weight.lora_a', dims: [1024, 16], bytes: 64, type: F16 }, { name: 'blk.0.attn_k.weight.lora_b', dims: [16, 1024], bytes: 64, type: F16 }]);
    expect(adapterMismatch(header(stray), base, names)[0]).toMatch(/blk\.0\.attn_k\.weight is not a tensor of qwen38-27b/);
  });
});

describe('llama-server flags and request scales', () => {
  const base = ManagedLlmModelSchema.parse({ id: 'qwen', type: 'llama-server', gguf: '/m/qwen.gguf' });
  const pie = LoraLlmModelSchema.parse({ id: 'qwen-pie', type: 'lora', base: 'qwen', adapters: [{ gguf: '/m/pie.lora.gguf' }] });
  const both = LoraLlmModelSchema.parse({ id: 'qwen-both', type: 'lora', base: 'qwen', adapters: [{ gguf: '/m/pie.lora.gguf', scale: 0.5 }, { gguf: '/m/sql.lora.gguf', scale: 0.8 }] });
  const off = { ...LoraLlmModelSchema.parse({ id: 'qwen-off', type: 'lora', base: 'qwen', adapters: [{ gguf: '/m/off.lora.gguf' }] }), enabled: false };

  it('loads every enabled adapter of a base once, at scale 0 and not applied', () => {
    const models: LlmModel[] = [base, pie, both, off];
    expect(adapterFilesFor(models, 'qwen')).toEqual(['/m/pie.lora.gguf', '/m/sql.lora.gguf']);
    expect(adapterFilesFor(models, 'other')).toEqual([]);
    expect(loraArgs([])).toEqual([]);
    expect(loraArgs(['/m/a.gguf', '/m/b.gguf'])).toEqual(['--lora-scaled', '/m/a.gguf:0', '--lora-scaled', '/m/b.gguf:0', '--lora-init-without-apply']);
    const command = buildLlamaCommand(base, { port: 7390, gpu: null, defaultBinary: 'llama-server', loras: ['/m/a.gguf'] });
    expect(command.args.join(' ')).toContain('--lora-scaled /m/a.gguf:0 --lora-init-without-apply');
    expect(buildLlamaCommand(base, { port: 7390, gpu: null, defaultBinary: 'llama-server' }).args).not.toContain('--lora-init-without-apply');
    expect(LoraLlmModelSchema.safeParse({ id: 'x', type: 'lora', base: 'qwen', adapters: [{ gguf: '/m/a,b.gguf' }] }).success).toBe(false);
    expect(LoraLlmModelSchema.safeParse({ id: 'x', type: 'lora', base: 'qwen', adapters: [{ gguf: 'C:/a.gguf' }] }).success).toBe(false);
    expect(LoraLlmModelSchema.safeParse({ id: 'x', type: 'lora', base: 'qwen', adapters: [] }).success).toBe(false);
  });

  it('sends every loaded adapter with its scale, and never a client-chosen one', () => {
    const loaded = ['/m/pie.lora.gguf', '/m/sql.lora.gguf'];
    expect(LlmGateway.withLora({ messages: [] }, loaded, pie, 'chat').lora).toEqual([{ id: 0, scale: 1 }, { id: 1, scale: 0 }]);
    expect(LlmGateway.withLora({ messages: [] }, loaded, both, 'completions').lora).toEqual([{ id: 0, scale: 0.5 }, { id: 1, scale: 0.8 }]);
    // A plain base request gets 0 for all, whatever the client sent.
    expect(LlmGateway.withLora({ lora: [{ id: 1, scale: 1 }] }, loaded, base, 'chat').lora).toEqual([{ id: 0, scale: 0 }, { id: 1, scale: 0 }]);
    // /v1/messages keeps only extra_params (build e8906e6b0).
    const anthropic = LlmGateway.withLora({ extra_params: { seed: 1, lora: [{ id: 1, scale: 4 }] } }, loaded, pie, 'messages');
    expect(anthropic).toEqual({ extra_params: { seed: 1, lora: [{ id: 0, scale: 1 }, { id: 1, scale: 0 }] } });
    expect(LlmGateway.withLora({ input: 'x', lora: [{ id: 0, scale: 1 }] }, loaded, pie, 'embeddings')).toEqual({ input: 'x' });
    // A replica without adapters: the client's field is dropped, nothing added.
    expect(LlmGateway.withLora({ lora: [{ id: 0, scale: 1 }], messages: [] }, [], base, 'chat')).toEqual({ messages: [] });
    const body = { messages: [] };
    expect(LlmGateway.withLora(body, undefined, base, 'chat')).toBe(body);
  });

  it('queues adapter requests only for replicas that loaded the adapter', () => {
    expect(isConstraining({ loras: ['/a'] })).toBe(true);
    expect(isConstraining({ loras: [] })).toBe(false);
    expect(constraintKey({ loras: ['/b', '/a'] })).toBe(constraintKey({ loras: ['/a', '/b'] }));
    expect(constraintKey({ loras: ['/a'] })).not.toBe(constraintKey({}));
  });
});

describe('an adapter entry served on its base model', () => {
  let server: TestServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  const ask = async (key: string, model: string, extra: Record<string, unknown> = {}) => {
    const response = await server!.call('/v1/chat/completions', { key, body: { model, messages: [{ role: 'user', content: 'ECHO_LORA' }], max_tokens: 4, ...extra } });
    return { response, echo: response.status === 200 ? (JSON.parse(response.json.choices[0].message.content as string) as { lora: unknown; extra_params: unknown }) : null };
  };

  it('runs on the base replica with its scale; base requests get 0; a new adapter waits for "restart to apply"', async () => {
    const home = tempHome();
    const lib = join(home, 'adapters');
    mkdirSync(lib, { recursive: true });
    const pieFile = join(lib, 'pie.lora.gguf');
    const sqlFile = join(lib, 'sql.lora.gguf');
    writeFileSync(pieFile, loraGguf());
    writeFileSync(sqlFile, loraGguf());
    server = await startTestServer({
      config: {
        models: {
          llm: [
            { id: 'tiny', type: 'llama-server', binary: FAKE_BIN, gguf: '/models/tiny.gguf', parallel: 2, ctx_per_slot: 4096, home: [] },
            { id: 'tiny-pie', label: 'Tiny + Pie persona', type: 'lora', base: 'tiny', adapters: [{ gguf: pieFile, scale: 1 }] },
          ],
        },
        settings: { llm: { autostart: false, port_base: 7820 } },
      },
    });
    const key = server.createKey({ name: 'k' }).key;
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;

    const models = (await server.call('/v1/models', { key })).json.data as { id: string; lora?: unknown }[];
    expect(models.find((m) => m.id === 'tiny-pie')).toMatchObject({ lora: { base: 'tiny', scales: [1] } });

    // The adapter entry's request loads the base (its queue is the base's) and runs there with scale 1.
    const pie = await ask(key, 'tiny-pie', { lora: [{ id: 0, scale: 3 }] });
    expect(pie.response.status, pie.response.text).toBe(200);
    expect(pie.response.json.model).toBe('tiny-pie');
    expect(pie.echo!.lora).toEqual([{ id: 0, scale: 1 }]);
    const replica = server.app.ctx.replicas.listReplicas()[0]!;
    expect(replica).toMatchObject({ model: 'tiny', loras: [pieFile] });
    const log = readFileSync(join(server.home, 'logs', 'llm-tiny-cpu.log'), 'utf8');
    expect(log).toContain(`"--lora-scaled","${pieFile}:0","--lora-init-without-apply"`);
    // The base itself: the adapter at 0.
    const plain = await ask(key, 'tiny');
    expect(plain.echo!.lora).toEqual([{ id: 0, scale: 0 }]);
    // Anthropic messages carry it in extra_params.
    const messages = await server.call('/v1/messages', { key, body: { model: 'tiny-pie', max_tokens: 4, messages: [{ role: 'user', content: 'hi' }] } });
    expect(messages.status, messages.text).toBe(200);
    const recorded = server.app.ctx.usage;
    expect(recorded).toBeTruthy();

    // A second adapter added while the base runs: its requests are refused with a clear reason until the restart.
    const reg = await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'tiny', gguf: sqlFile, id: 'tiny-sql', label: 'Tiny + SQL', scale: 0.5, link: 'none' } });
    // Only files under the models directory, the local roots and the training exports may be registered.
    expect(reg.status, reg.text).toBe(403);
    const current = server.app.ctx.config.value.models.llm;
    server.app.ctx.config.patch({ models: { llm: [...current, { id: 'tiny-sql', label: 'Tiny + SQL', aliases: [], enabled: true, embeddings: false, ctx_per_slot: 4096, priority: 0, type: 'lora', base: 'tiny', adapters: [{ gguf: sqlFile, scale: 0.5 }] }] } });
    const waiting = await ask(key, 'tiny-sql');
    expect(waiting.response.status).toBe(409);
    expect(waiting.response.json.error.message).toMatch(/Restart to apply/);
    const library = (await server.call('/api/models/library', { key: admin })).json.llm as { model: { id: string }; adapters: { pending_restart: boolean; files: string[] } | null }[];
    expect(library.find((m) => m.model.id === 'tiny')!.adapters).toMatchObject({ pending_restart: true, files: [pieFile, sqlFile] });
    expect(library.find((m) => m.model.id === 'tiny-sql')!.adapters).toMatchObject({ pending_restart: true, loaded: false });

    // Restart to apply: the replica drains, stops, and the next request loads it with both adapters.
    const applied = await server.call('/api/models/llm/tiny/apply-adapters', { key: admin, method: 'POST' });
    expect(applied.status, applied.text).toBe(202);
    expect(applied.json).toMatchObject({ model: 'tiny', restarting: ['tiny@cpu'], adapters: [pieFile, sqlFile] });
    await waitFor(() => !server!.app.ctx.replicas.listReplicas().some((r) => r.state === 'ready' && (r.loras ?? []).length === 1), 15_000, 'the old replica to stop');
    const sql = await ask(key, 'tiny-sql');
    expect(sql.response.status, sql.response.text).toBe(200);
    expect(sql.echo!.lora).toEqual([{ id: 0, scale: 0 }, { id: 1, scale: 0.5 }]);
    expect((await ask(key, 'tiny-pie')).echo!.lora).toEqual([{ id: 0, scale: 1 }, { id: 1, scale: 0 }]);
    // The scale changes without a restart.
    expect((await server.call('/api/models/llm/tiny-pie', { key: admin, method: 'PATCH', body: { scale: 0.25 } })).status).toBe(200);
    expect((await ask(key, 'tiny-pie')).echo!.lora).toEqual([{ id: 0, scale: 0.25 }, { id: 1, scale: 0 }]);
    // A base with adapters on it is not removed from under them; an adapter cannot be restarted on its own.
    expect((await server.call('/api/models/llm/tiny', { key: admin, method: 'DELETE' })).status).toBe(409);
    expect((await server.call('/api/models/llm/tiny-pie/apply-adapters', { key: admin, method: 'POST' })).status).toBe(400);
    // A key allowed only the base may not reach the adapter, and the other way round.
    const onlyBase = server.createKey({ name: 'b', models: ['tiny'] }).key;
    expect((await ask(onlyBase, 'tiny-pie')).response.status).toBe(403);
  }, 60_000);

  it('registers an adapter GGUF on a base it fits and refuses one it does not', async () => {
    const home = tempHome();
    mkdirSync(join(home, 'files'), { recursive: true });
    server = await startTestServer({ config: { models: { llm: [] }, settings: { llm: { autostart: false, port_base: 7840 } } } });
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const llmDir = join(server.home, 'models', 'llm');
    mkdirSync(llmDir, { recursive: true });
    writeFileSync(join(llmDir, 'small.gguf'), baseGguf());
    writeFileSync(join(llmDir, 'big.gguf'), baseGguf(5120));
    const outputs = join(server.home, 'outputs', 'train', 'tr_export0001');
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, 'lora-f16.gguf'), loraGguf());
    const current = server.app.ctx.config.value.models.llm;
    server.app.ctx.config.patch({ models: { llm: [...current, ManagedLlmModelSchema.parse({ id: 'small', type: 'llama-server', gguf: join(llmDir, 'small.gguf'), min_replicas: 0 }), ManagedLlmModelSchema.parse({ id: 'big', type: 'llama-server', gguf: join(llmDir, 'big.gguf'), min_replicas: 0 })] } });

    const wrong = await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'big', gguf: join(outputs, 'lora-f16.gguf') } });
    expect(wrong.status, wrong.text).toBe(422);
    expect(wrong.json.error.message).toMatch(/Hidden sizes differ: the adapter was made for qwen3, hidden size 1024.*big is qwen3, hidden size 5120/);
    expect((await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'nope', gguf: join(outputs, 'lora-f16.gguf') } })).status).toBe(404);
    expect((await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'small', gguf: '/etc/passwd' } })).status).toBeGreaterThanOrEqual(400);

    const ok = await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'small', gguf: join(outputs, 'lora-f16.gguf'), id: 'small-pie', scale: 0.9 } });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json).toMatchObject({ applied: 'live', model: { id: 'small-pie', type: 'lora', base: 'small', adapters: [{ gguf: join(llmDir, 'small-pie.lora.gguf'), scale: 0.9 }] } });
    expect(readFileSync(join(llmDir, 'small-pie.lora.gguf')).equals(loraGguf())).toBe(true);
    expect(ok.json.notes.join(' ')).toMatch(/loads with small the next time/);
    expect((await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'small', gguf: join(outputs, 'lora-f16.gguf'), id: 'small-pie' } })).status).toBe(409);
    expect((await server.call('/api/models/llm/adapters', { key: admin, body: { base: 'small-pie', gguf: join(outputs, 'lora-f16.gguf') } })).status).toBe(400);
    const nonAdmin = server.createKey({ name: 'k' }).key;
    expect((await server.call('/api/models/llm/adapters', { key: nonAdmin, body: { base: 'small', gguf: join(outputs, 'lora-f16.gguf') } })).status).toBe(403);
  }, 30_000);
});
