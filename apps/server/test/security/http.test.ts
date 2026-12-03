import { createServer, request, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Profile } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BodyLimiter } from '../../src/http/server.js';
import { TUNNEL_TOKEN_SECRET } from '../../src/supervisor/tunnel.js';
import { freePort, login, sessionCookieOf } from '../helpers.js';
import { startFullServer, type FullServer } from './full-server.js';

interface Answer {
  status: number;
  text: string;
  /** Bytes the client managed to send before the server answered or hung up. */
  sent: number;
}

/** Send a body with `Transfer-Encoding: chunked` (no Content-Length), a megabyte at a time. */
function chunked(port: number, path: string, megabytes: number, headers: Record<string, string> = {}, method = 'POST'): Promise<Answer> {
  return new Promise((resolve) => {
    let sent = 0;
    let done = false;
    const finish = (status: number, text: string): void => {
      if (done) return;
      done = true;
      resolve({ status, text, sent });
    };
    const req = request({ host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => finish(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')));
      res.on('error', () => finish(res.statusCode ?? 0, ''));
    });
    req.on('error', () => finish(-1, ''));
    const block = Buffer.alloc(1024 * 1024, 0x20);
    const pump = (index: number): void => {
      if (done || index >= megabytes) {
        if (!done) req.end();
        return;
      }
      sent += block.length;
      req.write(block, () => setImmediate(() => pump(index + 1)));
    };
    pump(0);
  });
}

describe('HTTP layer', () => {
  let server: FullServer;
  let admin: string;
  const port = (profile: Profile = 'full'): number => server.ports[profile];

  beforeAll(async () => {
    server = await startFullServer();
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    await server.app.ctx.users.create('owner', 'a-long-password', 'owner');
  });
  afterAll(async () => {
    await server.close();
  });

  describe('request bodies', () => {
    it('a body without Content-Length is cut at the limit while it arrives, on a public route too', async () => {
      // The default limit is 1 MiB; the server must not swallow 40 MiB before deciding.
      const anonymous = await chunked(port(), '/api/auth/login', 40);
      expect(anonymous.status).toBe(413);
      expect(anonymous.sent).toBeLessThan(8 * 1024 * 1024);
      const unknownRoute = await chunked(port(), '/api/nothing-here', 40);
      // The server may answer and close the socket while the client is still writing; the client then
      // sees a reset (-1) instead of the status. Either way it must stop reading early (checked below).
      expect([404, 413, -1]).toContain(unknownRoute.status);
      expect(unknownRoute.sent).toBeLessThan(8 * 1024 * 1024);
      const authenticated = await chunked(port(), '/api/settings', 40, { authorization: `Bearer ${admin}` }, 'PATCH');
      expect(authenticated.status).toBe(413);
      expect(authenticated.sent).toBeLessThan(8 * 1024 * 1024);
    });

    it('an upload route checks the credential before it reads a byte of the body', async () => {
      const limits = server.app.ctx.config.settings.limits;
      // No route authenticates in its handler any more, so no public route needs more than the default limit.
      const bigPublic = server.app.ctx.routes.list().filter((def) => def.auth === 'public' && typeof def.bodyLimit === 'number' && def.bodyLimit > limits.body_bytes);
      expect(bigPublic.map((def) => `${def.method} ${def.path}`)).toEqual([]);
      const upload = server.app.ctx.routes.forProfile('full').find((def) => def.auth !== 'public' && def.method === 'POST' && typeof def.bodyLimit === 'number' && def.bodyLimit >= 8 * 1024 * 1024 && !def.path.includes(':'));
      expect(upload, 'an upload route').toBeDefined();
      const path = upload!.path;
      const body = Buffer.alloc(3 * 1024 * 1024, 0x20);
      expect(body.length).toBeGreaterThan(limits.body_bytes);
      // Declared size: refused for the missing credential, not for the size.
      const declared = await server.call('full', path, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } });
      expect(declared.status).toBe(401);
      const wrongKey = await server.call('full', path, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' }, key: 'mp_aaaaaaaa_not-a-key' });
      expect(wrongKey.status).toBe(401);
      // Undeclared size: refused before the body is read.
      const undeclared = await chunked(port(), path, 40, { 'content-type': 'application/octet-stream' });
      expect(undeclared.status).toBe(401);
      expect(undeclared.sent).toBeLessThan(8 * 1024 * 1024);
      // A real key gets the route's own limit (the handler then judges the request).
      const key = server.createKey({ name: 'uploader', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'] }).key;
      const allowed = await server.call('full', path, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' }, key });
      expect([401, 413]).not.toContain(allowed.status);
    });

    it('a body that stops arriving is dropped', async () => {
      const limiter = new BodyLimiter(1024, 40);
      const stalled = new Readable({ read() {} });
      stalled.push(Buffer.from('partial'));
      await expect(pipeline(stalled, limiter, async (source) => {
        for await (const _chunk of source) void _chunk;
      })).rejects.toMatchObject({ status: 408 });
      const fine = new BodyLimiter(1024, 40);
      const chunks: Buffer[] = [];
      await pipeline(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), fine, async (source) => {
        for await (const chunk of source) chunks.push(chunk as Buffer);
      });
      expect(Buffer.concat(chunks).toString()).toBe('abcd');
      expect(fine.receivedEncodedLength).toBe(4);
    });
  });

  describe('headers and cookies', () => {
    it('sends the security headers on answers, errors and unknown paths, and HSTS only over HTTPS', async () => {
      for (const [profile, path] of [['full', '/api/system'], ['full', '/api/nope'], ['public-api', '/v1/models'], ['studio:images', '/v1/jobs/x'], ['full', '/health']] as const) {
        const response = await server.call(profile, path);
        expect(response.headers, `${profile} ${path}`).toMatchObject({
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'referrer-policy': 'no-referrer',
          'cross-origin-opener-policy': 'same-origin',
          'cross-origin-resource-policy': 'same-origin',
          'cache-control': 'no-store',
        });
        expect(response.headers['content-security-policy']).toContain("default-src 'none'");
        expect(response.headers['strict-transport-security']).toBeUndefined();
        expect(response.headers['x-moonpie-request-id']).toMatch(/^req_/);
        expect(response.headers.server).toBeUndefined();
        expect(response.headers['x-powered-by']).toBeUndefined();
      }
      expect((await server.call('full', '/api/system', { ip: '203.0.113.5' })).headers['strict-transport-security']).toBe('max-age=31536000');
    });

    it('the session cookie is HttpOnly and SameSite=Strict, and Secure whenever the sign-in came through the tunnel', async () => {
      const body = { username: 'owner', password: 'a-long-password' };
      const local = await server.call('full', '/api/auth/login', { body });
      const localCookie = local.headers['set-cookie']![0]!;
      expect(localCookie).toMatch(/; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
      expect(localCookie).not.toContain('Secure');
      const tunnelled = await server.call('full', '/api/auth/login', { body, ip: '203.0.113.5' });
      expect(tunnelled.headers['set-cookie']![0]).toMatch(/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
      // The cookie value is the only place the session id exists; the body carries the CSRF token, never the id.
      expect(JSON.stringify(tunnelled.json)).not.toContain(sessionCookieOf(tunnelled).split('=')[1]!);
      // A sign-in page is never offered on the other listeners.
      for (const profile of ['public-api', 'studio:images'] as const) expect((await server.call(profile, '/api/auth/login', { body })).status).toBe(404);
    });

    it('a cross-site page gets no CORS grant, and a preflight from it is refused', async () => {
      const response = await server.call('full', '/api/system', { key: admin, headers: { origin: 'https://evil.example' } });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
      const preflight = await server.call('full', '/api/keys', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
      expect(preflight.status).toBe(403);
    });

    it('origins "*" does not reach the sign-in and recovery routes; a listed origin and the API routes still get it', async () => {
      const previous = server.app.ctx.config.settings.cors.origins;
      server.app.ctx.config.patch({ settings: { cors: { origins: ['*'] } } });
      try {
        const origin = { origin: 'https://any-page.example' };
        const login = await server.call('full', '/api/auth/login', { body: { username: 'nobody', password: 'not-the-password' }, headers: origin });
        expect(login.status).toBe(401);
        expect(login.headers['access-control-allow-origin']).toBeUndefined();
        for (const path of ['/api/auth/recover', '/api/auth/recover/complete']) {
          const preflight = await server.call('full', path, { method: 'OPTIONS', headers: { ...origin, 'access-control-request-method': 'POST' } });
          expect(preflight.status, path).toBe(403);
          expect(preflight.headers['access-control-allow-origin'], path).toBeUndefined();
        }
        const models = await server.call('full', '/v1/models', { key: admin, headers: origin });
        expect(models.headers['access-control-allow-origin']).toBe('*');
        // An origin named explicitly is a deliberate choice: it keeps the auth routes.
        server.app.ctx.config.patch({ settings: { cors: { origins: ['*', 'https://app.example'] } } });
        const listed = await server.call('full', '/api/auth/login', { body: { username: 'nobody', password: 'not-the-password' }, headers: { origin: 'https://app.example' } });
        expect(listed.headers['access-control-allow-origin']).toBe('https://app.example');
      } finally {
        server.app.ctx.config.patch({ settings: { cors: { origins: previous } } });
      }
    });

    it('no answer redirects anywhere the request names', async () => {
      for (const path of ['//evil.example/', '/%2F%2Fevil.example', '/api/auth/login?next=https://evil.example', '/?redirect=//evil.example']) {
        const response = await server.call('full', path, { headers: { host: 'evil.example' } });
        expect(response.headers.location, path).toBeUndefined();
        expect(response.status).toBeLessThan(500);
      }
    });
  });

  describe('credentials', () => {
    it('whoami describes the key in use, on full and public-api, and never anything secret', async () => {
      const created = server.createKey({ name: 'desktop', scopes: ['llm', 'agents', 'projects'], priority: 'interactive', models: ['a-model'], rpm: 30, max_concurrent: 2, ip_allow: ['127.0.0.0/8'] });
      for (const profile of ['full', 'public-api'] as const) {
        const response = await server.call(profile, '/api/auth/whoami', { key: created.key });
        expect(response.status).toBe(200);
        expect(response.json).toMatchObject({
          kind: 'key', id: created.api_key.id, name: 'desktop', role: null, scopes: ['llm', 'agents', 'projects'], priority: 'interactive', models: ['a-model'],
          limits: { rpm: 30, tpm: 0, max_concurrent: 2, monthly_token_quota: 0, daily_job_quota: 0 }, usage: { month_tokens: 0, day_jobs: 0 },
          ip_allow: ['127.0.0.0/8'], expires_at: null, legacy: false, server: { profile },
          // The agents extension reports its caps for this credential.
          policy: { agents: { max_mode: 'auto', default_mode: 'ask' } },
        });
        const secret = created.key.slice(`mp_${created.api_key.id}_`.length);
        expect(secret.length).toBeGreaterThan(30);
        expect(response.text).not.toContain(secret);
        expect(response.text).not.toMatch(/key_hash|csrf|password/);
      }
      expect((await server.call('full', '/api/auth/whoami')).status).toBe(401);
      expect((await server.call('studio:images', '/api/auth/whoami', { key: created.key })).status).toBe(404);
      // The per-key cap shows up.
      await server.call('full', '/api/settings', { method: 'PATCH', key: admin, body: { agents: { sessions: { key_max_mode: { [created.api_key.id]: 'bypass' } } } } });
      expect((await server.call('public-api', '/api/auth/whoami', { key: created.key })).json.policy.agents.max_mode).toBe('bypass');

      const fullOnly = { call: (path: string, options = {}) => server.call('full', path, options) } as never;
      const session = await login(fullOnly, 'owner', 'a-long-password');
      const me = await server.call('full', '/api/auth/whoami', { session });
      expect(me.json).toMatchObject({ kind: 'session', name: 'owner', role: 'owner', priority: 'interactive' });
      expect(me.json.scopes).toContain('admin');
      expect(me.text).not.toContain(session.csrf);
      expect(me.text).not.toContain(session.cookie.split('=')[1]!);
      // A cookie is not a credential on the public-api listener.
      expect((await server.call('public-api', '/api/auth/whoami', { session })).status).toBe(401);
    });

    it('a wrong secret for a real key id is answered and audited exactly like an unknown key, without the key in the log', async () => {
      const real = server.createKey({ name: 'real' });
      const forged = `mp_${real.api_key.id}_${'A'.repeat(43)}`;
      const a = await server.call('full', '/v1/models', { key: forged });
      const b = await server.call('full', '/v1/models', { key: 'mp_zzzzzzzz_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' });
      expect(a.status).toBe(401);
      expect(a.json).toEqual(b.json);
      const rejected = server.app.ctx.audit.list({ action: 'auth.key_rejected', limit: 5 }).entries;
      expect(rejected.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(rejected)).not.toContain('AAAAAAAA');
      expect(JSON.stringify(rejected)).not.toContain('BBBBBBBB');
      expect(rejected[0]).toMatchObject({ ok: false, detail: { reason: 'unknown', key_id: null } });
    });

    it('a keys:manage key cannot mint a key that may do more than itself', async () => {
      const manager = server.createKey({ name: 'manager', scopes: ['llm', 'keys:manage'], priority: 'standard', rpm: 60, monthly_token_quota: 1000, models: ['small'], ip_allow: ['127.0.0.0/8'], expires_at: Date.now() / 1000 + 86400 });
      const create = (body: Record<string, unknown>) => server.call('full', '/api/keys', { key: manager.key, body: { name: 'child', scopes: ['llm'], priority: 'standard', rpm: 60, monthly_token_quota: 1000, models: ['small'], ip_allow: ['127.0.0.1'], expires_at: manager.api_key.expires_at, ...body } });
      expect((await create({})).status).toBe(201);
      expect((await create({ rpm: 30, priority: 'batch', monthly_token_quota: 10 })).status).toBe(201);
      for (const [what, body] of Object.entries({
        'a scope it lacks': { scopes: ['llm', 'images'] },
        admin: { scopes: ['admin'] },
        'a higher class': { priority: 'interactive' },
        'no rate limit': { rpm: 0 },
        'a higher rate': { rpm: 61 },
        'no quota': { monthly_token_quota: 0 },
        'every model': { models: [] },
        'another model': { models: ['small', 'big'] },
        'any address': { ip_allow: [] },
        'a wider range': { ip_allow: ['0.0.0.0/0'] },
        'no expiry': { expires_at: null },
        'a later expiry': { expires_at: (manager.api_key.expires_at as number) + 10 },
      })) {
        const response = await create(body);
        expect(response.status, what).toBe(403);
      }
      // The same on update of a key it created.
      const child = (await create({})).json.api_key.id as string;
      expect((await server.call('full', `/api/keys/${child}`, { method: 'PATCH', key: manager.key, body: { rpm: 0 } })).status).toBe(403);
      expect((await server.call('full', `/api/keys/${child}`, { method: 'PATCH', key: manager.key, body: { priority: 'interactive' } })).status).toBe(403);
      expect((await server.call('full', `/api/keys/${child}`, { method: 'PATCH', key: manager.key, body: { rpm: 5, note: 'tighter' } })).status).toBe(200);
      // It still cannot see or touch keys it did not create.
      expect((await server.call('full', `/api/keys/${manager.api_key.id}`, { key: manager.key })).status).toBe(404);
      expect((await server.call('full', `/api/keys/${manager.api_key.id}/rotate`, { method: 'POST', key: manager.key })).status).toBe(404);
      // An admin is not restricted.
      expect((await server.call('full', '/api/keys', { key: admin, body: { name: 'free', scopes: ['llm'], priority: 'interactive' } })).status).toBe(201);
    });
  });

  describe('settings', () => {
    it('the settings schema describes every section, the ones extensions own included', async () => {
      const { schema } = (await server.call('full', '/api/settings/schema', { key: admin })).json as { schema: { properties: Record<string, { properties?: Record<string, unknown> }> } };
      expect(Object.keys(schema.properties.pool!.properties!)).toEqual(expect.arrayContaining(['gpus', 'tick_ms', 'min_residency_s', 'max_service_s', 'models', 'load_retry']));
      expect(Object.keys(schema.properties.generators!.properties!)).toEqual(expect.arrayContaining(['max_attempts', 'retention']));
      expect(Object.keys(schema.properties.monitor!.properties!)).toEqual(expect.arrayContaining(['enabled', 'nvidia_smi', 'alerts']));
      expect(Object.keys(schema.properties.agents!.properties!)).toEqual(expect.arrayContaining(['enabled', 'sandbox', 'sessions', 'fleets']));
      expect(Object.keys(schema.properties.settings!.properties!)).toEqual(expect.arrayContaining(['limits', 'queue', 'llm', 'tunnel']));
      // The defaults moved out of the range the tests and the staging listener use.
      const settings = schema.properties.settings!.properties as Record<string, { properties: Record<string, { default: unknown }> }>;
      expect(settings.llm!.properties.port_base!.default).toBe(7300);
      expect(settings.tunnel!.properties.metrics_port!.default).toBe(20241);
    });

    it('a change that makes an extension section invalid is refused, and nothing is written', async () => {
      const before = (await server.call('full', '/api/settings', { key: admin })).json.config;
      for (const patch of [{ pool: { tick_ms: 'fast' } }, { monitor: { fast_interval_s: -1 } }, { agents: { sessions: { max_mode: 'root' } } }, { generators: { max_attempts: 'many' } }]) {
        const response = await server.call('full', '/api/settings', { method: 'PATCH', key: admin, body: patch });
        expect(response.status, JSON.stringify(patch)).toBe(400);
        expect(response.json.error.message).toContain(Object.keys(patch)[0]);
      }
      expect((await server.call('full', '/api/settings', { key: admin })).json.config).toEqual(before);
      expect((await server.call('full', '/api/settings', { method: 'PATCH', key: admin, body: { pool: { max_service_s: 240 } } })).status).toBe(200);
      // The pool keeps the name of a GPU (it used to be dropped by the shared schema).
      const named = await server.call('full', '/api/settings', { method: 'PATCH', key: admin, body: { pool: { gpus: [{ index: 0, vram_mb: 32768, name: 'Tesla V100' }] } } });
      expect(named.json.config.pool.gpus).toEqual([{ index: 0, vram_mb: 32768, name: 'Tesla V100' }]);
    });
  });

  describe('tunnel', () => {
    let other: Server;
    let metricsPort: number;
    beforeAll(async () => {
      // Somebody else's cloudflared: it answers /ready and /config on the metrics port.
      metricsPort = await freePort();
      other = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url === '/ready' ? { status: 200, readyConnections: 4 } : { config: { ingress: [{ hostname: 'not-ours.example', service: 'http://127.0.0.1:1' }] } }));
      });
      await new Promise<void>((resolve) => other.listen(metricsPort, '127.0.0.1', resolve));
      await server.call('full', '/api/settings', { method: 'PATCH', key: admin, body: { settings: { tunnel: { metrics_port: metricsPort } } } });
    });
    afterAll(async () => {
      await new Promise((resolve) => other.close(resolve));
    });

    it('never reports another cloudflared as ours, and refuses to start beside it', async () => {
      expect((await server.call('full', '/api/tunnel/routes', { key: admin })).json).toEqual({ available: false, ingress: [] });
      expect((await server.call('full', '/api/tunnel', { key: admin })).json).toMatchObject({ connections: null, service: null });
      server.app.ctx.secrets.write(TUNNEL_TOKEN_SECRET, 'not-a-real-token');
      const start = await server.call('full', '/api/tunnel/start', { method: 'POST', key: admin });
      expect(start.status).toBe(409);
      expect(start.json.error.message).toContain(String(metricsPort));
      expect(start.text).not.toContain('not-a-real-token');
      expect(server.app.ctx.supervisor.get('cloudflared')).toBeUndefined();
    });
  });
});
