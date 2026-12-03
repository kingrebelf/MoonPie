import { SCOPES, type Profile, type Scope } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routeScopes, type RouteDef } from '../../src/http/registry.js';
import { login } from '../helpers.js';
import { PROFILES, startFullServer, type FullServer } from './full-server.js';

/**
 * Routes that answer without a credential, by design: exactly the routes registered `auth: 'public'`. Everything else
 * declares its rule to the registry (no route authenticates in its handler), which this file checks route by route.
 * A new public route has to be added here, deliberately.
 */
const PUBLIC = new Set([
  'POST /api/auth/login',
  // Account recovery for someone who is signed out: always 202 (no account enumeration), then the email proof.
  'POST /api/auth/recover',
  'POST /api/auth/recover/complete',
  // Passwordless passkey sign-in (SEC-F04): 403 unless `settings.auth.passkeys` is `passwordless`; the passkey is the credential.
  'POST /api/auth/passkeys/login/options',
  'POST /api/auth/passkeys/login',
  'GET /api/setup/status',
  'GET /health',
  'GET /api/health',
  'GET /v1/active-model',
  'GET /avatar/health',
  'GET /docs',
  'GET /openapi.json',
  'GET /api/studio/info',
  // Desktop installers the owner chose to publish (`web.downloads_dir`); nothing is published by default.
  'GET /downloads/*',
  // Incoming webhooks: the secret token in the path is the credential; 404 unless `webhooks.enabled` (docs/WEBHOOKS.md).
  'POST /hooks/in/:token',
  // Share links (docs/SHARE-SLICES.md): the 256-bit token in the path is the credential; read-only; 404 for everything
  // unless `settings.shares.enabled`. Served where the web UI is (`full`, `public-ui`), never on `public-api`.
  'GET /s/:token',
  'GET /api/share/:token',
  'POST /api/share/:token/unlock',
  'GET /api/share/:token/items/:item/:what',
]);

const concrete = (path: string): string => path.replace(/:[A-Za-z_0-9]+/g, 'x').replace(/\*/g, 'x');
const bodyFor = (def: RouteDef): unknown => (def.method === 'GET' || def.method === 'DELETE' ? undefined : {});
const name = (def: RouteDef): string => `${def.method} ${def.path}`;

