import { ManagedLlmModelSchema } from '@moonpie/shared';
import { describe, expect, it } from 'vitest';
import { buildLlamaCommand, contextArgs, ctxTotal, maxRequestCtx } from '../../src/llm/command.js';
import { upstreamError } from '../../src/llm/dialects.js';
import { LlmGateway } from '../../src/llm/gateway.js';
import { SwarmTracker, parseSwarmHeaders, swarmConfig } from '../../src/llm/swarm.js';

const model = (extra: Record<string, unknown> = {}) =>
  ManagedLlmModelSchema.parse({ id: 'q', type: 'llama-server', gguf: '/m.gguf', parallel: 4, ctx_per_slot: 32768, ...extra });

describe('context memory flags', () => {
  it('defaults: f16 KV, split caches, a 16 GiB host-RAM prompt cache (the measured choice on V100s)', () => {
    const args = buildLlamaCommand(model(), { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args;
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after('-c')).toBe('131072');
    expect(after('-ctk')).toBe('f16');
    expect(after('-ctv')).toBe('f16');
    expect(after('-fa')).toBe('auto');
    expect(args).toContain('--no-kv-unified');
    const q8 = buildLlamaCommand(model({ kv_cache_type: 'q8_0', kv_unified: true }), { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args;
    expect(q8[q8.indexOf('-fa') + 1]).toBe('on');
    expect(q8).toContain('--kv-unified');
    expect(after('--cache-ram')).toBe('16384');
    expect(args).not.toContain('-ctkd');
  });

  it('gives a draft / MTP model the same KV type, and honours ctx_total and the owner\'s extra_args', () => {
    const m = model({ draft: { model: '/mtp.gguf', spec_type: 'draft-mtp' }, ctx_total: 200000, kv_cache_type: 'f16', kv_unified: false, cache_ram_mb: 0, extra_args: ['-fa', 'off'] });
    const args = buildLlamaCommand(m, { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args;
    expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', '200000']);
    expect(args.slice(args.indexOf('-ctkd'), args.indexOf('-ctkd') + 4)).toEqual(['-ctkd', 'f16', '-ctvd', 'f16']);
    expect(args).toContain('--no-kv-unified');
    expect(args.filter((arg) => arg === '-fa')).toHaveLength(1);
    expect(args.slice(-2)).toEqual(['-fa', 'off']);
    expect(args[args.indexOf('--cache-ram') + 1]).toBe('0');
  });

  it('cache_reuse and a physical batch for long prompts (OPT-08): --cache-reuse when set, -ub through extra_args', () => {
    const args = buildLlamaCommand(model({ cache_reuse: 256, extra_args: ['-ub', '2048'] }), { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args;
    expect(args[args.indexOf('--cache-reuse') + 1]).toBe('256');
    expect(args[args.indexOf('-ub') + 1]).toBe('2048');
    expect(buildLlamaCommand(model(), { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args).not.toContain('--cache-reuse');
    // The owner's own flag wins.
    const own = buildLlamaCommand(model({ cache_reuse: 256, extra_args: ['--cache-reuse', '512'] }), { port: 1, gpu: 0, defaultBinary: 'llama-server' }).args;
    expect(own.filter((arg) => arg === '--cache-reuse')).toHaveLength(1);
    expect(own[own.indexOf('--cache-reuse') + 1]).toBe('512');
  });

  it('an older config without the new fields keeps llama-server\'s defaults where it had none', () => {
    expect(contextArgs({ ctx_per_slot: 4096, parallel: 2 })).toEqual(['-ctk', 'f16', '-ctv', 'f16', '-fa', 'auto', '--no-kv-unified']);
  });

  it('computes the context one request may use', () => {
    expect(ctxTotal(model())).toBe(131072);
    expect(maxRequestCtx(model())).toBe(32768);
    expect(maxRequestCtx(model({ kv_unified: true }))).toBe(131072);
    expect(maxRequestCtx(model({ kv_unified: true, ctx_total: 400000, native_ctx: 262144 }))).toBe(262144);
  });
});

describe('context length', () => {
  const long = model({ id: 'q-long', parallel: 1, ctx_per_slot: 131072 });
  const gateway = new LlmGateway({ config: { value: {} }, models: { get: (id: string) => (id === 'q-long' ? long : undefined) } } as never);
  it('refuses a request that clearly cannot fit, with context_length_exceeded', () => {
    const small = model({ kv_unified: false, ctx_per_slot: 1024, parallel: 1 });
    expect(() => gateway.checkContext(small, { messages: [{ role: 'user', content: 'x'.repeat(4096 * 2) }] })).toThrow(/at most 1024 tokens/);
    try {
      gateway.checkContext(small, { messages: [{ role: 'user', content: 'x'.repeat(4096 * 2) }] });
    } catch (error) {
      expect(error).toMatchObject({ status: 400, code: 'context_length_exceeded' });
    }
    // Inline images do not count as text.
    expect(() => gateway.checkContext(small, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(100000)}` } }, { type: 'text', text: 'hi' }] }] })).not.toThrow();
    expect(() => gateway.checkContext(small, { messages: [{ role: 'user', content: 'short' }] })).not.toThrow();
  });

  it('sends a request that is too long for a slot to the long-context model, when there is one and the caller may use it', () => {
    const normal = model({ long_context_model: 'q-long' });
    const body = { messages: [{ role: 'user', content: 'y'.repeat(4 * 50_000) }] };
    expect(gateway.checkContext(normal, body).id).toBe('q-long');
    expect(() => gateway.checkContext(normal, body, () => false)).toThrow(/at most 32768/);
    expect(() => gateway.checkContext(normal, { messages: [{ role: 'user', content: 'y'.repeat(4 * 200_000) }] })).toThrow(/context/);
    expect(gateway.checkContext(normal, { messages: [{ role: 'user', content: 'short' }] }).id).toBe('q');
  });

  it('maps llama-server\'s own refusal to the same code', () => {
    const error = upstreamError(400, JSON.stringify({ error: { message: 'the request exceeds the available context size, try increasing it' } }));
    expect(error).toMatchObject({ status: 400, code: 'context_length_exceeded' });
    // A unified cache outgrown by the busy slots is a retryable 503, not the client's fault.
    expect(upstreamError(500, JSON.stringify({ error: { code: 500, message: 'Context size has been exceeded.' } }))).toMatchObject({ status: 503, code: 'model_unavailable', retryAfterS: 5 });
  });
});

describe('swarm tracker', () => {
  it('parses the headers', () => {
    expect(parseSwarmHeaders(undefined, '4')).toBeNull();
    expect(parseSwarmHeaders('job-1', '8')).toEqual({ id: 'job-1', size: 8 });
    expect(parseSwarmHeaders('job-1', undefined)).toEqual({ id: 'job-1', size: null });
    expect(parseSwarmHeaders('bad id!', '2')).toHaveProperty('error');
    expect(parseSwarmHeaders('ok', '0')).toHaveProperty('error');
  });

  it('adds up the sessions of live swarms, caps them per key, and forgets quiet swarms', () => {
    let config: unknown = { swarm: { max_sessions_per_key: 10, per_key: { vip: 40 }, idle_s: 30 } };
    const tracker = new SwarmTracker(() => config);
    const changes: string[] = [];
    tracker.on('change', (model) => changes.push(model));
    const a = tracker.begin({ id: 's1', size: 8 }, { model: 'm', subject: 'key:k1', keyId: 'k1', userId: null });
    expect(tracker.demand('m')).toEqual({ sessions: 8, gpus: null });
    // A second swarm of the same key only gets what is left of the key's cap.
    tracker.begin({ id: 's2', size: 8 }, { model: 'm', subject: 'key:k1', keyId: 'k1', userId: null });
    expect(tracker.demand('m')?.sessions).toBe(10);
    tracker.begin({ id: 's1', size: 32 }, { model: 'm', subject: 'key:vip', keyId: 'vip', userId: null });
    expect(tracker.demand('m')?.sessions).toBe(42);
    expect(changes.length).toBeGreaterThan(0);
    tracker.started(a);
    tracker.finish(a, { promptTokens: 100, outputTokens: 20 }, true);
    const b = 'key:k1:s2';
    tracker.finish(b, { promptTokens: 0, outputTokens: 0 }, false);
    tracker.finish('key:vip:s1', { promptTokens: 0, outputTokens: 0 }, false);
    const listed = tracker.list({ subject: 'key:k1' });
    expect(listed.map((entry) => entry.swarm)).toEqual(['s1', 's2']);
    expect(listed[0]).toMatchObject({ size: 8, requests: 1, output_tokens: 20, active: 0, running: 0, replicas_wanted: 2 });
    expect(listed[1]).toMatchObject({ size: 2 });
    // Quiet for longer than idle_s: gone.
    tracker.sweep(Math.floor(Date.now() / 1000) + 31);
    expect(tracker.demand('m')).toBeUndefined();
    config = { swarm: { enabled: false } };
    expect(tracker.begin({ id: 's3', size: 4 }, { model: 'm', subject: 'key:k1', keyId: 'k1', userId: null })).toBeNull();
    tracker.stop();
  });

  it('has sensible defaults', () => {
    expect(swarmConfig({})).toEqual({ enabled: true, gpus: null, max_sessions_per_key: 16, per_key: {}, idle_s: 90 });
  });
});
