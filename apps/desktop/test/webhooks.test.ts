import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { api, CHANNELS, parseRequest } from '../src/shared/api';
import { webhookChannels } from '../src/shared/webhooks-api';
import { serverWebhooks } from '../src/main/server-webhooks';
import { webhookHandlers } from '../src/main/webhooks-ipc';
import { curlExample, modeWarning, nodeExample, webhookUrl } from '../src/renderer/screens/webhook-snippets';

describe('incoming webhooks in the desktop app', () => {
  it('has every webhook channel in the contract, validated', () => {
    for (const name of Object.keys(webhookChannels)) expect(CHANNELS).toContain(name);
    expect(() => parseRequest('webhooks.list', {})).toThrow();
    const parsed = api['webhooks.create'].schema.parse({ serverId: 's', webhook: { name: 'Sign-ups', action: { type: 'agent', prompt_template: 'hi {{body.x}}', project: { mode: 'fresh' } } } });
    expect(parsed.webhook.enabled).toBe(false);
    expect(() => api['webhooks.create'].schema.parse({ serverId: 's', webhook: { name: 'x', action: { type: 'agent', prompt_template: 'hi', project: { mode: 'fresh' }, permission_mode: 'bypass' } } })).toThrow();
  });

  it('routes every call to the server client', async () => {
    const calls: string[] = [];
    const fake = new Proxy({}, { get: (_t, prop) => async (...args: unknown[]) => (calls.push(`${String(prop)}:${JSON.stringify(args)}`), {}) });
    const h = webhookHandlers({ auth: () => ({ url: 'http://x', apiKey: null }), server: () => fake as never });
    await h['webhooks.rotate']({ serverId: 's', id: 'whk_1', request: { which: 'token' } } as never, {} as never);
    await h['webhooks.deliveries']({ serverId: 's', id: 'whk_1', limit: 5 } as never, {} as never);
    expect(calls).toEqual(['rotate:["whk_1",{"which":"token"}]', 'deliveries:["whk_1",{"limit":5}]']);
  });

  it('calls /api/webhooks with the right methods', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${String(input).replace('http://srv', '')}`);
      return new Response(JSON.stringify({ webhooks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const c = serverWebhooks({ url: 'http://srv', apiKey: 'mp_k' }, fetchImpl);
    await c.list();
    await c.test('whk_1', { body: { a: 1 } });
    await c.update('whk_1', { enabled: true });
    await c.deliveries('whk_1', { limit: 10 });
    expect(seen).toEqual(['GET /api/webhooks', 'POST /api/webhooks/whk_1/test', 'PATCH /api/webhooks/whk_1', 'GET /api/webhooks/whk_1/deliveries?limit=10']);
  });

  it('builds curl calls whose signatures match what the server checks', () => {
    const url = webhookUrl('https://moonpie.example.com/', '/hooks/in/abc');
    expect(url).toBe('https://moonpie.example.com/hooks/in/abc');
    expect(curlExample(url, null)).toContain("--data-binary '{\"event\":\"user.created\"");
    const body = '{"event":"user.created","user":{"email":"ada@example.com","name":"Ada"}}';
    const secret = "it's-a-secret-value";
    // Run the signing lines (not curl) in a shell and compare with Node's HMAC of the same bytes.
    const run = (snippet: string, print: string): string | null => {
      try {
        return execFileSync('sh', ['-c', `${snippet.split('\ncurl')[0]}\nprintf '%s' "${print}"`], { encoding: 'utf8' }).trim();
      } catch {
        return null; // no openssl on this machine
      }
    };
    const v1 = run(curlExample(url, { header: 'X-MoonPie-Signature', scheme: 'moonpie-v1', secret }), '$T $SIG');
    if (v1 !== null) {
      const [t, sig] = v1.split(' ');
      expect(sig).toBe(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
    }
    const plain = run(curlExample(url, { header: 'X-Hub', scheme: 'sha256-body', secret }), '$SIG');
    if (plain !== null) expect(plain).toBe(createHmac('sha256', secret).update(body).digest('hex'));
    expect(curlExample(url, { header: 'X-MoonPie-Signature', scheme: 'moonpie-v1' })).toContain('-H "X-MoonPie-Signature: t=$T,v1=$SIG"');
    expect(curlExample(url, { header: 'X-MoonPie-Signature', scheme: 'moonpie-v1' })).toContain('Idempotency-Key');
    const node = nodeExample({ header: 'X-MoonPie-Signature', scheme: 'moonpie-v1' });
    expect(node).toContain('update(`${t}.${body}`)');
    expect(node).toContain("headers['X-MoonPie-Signature'] = `t=${t},v1=${v1}`;");
    expect(node).toContain("'Idempotency-Key': `signup-${user.id}`");
  });

  it('has the kill switch channel', async () => {
    const calls: string[] = [];
    const fake = new Proxy({}, { get: (_t, prop) => async (...args: unknown[]) => (calls.push(`${String(prop)}:${JSON.stringify(args)}`), {}) });
    const h = webhookHandlers({ auth: () => ({ url: 'http://x', apiKey: null }), server: () => fake as never });
    await h['webhooks.disable']({ serverId: 's', id: 'whk_1' } as never, {} as never);
    expect(calls).toEqual(['disable:["whk_1"]']);
  });

  it('defaults new agent actions to ask mode, and warns about auto mode on an existing project', () => {
    const parsed = api['webhooks.create'].schema.parse({ serverId: 's', webhook: { name: 'x', action: { type: 'agent', prompt_template: 'hi', project: { mode: 'fresh' } } } });
    expect(parsed.webhook.action.type === 'agent' && parsed.webhook.action.permission_mode).toBe('ask');
    expect(modeWarning('auto', true)).toMatch(/Auto mode on an existing project/);
    expect(modeWarning('auto', false)).toBeNull();
    expect(modeWarning('ask', true)).toBeNull();
    expect(modeWarning('plan', true)).toBeNull();
  });
});