describe('every route of every profile enforces its credential', () => {
  let server: FullServer;
  let routes: { profile: Profile; def: RouteDef }[];
  const keys = new Map<string, string>();
  /** A key holding every scope except the ones named (and never `admin`, which implies all). */
  const keyWithout = (missing: readonly Scope[]): string => {
    const id = [...missing].sort().join(',');
    let key = keys.get(id);
    if (!key) {
      key = server.createKey({ name: `without-${keys.size}`, scopes: SCOPES.filter((scope) => scope !== 'admin' && !missing.includes(scope)) }).key;
      keys.set(id, key);
    }
    return key;
  };

  beforeAll(async () => {
    server = await startFullServer();
    routes = PROFILES.flatMap((profile) => server.app.ctx.routes.forProfile(profile).map((def) => ({ profile, def })));
  });
  afterAll(async () => {
    await server.close();
  });

  it('sees the whole registry: every area on the profiles it belongs to', () => {
    const on = (profile: Profile): string[] => routes.filter((entry) => entry.profile === profile).map((entry) => name(entry.def));
    expect(routes.length).toBeGreaterThan(300);
    expect(on('full')).toEqual(expect.arrayContaining(['GET /api/keys', 'GET /api/pool', 'GET /api/monitor/snapshot', 'GET /metrics', 'POST /v1/chat/completions', 'POST /v1/images/generations', 'GET /api/projects', 'GET /api/auth/whoami', 'POST /api/models/downloads']));
    // ARCHITECTURE section 4: a public-api listener has `/v1/*`, `/health`, whoami, the swarm sizing routes
    // (`/api/llm/capacity`, `/api/llm/swarms`, scope `llm`), the agent routes when exposed, and the MCP endpoint (which
    // answers 404 there until `settings.mcp.remote` is on; docs/MCP.md).
    const publicApi = on('public-api');
    expect(publicApi.filter((route) => !/^[A-Z]+ \/(v1\/|health$|api\/auth\/whoami$|api\/llm\/(capacity|swarms)$|hooks\/in\/|mcp$|api\/(projects|sessions|fleets|agents)\b)/.test(route))).toEqual([]);
    for (const profile of PROFILES.filter((candidate) => candidate.startsWith('studio:'))) {
      expect(on(profile).filter((route) => /\/api\/(keys|settings|system|auth|pool|monitor|models|audit|tunnel|services|setup|llm)\b/.test(route)), profile).toEqual([]);
    }
  });

  it('refuses an anonymous request on every route that is not deliberately public', async () => {
    const wrong: string[] = [];
    const publicSeen = new Set<string>();
    for (const { profile, def } of routes) {
      const response = await server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def) });
      if (PUBLIC.has(name(def))) {
        publicSeen.add(name(def));
        if (def.auth !== 'public') wrong.push(`${profile} ${name(def)}: listed as public but registered ${JSON.stringify(def.auth)}`);
        if (response.status >= 500) wrong.push(`${profile} ${name(def)}: ${response.status}`);
        continue;
      }
      // The registry's word is the whole truth: a route outside the list is never registered `public`.
      if (def.auth === 'public') wrong.push(`${profile} ${name(def)}: registered public but not in the allow-list`);
      // First-run routes are gone (404) once setup is complete; everything else wants a credential.
      const expected = def.auth === 'setup' ? 404 : 401;
      if (response.status !== expected) wrong.push(`${profile} ${name(def)}: anonymous got ${response.status}, expected ${expected}`);
    }
    expect(wrong).toEqual([]);
    expect([...PUBLIC].filter((route) => !publicSeen.has(route))).toEqual([]);
  }, 120_000);

  it('refuses a wrong key the same way, without saying whether the route exists for a better one', async () => {
    const wrong: string[] = [];
    for (const { profile, def } of routes) {
      if (PUBLIC.has(name(def)) || def.auth === 'setup') continue;
      const response = await server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def), key: 'mp_deadbeef_not-a-real-key-not-a-real-key-not-a-real-key' });
      if (response.status !== 401) wrong.push(`${profile} ${name(def)}: ${response.status}`);
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('refuses a key that lacks the scope of the route', async () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const { profile, def } of routes) {
      if (PUBLIC.has(name(def)) || def.auth === 'setup' || def.auth === 'authenticated') continue;
      const needed = def.auth === 'session' ? [] : (routeScopes(def.auth) ?? []);
      const response = await server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def), key: keyWithout(needed) });
      checked += 1;
      if (response.status !== 403) wrong.push(`${profile} ${name(def)} (needs ${def.auth === 'session' ? 'a session' : needed.join('|')}): ${response.status} ${response.text.slice(0, 100)}`);
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(250);
  }, 120_000);

  it('accepts the session cookie on full and public-ui listeners only, and never without the CSRF header on a state-changing route', async () => {
    await server.app.ctx.users.create('owner', 'a-long-password', 'owner');
    const fullServer = { call: (path: string, options = {}) => server.call('full', path, options) } as never;
    const session = await login(fullServer, 'owner', 'a-long-password');
    expect((await server.call('full', '/api/auth/whoami', { session })).json).toMatchObject({ kind: 'session', role: 'owner' });
    const wrong: string[] = [];
    for (const { profile, def } of routes) {
      if (PUBLIC.has(name(def)) || def.auth === 'setup') continue;
      if (profile !== 'full' && profile !== 'public-ui') {
        // A cookie is the owner UI's credential. On any other listener it is not a credential at all.
        const response = await server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def), session });
        if (response.status !== 401) wrong.push(`${profile} ${name(def)}: a session cookie got ${response.status}`);
      } else if (def.method !== 'GET') {
        const response = await server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def), session: { cookie: session.cookie } });
        if (response.status !== 403 || !response.text.includes('CSRF')) wrong.push(`${profile} ${name(def)}: cookie without CSRF got ${response.status}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('a viewer session reads the monitor and nothing else; an operator is not an admin', async () => {
    await server.app.ctx.users.create('viewer', 'a-long-password', 'viewer');
    await server.app.ctx.users.create('operator', 'a-long-password', 'operator');
    const fullServer = { call: (path: string, options = {}) => server.call('full', path, options) } as never;
    const viewer = await login(fullServer, 'viewer', 'a-long-password');
    const operator = await login(fullServer, 'operator', 'a-long-password');
    const wrong: string[] = [];
    for (const { profile, def } of routes) {
      if (profile !== 'full' || PUBLIC.has(name(def)) || def.auth === 'setup' || def.auth === 'session' || def.auth === 'authenticated') continue;
      const needed = routeScopes(def.auth) ?? [];
      const call = (session: { cookie: string; csrf: string }) => server.call(profile, concrete(def.path), { method: def.method, body: bodyFor(def), session });
      if (!needed.includes('monitor:read')) {
        const response = await call(viewer);
        if (response.status !== 403) wrong.push(`viewer ${name(def)}: ${response.status}`);
      }
      if (needed.length === 1 && needed[0] === 'admin') {
        const response = await call(operator);
        if (response.status !== 403) wrong.push(`operator ${name(def)}: ${response.status}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it('WebSocket upgrades authenticate too', async () => {
    const { request } = await import('node:http');
    const upgrade = (profile: Profile, path: string, headers: Record<string, string> = {}): Promise<number> =>
      new Promise((resolve) => {
        const req = request({ host: '127.0.0.1', port: server.ports[profile], path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
        req.on('response', (res) => resolve(res.statusCode ?? 0));
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 101);
        });
        req.on('error', () => resolve(-1));
        req.end();
      });
    for (const path of ['/api/sessions/ses_x/ws', '/api/projects/prj_x/workspace']) {
      // No credential at all: a cookie-less, key-less socket is refused before any lookup (403 for the missing same-origin proof, 401 with one).
      expect([401, 403], path).toContain(await upgrade('full', path));
      expect(await upgrade('full', path, { origin: `http://127.0.0.1:${server.ports.full}`, host: `127.0.0.1:${server.ports.full}` }), path).toBe(401);
      expect(await upgrade('full', path, { authorization: `Bearer ${keyWithout(['agents', 'projects'])}` }), path).toBe(403);
      for (const profile of PROFILES.filter((candidate) => candidate.startsWith('studio:'))) expect(await upgrade(profile, path), `${profile} ${path}`).toBe(404);
    }
    expect(await upgrade('full', '/api/keys')).toBe(404);
  });
});
