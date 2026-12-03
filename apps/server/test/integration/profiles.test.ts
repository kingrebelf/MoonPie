import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfiguredProxyTrust, TRUST_LOOPBACK, TRUST_NOBODY, clientAddress, forwardedClient, peerSocketInode, processHoldsSocket } from '../../src/http/client-ip.js';
import { normalizeHostMap, normalizeHostName, redactInboundToken } from '../../src/http/server.js';
import { CHAT, freePort, startTestServer, type TestServer } from '../helpers.js';

let server: TestServer;
let webDir: string;
let key: string;
let adminKey: string;

beforeAll(async () => {
  webDir = mkdtempSync(join(tmpdir(), 'moonpie-web-'));
  mkdirSync(join(webDir, 'assets'));
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Moon-Pie</title><div id="root"></div>');
  writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log("app")');
  writeFileSync(join(webDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  server = await startTestServer({
    config: { web: { dir: webDir }, hosts: { 'Api.MoonPie.Test.': 'public-api' }, settings: { limits: { body_bytes: 2048 } } },
  });
  key = server.createKey({ name: 'llm' }).key;
  adminKey = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
});
afterAll(async () => {
  await server.close();
  rmSync(webDir, { recursive: true, force: true });
});

describe('profile isolation', () => {
  it('serves no admin route on the public-api listener, even with an admin key', async () => {
    const adminOnly = server.app.ctx.routes.list().filter((def) => !def.profiles.includes('public-api'));
    expect(adminOnly.length).toBeGreaterThan(30);
    for (const def of adminOnly) {
      const path = def.path.replace(/:\w+/g, 'x');
      const onPublic = await server.call(path, { method: def.method, key: adminKey, port: server.publicPort, body: def.method === 'GET' || def.method === 'DELETE' ? undefined : {} });
      expect(onPublic.status, `${def.method} ${def.path}`).toBe(404);
      expect(onPublic.json.error.code, `${def.method} ${def.path}`).toBe('not_found');
    }
    // The same paths exist on the full listener.
    expect((await server.call('/api/keys', { key: adminKey })).status).toBe(200);
    expect((await server.call('/api/system', { key: adminKey })).status).toBe(200);
  });

  it('serves /v1 and /health on the public-api listener', async () => {
    expect((await server.call('/health', { port: server.publicPort })).status).toBe(200);
    expect((await server.call('/v1/models', { key, port: server.publicPort })).status).toBe(200);
    expect((await server.call('/v1/chat/completions', { key, port: server.publicPort, body: CHAT })).status).toBe(200);
    expect((await server.call('/v1/active-model', { port: server.publicPort })).status).toBe(200);
    expect((await server.call('/api/health', { port: server.publicPort })).status).toBe(404);
    // No UI either.
    const root = await server.call('/', { port: server.publicPort });
    expect(root.status).toBe(404);
    expect(root.headers['content-type']).toContain('application/json');
  });

  it('has no /internal routes on any listener', async () => {
    for (const port of [server.port, server.publicPort]) {
      for (const path of ['/internal/gpu-pool/offload', '/internal/gpu-pool/place', '/internal/anything']) {
        expect((await server.call(path, { port, body: { gpu: 0 }, key: adminKey })).status).toBe(404);
      }
    }
  });

  it('maps a Host header to a narrower profile on a full listener', async () => {
    const mapped = { headers: { host: 'api.moonpie.test' }, key: adminKey };
    expect((await server.call('/api/system', mapped)).status).toBe(404);
    expect((await server.call('/', mapped)).status).toBe(404);
    expect((await server.call('/v1/models', mapped)).status).toBe(200);
    expect((await server.call('/api/system', { headers: { host: 'API.MoonPie.Test:8443' }, key: adminKey })).status).toBe(404);
    expect((await server.call('/api/system', { headers: { host: 'other.test' }, key: adminKey })).status).toBe(200);
  });

  it('answers unknown paths in the dialect of the path', async () => {
    expect((await server.call('/v1/nope', { key })).json).toEqual({ error: { message: 'no route GET /v1/nope', type: 'not_found_error', param: null, code: 'not_found' } });
    expect((await server.call('/v1/messages/nope', { key, body: {} })).json).toMatchObject({ type: 'error', error: { type: 'not_found_error' } });
    expect((await server.call('/api/nope')).json).toEqual({ error: { code: 'not_found', message: 'no route GET /api/nope' } });
  });
});

describe('host names', () => {
  it('compares host names case-insensitively, without port or trailing dot', () => {
    expect(normalizeHostName('API.Example.COM:8443')).toBe('api.example.com');
    expect(normalizeHostName('ai.example.com.')).toBe('ai.example.com');
    expect(normalizeHostName('[::1]:7700')).toBe('[::1]');
    expect(normalizeHostMap({ 'Studio.Example.com': 'studio:images' })).toEqual({ 'studio.example.com': 'studio:images' });
  });
});

describe('client address', () => {
  const request = (remoteAddress: string, headers: Record<string, string>, ports: { remotePort?: number; localPort?: number } = {}): IncomingMessage =>
    ({ socket: { remoteAddress, ...ports }, headers }) as unknown as IncomingMessage;

  it('believes forwarding headers only from a trusted peer', () => {
    expect(clientAddress(request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }), TRUST_LOOPBACK)).toEqual({ ip: '203.0.113.7', peerLoopback: true, forwarded: true, https: true });
    expect(clientAddress(request('::ffff:127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 203.0.113.8', 'x-forwarded-proto': 'https' }), TRUST_LOOPBACK)).toMatchObject({ ip: '203.0.113.8', forwarded: true, https: true });
    expect(clientAddress(request('::1', {}), TRUST_LOOPBACK)).toEqual({ ip: '::1', peerLoopback: true, forwarded: false, https: false });
    // A remote peer cannot choose its own address.
    expect(clientAddress(request('198.51.100.4', { 'cf-connecting-ip': '127.0.0.1', 'x-forwarded-for': '10.0.0.1' }), TRUST_LOOPBACK)).toEqual({ ip: '198.51.100.4', peerLoopback: false, forwarded: false, https: false });
    expect(clientAddress(request('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip' }), TRUST_LOOPBACK).ip).toBe('127.0.0.1');
    // Nor can a local program, unless it is trusted.
    expect(clientAddress(request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' }), TRUST_NOBODY)).toEqual({ ip: '127.0.0.1', peerLoopback: true, forwarded: false, https: false });
  });

  it('trusts configured ranges, and `tunnel` only for the connection our own cloudflared holds', () => {
    let tunnelPid: number | null = 4242;
    const holds = vi.fn((pid: number, inode: string) => pid === 4242 && inode === '777');
    const peerInode = vi.fn((peerPort: number) => (peerPort === 50001 ? '777' : peerPort === 50002 ? '888' : null));
    let entries: string[] = ['tunnel'];
    const trust = new ConfiguredProxyTrust({ entries: () => entries, tunnelPid: () => tunnelPid, procAvailable: true, peerInode, holds });
    const cf = { 'cf-connecting-ip': '203.0.113.7' };
    // The tunnel's connection: believed.
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 50001, localPort: 7700 }), trust).ip).toBe('203.0.113.7');
    // Another local program on loopback: not believed.
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 50002, localPort: 7700 }), trust).ip).toBe('127.0.0.1');
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 50003, localPort: 7700 }), trust).ip).toBe('127.0.0.1');
    // No tunnel running: nobody is the tunnel.
    tunnelPid = null;
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 50004, localPort: 7700 }), trust).ip).toBe('127.0.0.1');
    // A remote peer is never the tunnel.
    tunnelPid = 4242;
    expect(clientAddress(request('198.51.100.4', cf, { remotePort: 50001, localPort: 7700 }), trust).ip).toBe('198.51.100.4');
    // A configured proxy range.
    entries = ['tunnel', '10.0.0.0/8'];
    expect(clientAddress(request('10.1.2.3', { 'x-forwarded-for': '203.0.113.9' }), trust).ip).toBe('203.0.113.9');
    expect(clientAddress(request('11.1.2.3', { 'x-forwarded-for': '203.0.113.9' }), trust).ip).toBe('11.1.2.3');
    // Without /proc (macOS, Windows) the running tunnel is trusted from loopback, as before.
    const noProc = new ConfiguredProxyTrust({ entries: () => ['tunnel'], tunnelPid: () => 1, procAvailable: false });
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 1, localPort: 2 }), noProc).ip).toBe('203.0.113.7');
    // An empty list trusts nobody.
    const none = new ConfiguredProxyTrust({ entries: () => [], tunnelPid: () => 4242, procAvailable: true, peerInode, holds });
    expect(clientAddress(request('127.0.0.1', cf, { remotePort: 50001, localPort: 7700 }), none).ip).toBe('127.0.0.1');
  });

  it('believes CF-Connecting-IP only from the verified tunnel, never from a configured proxy range', () => {
    const holds = vi.fn((pid: number, inode: string) => pid === 4242 && inode === '777');
    const peerInode = vi.fn((peerPort: number) => (peerPort === 50001 ? '777' : null));
    const trust = new ConfiguredProxyTrust({ entries: () => ['tunnel', '127.0.0.1', '10.0.0.0/8'], tunnelPid: () => 4242, procAvailable: true, peerInode, holds });
    // A client of a plain proxy (nginx) sends its own CF-Connecting-IP: ignored, the proxy's X-Forwarded-For counts.
    const viaProxy = clientAddress(request('10.1.2.3', { 'cf-connecting-ip': '203.0.113.50', 'x-forwarded-for': '198.51.100.20' }), trust);
    expect(viaProxy).toEqual({ ip: '198.51.100.20', peerLoopback: false, forwarded: true, https: false });
    // CF-Connecting-IP alone through a proxy: the proxy itself is the client.
    expect(clientAddress(request('10.1.2.3', { 'cf-connecting-ip': '203.0.113.50' }), trust)).toMatchObject({ ip: '10.1.2.3', forwarded: false });
    // A local program on loopback (a trusted proxy range here) cannot pass for the tunnel.
    expect(clientAddress(request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.50' }, { remotePort: 50002, localPort: 7700 }), trust).ip).toBe('127.0.0.1');
    // The verified tunnel on loopback is still the tunnel, though 127.0.0.1 is also a proxy range.
    expect(clientAddress(request('127.0.0.1', { 'cf-connecting-ip': '203.0.113.50' }, { remotePort: 50001, localPort: 7700 }), trust)).toMatchObject({ ip: '203.0.113.50', https: true });
    expect(trust.kind(request('127.0.0.1', {}, { remotePort: 50001, localPort: 7700 }))).toBe('tunnel');
    expect(trust.kind(request('10.9.9.9', {}))).toBe('proxy');
    expect(trust.kind(request('11.9.9.9', {}))).toBeNull();
  });

  it('takes the right-most X-Forwarded-For entry that is not a trusted proxy', () => {
    const trust = new ConfiguredProxyTrust({ entries: () => ['10.0.0.0/8', '192.168.0.0/16'], tunnelPid: () => null, procAvailable: true });
    // The client wrote the left-most entry itself: it is skipped over, the hop our proxies saw is used.
    expect(clientAddress(request('10.0.0.1', { 'x-forwarded-for': '203.0.113.1, 198.51.100.9, 192.168.1.5' }), trust).ip).toBe('198.51.100.9');
    expect(clientAddress(request('10.0.0.1', { 'x-forwarded-for': '203.0.113.1' }), trust).ip).toBe('203.0.113.1');
    // Only trusted hops: the left-most one.
    expect(clientAddress(request('10.0.0.1', { 'x-forwarded-for': '10.2.2.2, 192.168.3.3' }), trust).ip).toBe('10.2.2.2');
    // A hop that is not an address stops the walk: the peer is used.
    expect(clientAddress(request('10.0.0.1', { 'x-forwarded-for': '203.0.113.1, garbage' }), trust).ip).toBe('10.0.0.1');
    expect(forwardedClient('', () => false)).toBeNull();
    expect(forwardedClient(' 2001:db8::1 , 10.0.0.2', (ip) => ip.startsWith('10.'))).toBe('2001:db8::1');
  });

  it('never writes an inbound webhook token to the log', () => {
    expect(redactInboundToken('/hooks/in/abcDEF_123-xyz?x=1')).toBe('/hooks/in/[redacted]?x=1');
    expect(redactInboundToken('/hooks/in/abcDEF_123-xyz')).toBe('/hooks/in/[redacted]');
    expect(redactInboundToken('/api/webhooks/whk_1')).toBe('/api/webhooks/whk_1');
    expect(redactInboundToken(undefined)).toBeUndefined();
  });

  it('finds the peer socket in /proc/net/tcp and checks who holds it', () => {
    const table = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1E14 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 11111 1 0000000000000000 100 0 0 10 0',
      '   1: 0100007F:C351 0100007F:1E14 01 00000000:00000000 00:00000000 00000000  1001        0 22222 1 0000000000000000 20 4 30 10 -1',
      '   2: 0100007F:1E14 0100007F:C351 01 00000000:00000000 00:00000000 00000000  1001        0 33333 1 0000000000000000 20 4 30 10 -1',
    ].join('\n');
    const read = (path: string): string => (path === '/proc/net/tcp' ? table : '');
    // Peer port 50001 (C351) talking to our 7700 (1E14): the peer's row is the one whose local port is C351.
    expect(peerSocketInode(50001, 7700, read)).toBe('22222');
    expect(peerSocketInode(50002, 7700, read)).toBeNull();
    const links: Record<string, string> = { '/proc/9/fd/3': 'socket:[22222]', '/proc/9/fd/4': 'pipe:[1]' };
    expect(processHoldsSocket(9, '22222', () => ['3', '4'], (path) => links[path] ?? '')).toBe(true);
    expect(processHoldsSocket(9, '33333', () => ['3', '4'], (path) => links[path] ?? '')).toBe(false);
    expect(processHoldsSocket(10, '22222', () => { throw new Error('ENOENT'); })).toBe(false);
  });

  it('checks the real kernel tables on Linux', async () => {
    if (process.platform !== 'linux') return;
    // A loopback connection this process holds both ends of: its client end is found and is ours.
    const { createServer, connect } = await import('node:net');
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    const accepted = new Promise<import('node:net').Socket>((resolve) => srv.once('connection', resolve));
    const client = connect(port, '127.0.0.1');
    const serverSide = await accepted;
    const inode = peerSocketInode(serverSide.remotePort as number, port);
    expect(inode).not.toBeNull();
    expect(processHoldsSocket(process.pid, inode as string)).toBe(true);
    client.destroy();
    serverSide.destroy();
    srv.close();
  });
});

