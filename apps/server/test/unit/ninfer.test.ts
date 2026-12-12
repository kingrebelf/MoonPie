import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManagedLlmModelSchema, ninferProblems, type ManagedLlmModel } from '@moonpie/shared';
import { buildNinferCommand, ninferToml, safeNinferExtraArgs } from '../../src/llm/ninfer.js';

function model(extra: Record<string, unknown> = {}): ManagedLlmModel {
  return ManagedLlmModelSchema.parse({
    id: 'qwen4-ninfer', type: 'llama-server', engine: 'ninfer', gguf: '/ssd/llm/qwen4_35b_a3b.ninfer', home: [1], parallel: 4, ctx_per_slot: 262144, ...extra,
  });
}

/** The TOML as `section.key` → raw value text, enough to check what Moon-Pie writes. */
function parse(toml: string): Record<string, string> {
  const out: Record<string, string> = {};
  let section = '';
  for (const line of toml.split('\n')) {
    const header = /^\[(.+)\]$/.exec(line);
    if (header) section = header[1]!;
    const pair = /^([a-z_]+) = (.+)$/.exec(line);
    if (pair) out[`${section}.${pair[1]}`] = pair[2]!;
  }
  return out;
}

describe('NInfer engine', () => {
  it('maps parallel to max_concurrency and ctx_per_slot to the per-request max_context', () => {
    const toml = parse(ninferToml(model({ ninfer: { spec: 'dflash2', draft_tokens: 7 } }), { port: 7301, apiKey: 'k3y' }));
    expect(toml).toMatchObject({
      'model.path': '"/ssd/llm/qwen4_35b_a3b.ninfer"',
      'model.vision': 'false',
      'engine.device': '0',
      'engine.max_context': '262144',
      'engine.max_concurrency': '4',
      'engine.kv_dtype': '"fp8"',
      'engine.context_capacity': '"auto"',
      'engine.memory_headroom': '"512MiB"',
      'context_cache.prefix_reuse': 'true',
      'context_cache.host_capacity': '"0MiB"',
      'speculative.backend': '"dflash2"',
      'speculative.draft_tokens': '7',
      'server.host': '"127.0.0.1"',
      'server.port': '7301',
      'server.model_id': '"qwen4-ninfer"',
      'server.api_key': '"k3y"',
      'server.cors': 'false',
    });
  });

  it('caps max_context at the native context and leaves speculation to NInfer when unset', () => {
    const toml = parse(ninferToml(model({ native_ctx: 131072, ninfer: { draft_tokens: 5, lookup_ngram: 5 } }), { port: 1, apiKey: 'x' }));
    expect(toml['engine.max_context']).toBe('131072');
    expect(toml['speculative.backend']).toBeUndefined();
    // Draft tokens without a backend would be an error in NInfer: left out.
    expect(toml['speculative.draft_tokens']).toBeUndefined();
    expect(toml['speculative.lookup_ngram']).toBe('5');
  });

  it('escapes strings, so a path cannot add TOML keys', () => {
    const toml = ninferToml(model({ gguf: '/odd"\n[server]\nhost = "0.0.0.0".ninfer' }), { port: 1, apiKey: 'x' });
    expect(parse(toml)['server.host']).toBe('"127.0.0.1"');
    expect(toml.match(/^host = /gm)).toHaveLength(1);
  });

  it('writes the key only to a 0600 file and keeps reserved flags out of extra_args', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'ninfer-')), 'ninfer');
    const command = buildNinferCommand(model({ extra_args: ['--port', '9', '--api-key=x', '--host', '0.0.0.0', '--preserve-thinking', '--stats', '--config', '/tmp/evil.toml'] }), {
      port: 7302, gpu: 2, apiKey: 'secret-key', defaultBinary: 'ninfer-serve', configDir: dir, replicaId: 'qwen4-ninfer@gpu2',
    });
    expect(command.cmd).toBe('ninfer-serve');
    expect(command.args).toEqual(['--config', join(dir, 'qwen4-ninfer-gpu2.toml'), '--preserve-thinking', '--stats']);
    expect(command.args.join(' ')).not.toContain('secret-key');
    expect(command.env).toEqual({ CUDA_VISIBLE_DEVICES: '2' });
    expect(statSync(command.configFile).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(command.configFile, 'utf8')).toContain('api_key = "secret-key"');
    expect(safeNinferExtraArgs(['--model-id', 'other', '--device=3', '--cors', 'true', '-v'])).toEqual(['-v']);
  });

  it('says what an entry asks for that NInfer cannot do', () => {
    expect(ninferProblems(model())).toEqual([]);
    expect(ninferProblems({ ...model(), engine: 'llama.cpp', gguf: 'x.gguf', home: [] })).toEqual([]);
    const bad = ManagedLlmModelSchema.parse({
      id: 'bad', type: 'llama-server', engine: 'ninfer', gguf: '/m/model.gguf', home: [], split_gpus: true, embeddings: true,
      mmproj: '/m/mmproj.gguf', offload: { enabled: true }, draft: { model: '/m/d.gguf', spec_type: 'draft-mtp' },
    });
    const problems = ninferProblems(bad, 1);
    expect(problems).toHaveLength(8);
    expect(problems.join('\n')).toMatch(/\.ninfer/);
    expect(problems.join('\n')).toMatch(/LoRA/);
  });

  it('keeps llama.cpp the default engine', () => {
    expect(ManagedLlmModelSchema.parse({ id: 'm', type: 'llama-server', gguf: '/m.gguf' }).engine).toBe('llama.cpp');
  });
});

