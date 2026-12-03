import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT, startTestServer, type TestServer } from '../helpers.js';

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
});
afterAll(() => server.close());

const chat = (options: Parameters<TestServer['call']>[1]) => server.call('/v1/chat/completions', { body: CHAT, ...options });

describe('API key authentication failures', () => {
  it('401 without a credential, in the dialect of the route', async () => {
    const openai = await chat({});
    expect(openai.status).toBe(401);
    expect(openai.json).toEqual({ error: { message: 'missing or wrong API key', type: 'authentication_error', param: null, code: 'unauthorized' } });
    const anthropic = await server.call('/v1/messages', { body: CHAT });
    expect(anthropic.status).toBe(401);
    expect(anthropic.json).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'missing or wrong API key' }, request_id: anthropic.headers['request-id'] });
    expect(anthropic.headers['request-id']).toMatch(/^req_/);
    const moonpie = await server.call('/api/keys');
    expect(moonpie.status).toBe(401);
    expect(moonpie.json).toEqual({ error: { code: 'unauthorized', message: 'missing or wrong API key' } });
  });

  it('401 for an unknown key, a malformed header, a disabled key and an expired key', async () => {
    expect((await chat({ key: 'mp_aaaaaaaa_not-a-real-secret' })).status).toBe(401);
    expect((await chat({ headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect((await chat({ headers: { authorization: 'Bearer' } })).status).toBe(401);
    const disabled = server.createKey({ name: 'disabled', enabled: false });
    const off = await chat({ key: disabled.key });
    expect(off.status).toBe(401);
    expect(off.json.error.message).toBe('this API key is disabled');
    const expired = server.createKey({ name: 'expired', expires_at: Date.now() / 1000 - 10 });
    const late = await chat({ key: expired.key });
    expect(late.status).toBe(401);
    expect(late.json.error.message).toBe('this API key has expired');
    // A key that is right except for one character is unknown.
    const good = server.createKey({ name: 'good' });
    expect((await chat({ key: `${good.key.slice(0, -1)}${good.key.endsWith('A') ? 'B' : 'A'}` })).status).toBe(401);
    expect((await chat({ key: good.key })).status).toBe(200);
  });

  it('accepts x-api-key as well as Authorization', async () => {
    const { key } = server.createKey({ name: 'header' });
    expect((await chat({ headers: { 'x-api-key': key } })).status).toBe(200);
  });

  it('403 when the key lacks the scope', async () => {
    const images = server.createKey({ name: 'images', scopes: ['images'] });
    const denied = await chat({ key: images.key });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatchObject({ type: 'permission_error', code: 'scope_denied' });
    const llm = server.createKey({ name: 'llm only' });
    const decide = await server.call('/v1/decide', { key: llm.key, body: { state: 's', questions: { q: { type: 'noul', instructions: 'x' } } } });
    expect(decide.status).toBe(403);
    expect((await server.call('/api/keys', { key: llm.key })).status).toBe(403);
    expect((await server.call('/api/settings', { key: llm.key })).status).toBe(403);
    // `admin` implies every scope.
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] });
    expect((await chat({ key: admin.key })).status).toBe(200);
    expect((await server.call('/api/settings', { key: admin.key })).status).toBe(200);
  });

  it('403 when the model is not on the key allow-list; aliases on the list work', async () => {
    const other = server.createKey({ name: 'other model', models: ['some-other-model'] });
    const denied = await chat({ key: other.key });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatchObject({ code: 'model_denied', param: 'model' });
    expect((await server.call('/v1/models', { key: other.key })).json.data).toEqual([]);
    const aliased = server.createKey({ name: 'by alias', models: ['test-alias'] });
    expect((await chat({ key: aliased.key })).status).toBe(200);
    expect((await server.call('/v1/models', { key: aliased.key })).json.data).toHaveLength(1);
  });

  it('403 outside the IP allow-list, IPv4 and IPv6; forwarded addresses are trusted from loopback only', async () => {
    const v4 = server.createKey({ name: 'v4', ip_allow: ['10.0.0.0/8'] });
    const local = await chat({ key: v4.key });
    expect(local.status).toBe(403);
    expect(local.json.error.code).toBe('ip_denied');
    // The test client is a loopback peer, so its CF-Connecting-IP is believed (this is how the tunnel arrives).
    expect((await chat({ key: v4.key, ip: '10.20.30.40' })).status).toBe(200);
    expect((await chat({ key: v4.key, ip: '11.0.0.1' })).status).toBe(403);
    expect((await chat({ key: v4.key, headers: { 'x-forwarded-for': '8.8.8.8, 10.1.1.1' } })).status).toBe(200);
    expect((await chat({ key: v4.key, headers: { 'x-forwarded-for': '10.1.1.1, 8.8.8.8' } })).status).toBe(403);

    const v6 = server.createKey({ name: 'v6', ip_allow: ['2001:db8:aa::/48', '127.0.0.1'] });
    expect((await chat({ key: v6.key, ip: '2001:db8:aa:1::7' })).status).toBe(200);
    expect((await chat({ key: v6.key, ip: '2001:db8:ab::7' })).status).toBe(403);
    expect((await chat({ key: v6.key })).status).toBe(200);
  });

  it('ignores forwarding headers from a local program that is not a trusted proxy (the default trusts only our own tunnel)', async () => {
    const config = server.app.ctx.config;
    config.patch({ settings: { network: { trusted_proxies: ['tunnel'] } } });
    try {
      const office = server.createKey({ name: 'office-only', ip_allow: ['203.0.113.0/24'] });
      // No cloudflared child runs here, so this loopback client is just a local program: its claimed address is ignored.
      const spoofed = await chat({ key: office.key, ip: '203.0.113.9' });
      expect(spoofed.status).toBe(403);
      expect(spoofed.json.error.code).toBe('ip_denied');
      expect((await chat({ key: office.key, headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(403);
    } finally {
      config.patch({ settings: { network: { trusted_proxies: ['127.0.0.1', '::1'] } } });
    }
  });

  it('whoami says how the server sees the caller', async () => {
    const { key } = server.createKey({ name: 'seen' });
    expect((await server.call('/api/auth/whoami', { key, ip: '203.0.113.20' })).json.client).toEqual({ ip: '203.0.113.20', forwarded: true, https: true });
    expect((await server.call('/api/auth/whoami', { key })).json.client).toEqual({ ip: '127.0.0.1', forwarded: false, https: false });
  });

  it('429 with Retry-After at the key request rate', async () => {
    const { key } = server.createKey({ name: 'rpm', rpm: 2 });
    expect((await chat({ key })).status).toBe(200);
    expect((await chat({ key })).status).toBe(200);
    const limited = await chat({ key });
    expect(limited.status).toBe(429);
    expect(limited.json.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limited' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('429 at the key token rate, counted from real usage', async () => {
    const { key } = server.createKey({ name: 'tpm', tpm: 12 });
    expect((await chat({ key })).status).toBe(200); // uses 6 + 4 + 3 = 13 tokens
    const limited = await chat({ key });
    expect(limited.status).toBe(429);
    expect(limited.json.error.message).toMatch(/12 tokens per minute/);
  });

  it('429 quota_exceeded once the monthly token quota is used up', async () => {
    const { key, api_key: apiKey } = server.createKey({ name: 'quota', monthly_token_quota: 20 });
    expect((await chat({ key })).status).toBe(200); // 13 tokens
    expect((await chat({ key })).status).toBe(200); // 26: over, but the request that crosses the line completes
    const exhausted = await chat({ key });
    expect(exhausted.status).toBe(429);
    expect(exhausted.json.error).toMatchObject({ type: 'insufficient_quota', code: 'quota_exceeded' });
    expect(Number(exhausted.headers['retry-after'])).toBeGreaterThan(0);
    expect(server.app.ctx.usage.monthTokens(apiKey.id)).toBe(26);
    // Anthropic dialect for the same condition.
    const anthropic = await server.call('/v1/messages', { key, body: CHAT });
    expect(anthropic.status).toBe(429);
    expect(anthropic.json).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } });
    // Raising the quota lets the key work again at once.
    server.app.ctx.keys.update(apiKey.id, { monthly_token_quota: 1000 });
    expect((await chat({ key })).status).toBe(200);
  });

  it('audits every failure with who, what and where, and never the credential', async () => {
    const secret = 'mp_zzzzzzzz_this-secret-must-never-be-stored-anywhere';
    await chat({ key: secret, ip: '198.51.100.77' });
    const images = server.createKey({ name: 'audited', scopes: ['images'] });
    await chat({ key: images.key, ip: '198.51.100.77' });
    const { entries } = server.app.ctx.audit.list({ limit: 500 });
    const mine = entries.filter((entry) => entry.ip === '198.51.100.77');
    expect(mine.map((entry) => entry.action).sort()).toEqual(['auth.key_rejected', 'auth.scope_denied']);
    const rejected = mine.find((entry) => entry.action === 'auth.key_rejected')!;
    expect(rejected).toMatchObject({ actor: 'anonymous', ok: false, target: 'POST /v1/chat/completions', detail: { reason: 'unknown' } });
    const scope = mine.find((entry) => entry.action === 'auth.scope_denied')!;
    expect(scope).toMatchObject({ actor: `key:${images.api_key.id}`, actor_label: 'audited', detail: { needs: 'llm' } });
    const everything = JSON.stringify(server.app.ctx.db.all('SELECT * FROM audit_log'));
    expect(everything).not.toContain('this-secret-must-never-be-stored-anywhere');
    expect(everything).not.toContain(images.key);
    for (const action of ['auth.missing_credential', 'auth.ip_denied', 'auth.model_denied']) {
      expect(entries.some((entry) => entry.action === action), action).toBe(true);
    }
  });

  it('records last_used_at', async () => {
    const { key, api_key: apiKey } = server.createKey({ name: 'used' });
    expect(apiKey.last_used_at).toBeNull();
    await chat({ key });
    expect(server.app.ctx.keys.get(apiKey.id)?.last_used_at).toBeGreaterThan(Date.now() / 1000 - 5);
  });
});

describe('rate limits before auth', () => {
  let limited: TestServer;
  beforeAll(async () => {
    limited = await startTestServer({ config: { settings: { limits: { ip_rpm: 5, ip_auth_failures_per_min: 3, global_rpm: 4 } } } });
  });
  afterAll(() => limited.close());

  it('throttles an address that keeps presenting bad credentials, even when it then presents a good one', async () => {
    const { key } = limited.createKey({ name: 'good' });
    for (let i = 0; i < 3; i += 1) expect((await limited.call('/v1/models', { key: 'mp_bad', ip: '203.0.113.5' })).status).toBe(401);
    const blocked = await limited.call('/v1/models', { key, ip: '203.0.113.5' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    expect((await limited.call('/v1/models', { key, ip: '203.0.113.6' })).status).toBe(200);
  });

  it('limits requests per address before any credential is read', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await limited.call('/health', { ip: '203.0.113.20' })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it('applies the global limit to generation routes only', async () => {
    const { key } = limited.createKey({ name: 'global' });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await limited.call('/v1/chat/completions', { key, body: CHAT, ip: `203.0.113.${100 + i}` })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
    expect((await limited.call('/v1/models', { key, ip: '203.0.113.200' })).status).toBe(200);
  });
});