describe('security headers, CORS and limits', () => {
  it('sends security headers and a request id on every response, errors included', async () => {
    for (const response of [await server.call('/health'), await server.call('/api/keys'), await server.call('/v1/nope'), await server.call('/')]) {
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['x-moonpie-request-id']).toMatch(/^req_[0-9a-z]{20}$/);
      expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    }
    expect((await server.call('/api/keys')).headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect((await server.call('/api/keys')).headers['cache-control']).toBe('no-store');
    const ui = await server.call('/');
    expect(ui.headers['content-security-policy']).toContain("script-src 'self'");
    expect(ui.headers['content-security-policy']).not.toContain("'unsafe-eval'");
    expect((await server.call('/health')).headers['strict-transport-security']).toBeUndefined();
    expect((await server.call('/health', { ip: '203.0.113.1' })).headers['strict-transport-security']).toContain('max-age');
  });

  it('allows only listed origins, never with credentials', async () => {
    const preflight = (origin: string) =>
      server.call('/v1/chat/completions', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization' } });
    const refused = await preflight('https://evil.example');
    expect(refused.status).toBe(403);
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
    const foreign = await server.call('/v1/models', { key, headers: { origin: 'https://evil.example' } });
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();

    const patched = await server.call('/api/settings', { method: 'PATCH', key: adminKey, body: { settings: { cors: { origins: ['https://app.example'] } } } });
    expect(patched.status).toBe(200);
    const allowed = await preflight('https://app.example');
    expect(allowed.status).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(allowed.headers['access-control-allow-headers']).toContain('authorization');
    expect(allowed.headers['access-control-allow-credentials']).toBeUndefined();
    expect(allowed.headers.vary).toBe('Origin');
    const actual = await server.call('/v1/models', { key, headers: { origin: 'https://app.example' } });
    expect(actual.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(actual.headers['access-control-expose-headers']).toContain('x-moonpie-request-id');
    expect((await preflight('https://evil.example')).status).toBe(403);
    // Same-origin requests need no CORS headers at all.
    const same = await server.call('/v1/models', { key, headers: { origin: `http://127.0.0.1:${server.port}` } });
    expect(same.status).toBe(200);
    expect(same.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('enforces body limits per route', async () => {
    const big = { name: 'x', scopes: ['llm'], note: 'n'.repeat(5000) };
    const refused = await server.call('/api/keys', { key: adminKey, body: big });
    expect(refused.status).toBe(413);
    expect(refused.json.error.code).toBe('payload_too_large');
    // LLM routes have their own, larger limit.
    const large = { messages: [{ role: 'user', content: 'x'.repeat(5000) }], max_tokens: 2 };
    expect((await server.call('/v1/chat/completions', { key, body: large })).status).toBe(200);
    const malformed = await server.call('/v1/chat/completions', { key, body: '{not json', headers: { 'content-type': 'application/json' } });
    expect(malformed.status).toBe(400);
    expect(malformed.json.error.type).toBe('invalid_request_error');
    expect((await server.call('/v1/chat/completions', { key, body: '[1,2]', headers: { 'content-type': 'application/json' } })).status).toBe(400);
  });
});

describe('web UI', () => {
  it('serves files, falls back to index.html for client routes, and 404s missing assets', async () => {
    const index = await server.call('/');
    expect(index.status).toBe(200);
    expect(index.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(index.headers['cache-control']).toBe('no-cache');
    expect(index.text).toContain('<title>Moon-Pie</title>');
    const asset = await server.call('/assets/app.js');
    expect(asset.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await server.call('/favicon.svg')).headers['content-type']).toBe('image/svg+xml');
    const spa = await server.call('/monitor/gpus');
    expect(spa.status).toBe(200);
    expect(spa.text).toBe(index.text);
    expect((await server.call('/assets/missing.js')).status).toBe(404);
    expect((await server.call('/api/unknown')).headers['content-type']).toContain('application/json');
  });

  it('never serves hidden files or folders, except /.well-known/', async () => {
    writeFileSync(join(webDir, '.env'), 'SECRET=hidden-value');
    mkdirSync(join(webDir, '.git'), { recursive: true });
    writeFileSync(join(webDir, '.git', 'config'), 'hidden-git-config');
    mkdirSync(join(webDir, 'assets', '.cache'), { recursive: true });
    writeFileSync(join(webDir, 'assets', '.cache', 'x.js'), 'hidden-cache');
    mkdirSync(join(webDir, '.well-known'), { recursive: true });
    writeFileSync(join(webDir, '.well-known', 'security.txt'), 'Contact: mailto:security@example.com');
    try {
      for (const path of ['/.env', '/.git/config', '/assets/.cache/x.js', '/%2eenv', '/assets/%2Ecache/x.js']) {
        const response = await server.call(path);
        expect(response.status, path).toBe(404);
        expect(response.text, path).not.toMatch(/hidden/);
      }
      expect((await server.call('/.well-known/security.txt')).text).toContain('Contact:');
    } finally {
      for (const name of ['.env', '.git', '.well-known', join('assets', '.cache')]) rmSync(join(webDir, name), { recursive: true, force: true });
    }
  });

  it('does not serve files outside the web directory', async () => {
    writeFileSync(join(webDir, '..', 'moonpie-outside-secret.txt'), 'outside');
    try {
      for (const path of ['/../moonpie-outside-secret.txt', '/%2e%2e/moonpie-outside-secret.txt', '/assets/../../moonpie-outside-secret.txt', '/..%2fmoonpie-outside-secret.txt']) {
        const response = await server.call(path);
        expect(response.text, path).not.toContain('outside');
      }
    } finally {
      rmSync(join(webDir, '..', 'moonpie-outside-secret.txt'), { force: true });
    }
  });
});

describe('listeners', () => {
  it('refuses to start when a listener address is taken', async () => {
    const port = await freePort();
    const first = await startTestServer({ config: { listeners: [{ name: 'only', host: '127.0.0.1', port, profile: 'full' }] } });
    try {
      await expect(startTestServer({ config: { listeners: [{ name: 'clash', host: '127.0.0.1', port, profile: 'full' }] } })).rejects.toThrow(/could not bind 127\.0\.0\.1/);
    } finally {
      await first.close();
    }
  });
});

describe('extensions (how the pool, generators, monitor and agents teams plug in)', () => {
  it('registers routes per profile, gets the context, and is started and stopped in order', async () => {
    const calls: string[] = [];
    const studioPort = await freePort(new Set([server.port, server.publicPort]));
    const mainPort = await freePort(new Set([server.port, server.publicPort, studioPort]));
    const extended = await startTestServer({
      config: {
        listeners: [
          { name: 'main', host: '127.0.0.1', port: mainPort, profile: 'full' },
          { name: 'images-studio', host: '127.0.0.1', port: studioPort, profile: 'studio:images' },
        ],
      },
      app: {
        extensions: [
          {
            name: 'generators',
            register(ctx) {
              calls.push(`register:${ctx.version}`);
              ctx.routes.add({ method: 'GET', path: '/', profiles: ['studio:images'], auth: 'public', handler: () => ({ studio: 'images' }) });
              ctx.routes.add({ method: 'POST', path: '/generate', profiles: ['studio:images'], auth: { scope: 'images' }, handler: (rc) => ({ legacy: true, by: rc.principal?.kind }) });
              ctx.routes.add({
                method: 'POST', path: '/v1/images/generations', profiles: ['full', 'public-api'], auth: { scope: 'images' },
                handler: (rc) => {
                  const keyId = rc.principal?.kind === 'key' ? rc.principal.key.id : null;
                  ctx.usage.recordEvent({ key_id: keyId, kind: 'image', model: 'flux', jobs: 1 });
                  return { id: 'img_1', state: 'queued', jobs_today: keyId ? ctx.usage.dayJobs(keyId) : 0 };
                },
              });
            },
            start: () => void calls.push('start'),
            stop: () => void calls.push('stop'),
          },
        ],
      },
    });
    try {
      const images = extended.createKey({ name: 'images', scopes: ['images'] }).key;
      const llm = extended.createKey({ name: 'llm' }).key;
      // The studio listener serves its own surface and nothing else.
      expect((await extended.call('/', { port: studioPort })).json).toEqual({ studio: 'images' });
      expect((await extended.call('/generate', { port: studioPort, key: images, body: {} })).json).toEqual({ legacy: true, by: 'key' });
      expect((await extended.call('/generate', { port: studioPort, key: llm, body: {} })).status).toBe(403);
      expect((await extended.call('/health', { port: studioPort })).status).toBe(200);
      expect((await extended.call('/v1/chat/completions', { port: studioPort, key: llm, body: CHAT })).status).toBe(404);
      expect((await extended.call('/api/keys', { port: studioPort, key: images })).status).toBe(404);
      expect((await extended.call('/v1/images/generations', { port: studioPort, key: images, body: {} })).status).toBe(404);
      // The unified route lives on the full listener, behind the same auth as everything else.
      expect((await extended.call('/v1/images/generations', { port: mainPort, key: images, body: {} })).json).toEqual({ id: 'img_1', state: 'queued', jobs_today: 1 });
      expect((await extended.call('/v1/images/generations', { port: mainPort, key: llm, body: {} })).json.error.code).toBe('scope_denied');
      expect((await extended.call('/generate', { port: mainPort, key: images, body: {} })).status).toBe(404);
      expect(calls).toEqual(['register:0.2.0', 'start']);
    } finally {
      await extended.close();
    }
    expect(calls).toEqual(['register:0.2.0', 'start', 'stop']);
  });
});