describe('a 1M-context entry', () => {
  it('writes one chat of 1,048,576 tokens with the k8v4 cache and no vision', () => {
    const toml = parse(ninferToml(model({ parallel: 1, ctx_per_slot: 1048576, ninfer: { spec: 'dflash2', draft_tokens: 7, kv_dtype: 'k8v4' } }), { port: 7302, apiKey: 'k' }));
    expect(toml).toMatchObject({ 'engine.max_context': '1048576', 'engine.max_concurrency': '1', 'engine.kv_dtype': '"k8v4"', 'model.vision': 'false' });
  });

  it('may wait longer for its replica than other models', async () => {
    const { upstreamIdleSeconds } = await import('../../src/llm/gateway.js');
    expect(upstreamIdleSeconds(model({ id: 'qwen4-1m', upstream_idle_timeout_s: 3600 }), 600)).toBe(3600);
    expect(upstreamIdleSeconds(model(), 600)).toBe(600);
    expect(upstreamIdleSeconds(undefined, 600)).toBe(600);
  });
});

describe('requests to an NInfer model', () => {
  it('bring top_k within NInfer\'s limit, and leave llama.cpp requests alone', async () => {
    const { prepareBody } = await import('../../src/llm/dialects.js');
    expect(prepareBody('chat', { top_k: 40 }, 'm', undefined, 'ninfer').body.top_k).toBe(20);
    expect(prepareBody('chat', { top_k: -1 }, 'm', undefined, 'ninfer').body.top_k).toBe(0);
    expect(prepareBody('chat', { top_k: 7 }, 'm', undefined, 'ninfer').body.top_k).toBe(7);
    expect(prepareBody('chat', { top_k: 40 }, 'm').body.top_k).toBe(40);
  });
});

describe('pictures', () => {
  it('count an NInfer model with its vision encoder as able to see, like a llama.cpp model with mmproj', async () => {
    const { llmSeesPictures } = await import('@moonpie/shared');
    expect(llmSeesPictures(model({ ninfer: { vision: true } }))).toBe(true);
    expect(llmSeesPictures(model())).toBe(false);
    expect(llmSeesPictures(ManagedLlmModelSchema.parse({ id: 'g', type: 'llama-server', gguf: '/g.gguf', mmproj: '/p.gguf' }))).toBe(true);
    expect(llmSeesPictures(ManagedLlmModelSchema.parse({ id: 'g', type: 'llama-server', gguf: '/g.gguf' }))).toBe(false);
    expect(llmSeesPictures({ type: 'external', vision: true })).toBe(true);
  });
});
