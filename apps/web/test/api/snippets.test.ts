import { describe, expect, it } from 'vitest';
import { GENERATOR_ENDPOINTS, connectSnippets, endpointCurl, handoffMarkdown, isLoopbackHost, isWildcardHost } from '../../src/api/snippets';
import type { HandoffKey, HandoffModel } from '../../src/api/snippets';
import { ROUTES, SCOPES } from '../../src/api/types';

const KEY_LIKE = [/mp_[a-z0-9]{8}_[A-Za-z0-9]{16,}/, /strata_[A-Za-z0-9]{8,}/];
const origin = 'https://api.example.com';
const model = 'qwen3.8-27b';
const SECRET = 'mp_abcdefgh_0123456789abcdefghijABCDEFGHIJ0123456789';

const MODELS: HandoffModel[] = [
  { id: 'qwen3.8-27b', label: 'Qwen3.8 27B', context_length: 16_384, aliases: ['qwen3.8-flash-next'], vision: false },
  { id: 'qwen3.8-27b-uncensored', label: 'Qwen3.8 27B Uncensored', context_length: 16_384, aliases: [], vision: true },
];
const KEY: HandoffKey = {
  name: 'Build machine', prefix: 'mp_abcdefgh', scopes: ['llm', 'images'], models: [], rpm: 2, tpm: 0, max_concurrent: 4, monthly_token_quota: 300_000_000, daily_job_quota: 0,
  priority: 'standard', ip_allow: ['192.168.1.0/24'], expires_at: 1_800_000_000,
};

describe('connectSnippets', () => {
  const snippets = connectSnippets({ origin: `${origin}/`, model });

  it('covers every client', () => {
    expect(snippets.map((s) => s.id)).toEqual(['curl', 'openai-python', 'openai-js', 'anthropic-python', 'anthropic-js', 'claude-code', 'env', 'generators']);
  });

  it('puts the given base URL in every snippet and the model in every chat snippet', () => {
    for (const s of snippets) {
      expect(s.code, s.id).toContain(origin);
      expect(s.code, s.id).not.toContain(`${origin}//`);
      if (s.id !== 'generators') expect(s.code, s.id).toContain(model);
    }
  });

  it('uses whatever base URL it is given, loopback or public', () => {
    const local = connectSnippets({ origin: 'http://127.0.0.1:7813', model });
    for (const s of local) expect(s.code, s.id).toContain('http://127.0.0.1:7813');
    expect(JSON.stringify(local)).not.toContain('example.com');
  });

  it('reads the key from the environment and never contains one', () => {
    for (const s of snippets) {
      expect(s.code, s.id).toContain('MOONPIE_API_KEY');
      for (const re of KEY_LIKE) expect(s.code, s.id).not.toMatch(re);
    }
  });

  it('uses /v1 as the OpenAI base and the bare origin as the Anthropic base', () => {
    const by = (id: string) => snippets.find((s) => s.id === id)?.code ?? '';
    expect(by('openai-js')).toContain(`baseURL: '${origin}/v1'`);
    expect(by('openai-python')).toContain(`base_url="${origin}/v1"`);
    expect(by('anthropic-js')).toContain(`baseURL: '${origin}'`);
    expect(by('anthropic-python')).toContain(`base_url="${origin}"`);
    expect(by('claude-code')).toContain(`ANTHROPIC_BASE_URL="${origin}"`);
    expect(by('claude-code')).toContain('ANTHROPIC_AUTH_TOKEN="$MOONPIE_API_KEY"');
    expect(by('env')).toContain(`OPENAI_BASE_URL="${origin}/v1"`);
    expect(by('curl')).toContain(`${origin}${ROUTES.chatCompletions}`);
  });

  it('inserts the key only when asked to', () => {
    const withKey = connectSnippets({ origin, model, keyPlaceholder: SECRET });
    expect(withKey.find((s) => s.id === 'curl')?.code).toContain(`export MOONPIE_API_KEY="${SECRET}"`);
    // code that reads the environment still does
    expect(withKey.find((s) => s.id === 'openai-python')?.code).not.toContain(SECRET);
  });

  it('walks a generator job from create to result', () => {
    const g = snippets.find((s) => s.id === 'generators')?.code ?? '';
    expect(g).toContain(`${origin}${ROUTES.imageGenerations}`);
    expect(g).toContain(`${origin}/v1/jobs/$JOB/result`);
    expect(g).toMatch(/succeeded\|failed\|cancelled/);
  });
});

describe('generator endpoints', () => {
  it('names real routes and real scopes', () => {
    const routes = Object.values(ROUTES) as string[];
    for (const e of GENERATOR_ENDPOINTS) {
      expect(routes, e.path).toContain(e.path);
      if (e.scope !== null) expect(SCOPES as readonly string[], e.id).toContain(e.scope);
    }
    expect(GENERATOR_ENDPOINTS.map((e) => e.path)).toEqual(['/v1/images/generations', '/v1/images/cutout', '/v1/assets', '/v1/sounds', '/v1/videos', '/v1/audio/speech', '/v1/jobs']);
  });

  it('writes a curl call with the base URL and a JSON body that parses', () => {
    for (const e of GENERATOR_ENDPOINTS) {
      const curl = endpointCurl(e, 'http://127.0.0.1:7721/');
      expect(curl, e.id).toContain(`http://127.0.0.1:7721${e.path}`);
      expect(curl, e.id).toContain('Authorization: Bearer $MOONPIE_API_KEY');
      const body = /-d '(.*)'/.exec(curl)?.[1];
      if (e.example === null) expect(body).toBeUndefined();
      else expect(JSON.parse(body ?? '')).toEqual(e.example);
    }
  });
});

describe('addresses', () => {
  it('tells loopback and wildcard hosts apart from the rest', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', 'app.localhost']) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ['192.168.1.20', '10.0.0.4', 'api.example.com', '0.0.0.0']) expect(isLoopbackHost(h), h).toBe(false);
    for (const h of ['0.0.0.0', '::', '[::]']) expect(isWildcardHost(h), h).toBe(true);
    expect(isWildcardHost('127.0.0.1')).toBe(false);
  });
});

describe('handoffMarkdown', () => {
  const md = handoffMarkdown({ origin: `${origin}/`, models: MODELS, defaultModel: 'qwen3.8-27b', key: KEY, studios: [{ profile: 'studio:images', url: 'http://127.0.0.1:7722' }], now: Date.UTC(2026, 10, 23) });

  it('uses the real base URL everywhere and no placeholder host', () => {
    expect(md).toContain(`Base URL: \`${origin}\``);
    expect(md).toContain(`OpenAI-compatible base URL: \`${origin}/v1\``);
    expect(md).toContain(`export MOONPIE_URL="${origin}"`);
    expect(md).not.toContain(`${origin}//`);
    expect(md).toContain('Written 2026-11-23');
  });

  it('lists the models with their context sizes', () => {
    expect(md).toContain('| `qwen3.8-27b` | Qwen3.8 27B | 16,384 | no | `qwen3.8-flash-next` |');
    expect(md).toContain('| `qwen3.8-27b-uncensored` | Qwen3.8 27B Uncensored | 16,384 | yes |');
    expect(md).toContain('model="qwen3.8-27b"');
  });

  it('states the limits of the key, with unlimited for 0', () => {
    expect(md).toContain('Name: Build machine (`mp_abcdefgh…`)');
    expect(md).toContain('Scopes: `llm`, `images`');
    expect(md).toContain('Requests per minute: 2 requests');
    expect(md).toContain('Tokens per minute: unlimited');
    expect(md).toContain('Running at the same time: 4 requests');
    expect(md).toContain('Tokens per calendar month (UTC): 300,000,000 tokens');
    expect(md).toContain('Generator jobs per day (UTC): unlimited');
    expect(md).toContain('Allowed addresses: `192.168.1.0/24`');
    expect(md).toContain('Expires: 2027-01-15 08:00 UTC');
  });

  it('covers only what the key may call', () => {
    expect(md).toContain('POST /v1/images/generations');
    expect(md).toContain('POST /v1/images/cutout');
    for (const path of ['/v1/assets`', '/v1/sounds`', '/v1/videos`', '/v1/audio/speech`', '/v1/decide']) expect(md, path).not.toContain(`POST ${path}`);
    const admin = handoffMarkdown({ origin, models: MODELS, key: { ...KEY, scopes: ['admin'] } });
    for (const e of GENERATOR_ENDPOINTS) if (e.scope) expect(admin, e.path).toContain(`${e.method} ${e.path}`);
    expect(admin).toContain('/v1/decide');
    const noLlm = handoffMarkdown({ origin, models: MODELS, key: { ...KEY, scopes: ['sound'] } });
    expect(noLlm).not.toContain('## Language models');
    expect(noLlm).toContain('POST /v1/sounds');
  });

  it('keeps to the models on the key allow-list', () => {
    const limited = handoffMarkdown({ origin, models: MODELS, defaultModel: 'qwen3.8-27b', key: { ...KEY, models: ['qwen3.8-27b-uncensored'] } });
    expect(limited).not.toContain('| `qwen3.8-27b` |');
    expect(limited).toContain('model="qwen3.8-27b-uncensored"');
  });

  it('holds no key unless one is passed, and says which it is', () => {
    for (const re of KEY_LIKE) expect(md).not.toMatch(re);
    expect(md).toContain('This file holds no key');
    const withKey = handoffMarkdown({ origin, models: MODELS, key: KEY, secret: SECRET });
    expect(withKey).toContain(`export MOONPIE_API_KEY="${SECRET}"`);
    expect(withKey).toContain('The key is in this file');
    expect(withKey).not.toContain('This file holds no key');
  });

  it('links the legacy studio docs and warns about a loopback base URL', () => {
    expect(md).toContain('- `studio:images`: http://127.0.0.1:7722/docs');
    expect(md).not.toContain('loopback address');
    expect(handoffMarkdown({ origin: 'http://127.0.0.1:7700', loopback: true, models: [] })).toContain('loopback address');
  });

  it('describes a server without a key or a model list', () => {
    const bare = handoffMarkdown({ origin, models: [] });
    expect(bare).not.toContain('## This key');
    expect(bare).toContain('GET /v1/models');
    expect(bare).toContain('## Generators');
    expect(bare.endsWith('\n')).toBe(true);
    expect(bare).not.toMatch(/\n{3,}/);
  });
});
