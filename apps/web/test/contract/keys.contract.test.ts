/**
 * Every mock route of `/api/keys*`, checked against the shared zod schemas of `packages/shared/src/auth.ts` and
 * `usage.ts`, plus the rules of `apps/server/src/admin/key-routes.ts`: operators see and change only their own keys
 * and cannot grant a scope they do not hold. With `MOONPIE_LIVE_URL` set, the last block does the same round trip
 * against a real server (see `live.ts`).
 */
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { ApiKeySchema, ApiKeyWithSecretSchema, KeyUsageSchema, USAGE_RANGES } from '@moonpie/shared';
import type { ApiKey, User } from '@moonpie/shared';
import { guard } from '../../src/api/mock';
import { conforms, harness, mockState } from './harness';
import { LIVE_URL, liveEnabled, liveSession } from './live';
import { MoonPieErrorSchema } from './schemas/llm';

const Key = ApiKeySchema.strict();
const KeyList = z.strictObject({ keys: z.array(Key) });
const WithSecret = z.strictObject({ key: z.string().regex(/^mp_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}$/), api_key: Key });
const Usage = KeyUsageSchema.extend({ totals: KeyUsageSchema.shape.totals.strict() }).strict();
const BUCKETS: Record<(typeof USAGE_RANGES)[number], [number, number]> = { '1h': [60, 60], '24h': [1800, 48], '7d': [14_400, 42], '30d': [86_400, 30] };

const user = (role: User['role']): User => ({ id: `usr_${role}`, username: role, role, totp_enabled: false, created_at: 0, last_login_at: null, disabled: false, must_change_password: false, email: null, email_verified_at: null, backup_codes_left: 0 });
/** The harness with a signed-in user (the keys routes depend on who asks). */
function as(role: User['role'], flags: Parameters<typeof harness>[0] = {}) {
  const h = harness({ role, ...flags });
  mockState.user = user(role);
  return h;
}

describe('keys contract', () => {
  test('GET /api/keys and /api/keys/{id}', async () => {
    const h = as('owner');
    const list = conforms(KeyList, await h.json('/api/keys'), 'key list');
    expect(list.keys.length).toBeGreaterThanOrEqual(6);
    expect(list.keys.some((k) => k.legacy && k.created_by === null)).toBe(true);
    expect(list.keys.some((k) => !k.enabled)).toBe(true);
    const now = mockState.now();
    // times are epoch seconds, not milliseconds
    for (const k of list.keys) {
      expect(k.created_at, k.name).toBeLessThan(now + 1);
      expect(k.created_at, k.name).toBeGreaterThan(now - 5 * 365 * 86_400);
      if (k.expires_at !== null) expect(Math.abs(k.expires_at - now), k.name).toBeLessThan(5 * 365 * 86_400);
      expect(conforms(Key, await h.json(`/api/keys/${k.id}`), `key ${k.id}`)).toEqual(k);
    }
    expect(JSON.stringify(list)).not.toMatch(/mp_[a-z0-9]{8}_[A-Za-z0-9]{16,}/);
    conforms(MoonPieErrorSchema, await h.json('/api/keys/nope', { status: 404 }), 'unknown key');
    expect(conforms(KeyList, await as('owner', { empty: true }).json('/api/keys'), 'empty key list').keys).toEqual([]);
  });

  test('create (201, shown once), patch, rotate, delete (204)', async () => {
    const h = as('owner');
    const made = conforms(WithSecret, await h.json('/api/keys', { body: { name: '  laptop  ', scopes: ['llm'], rpm: 2 }, status: 201 }), 'created key');
    expect(made.api_key).toMatchObject({ name: 'laptop', scopes: ['llm'], rpm: 2, tpm: 0, max_concurrent: 0, priority: 'standard', models: [], ip_allow: [], expires_at: null, enabled: true, legacy: false, created_by: 'user:usr_owner', last_used_at: null, note: '' });
    expect(made.key.startsWith(`${made.api_key.prefix}_`)).toBe(true);
    expect(made.key.endsWith(made.api_key.last_four)).toBe(true);
    const id = made.api_key.id;
    // the secret is in no later answer
    expect(JSON.stringify(await h.json('/api/keys'))).not.toContain(made.key);

    const expires = Math.round(mockState.now() + 30 * 86_400);
    const patched = conforms(Key, await h.json(`/api/keys/${id}`, { method: 'PATCH', body: { enabled: false, expires_at: expires, note: 'n' } }), 'patched key');
    expect(patched).toMatchObject({ enabled: false, expires_at: expires, note: 'n', rpm: 2, name: 'laptop' });

    const rotated = conforms(WithSecret, await h.json(`/api/keys/${id}/rotate`, { method: 'POST' }), 'rotated key');
    expect(rotated.key).not.toBe(made.key);
    expect(rotated.api_key).toMatchObject({ id, prefix: made.api_key.prefix, legacy: false });

    const gone = await h.call('DELETE', `/api/keys/${id}`);
    expect(gone.status).toBe(204);
    expect(await gone.text()).toBe('');
    conforms(MoonPieErrorSchema, await h.json(`/api/keys/${id}`, { status: 404 }), 'deleted key');
  });

  test('rotating a legacy key makes it an ordinary Moon-Pie key', async () => {
    const h = as('owner');
    const legacy = conforms(KeyList, await h.json('/api/keys'), 'key list').keys.find((k) => k.legacy) as ApiKey;
    expect(legacy.prefix.startsWith('mp_')).toBe(false);
    const rotated = conforms(WithSecret, await h.json(`/api/keys/${legacy.id}/rotate`, { method: 'POST' }), 'rotated legacy key');
    expect(rotated.api_key).toMatchObject({ id: legacy.id, legacy: false, prefix: `mp_${legacy.id}` });
  });

  test('invalid bodies answer 400 invalid_request and name the field', async () => {
    const h = as('owner');
    for (const body of [{ scopes: ['llm'] }, { name: 'x', scopes: [] }, { name: 'x', scopes: ['nope'] }, { name: 'x', scopes: ['llm'], rpm: -1 }, { name: 'x', scopes: ['llm'], priority: 'urgent' }]) {
      const e = conforms(MoonPieErrorSchema, await h.json('/api/keys', { body, status: 400 }), JSON.stringify(body));
      expect(e.error.code).toBe('invalid_request');
      expect(e.error.message).toMatch(/^(name|scopes|rpm|priority)/);
    }
    const id = conforms(KeyList, await h.json('/api/keys'), 'key list').keys[0]?.id ?? '';
    expect(conforms(MoonPieErrorSchema, await h.json(`/api/keys/${id}`, { method: 'PATCH', body: { rpm: 1.5 }, status: 400 }), 'bad patch').error.message).toMatch(/^rpm/);
  });

  test('GET /api/keys/{id}/usage for every range', async () => {
    const h = as('owner');
    const keys = conforms(KeyList, await h.json('/api/keys'), 'key list').keys;
    const busy = keys.find((k) => k.name === 'Game tools') as ApiKey;
    for (const range of USAGE_RANGES) {
      const u = conforms(Usage, await h.json(`/api/keys/${busy.id}/usage?range=${range}`), `usage ${range}`);
      const [seconds, n] = BUCKETS[range];
      expect(u).toMatchObject({ key_id: busy.id, range, bucket_seconds: seconds });
      expect(u.series).toHaveLength(n);
      expect(u.until - u.since).toBe(n * seconds);
      expect(u.series.map((b) => b.time)).toEqual(Array.from({ length: n }, (_, i) => u.since + i * seconds));
      // totals are the sums of the series; failed requests are a part of the requests
      for (const field of ['requests', 'failed_requests', 'prompt_tokens', 'cached_tokens', 'output_tokens', 'jobs'] as const) expect(u.totals[field], field).toBe(u.series.reduce((a, b) => a + b[field], 0));
      expect(u.totals.failed_requests).toBeLessThanOrEqual(u.totals.requests);
      expect(u.by_model.reduce((a, m) => a + m.requests, 0)).toBeLessThanOrEqual(u.totals.requests);
      for (const m of u.by_model) expect(busy.models.length === 0 || busy.models.includes(m.model), m.model).toBe(true);
    }
    const day = conforms(Usage, await h.json(`/api/keys/${busy.id}/usage`), 'usage default range');
    expect(day.range).toBe('24h');
    expect(day.totals.requests).toBeGreaterThan(0);
    expect(day.month_tokens).toBeGreaterThan(0);
    // the same question gets the same answer: charts do not jump between polls
    expect(await h.json(`/api/keys/${busy.id}/usage?range=7d`)).toEqual(await h.json(`/api/keys/${busy.id}/usage?range=7d`));
    expect(conforms(MoonPieErrorSchema, await h.json(`/api/keys/${busy.id}/usage?range=1y`, { status: 400 }), 'bad range').error.code).toBe('invalid_request');
    conforms(MoonPieErrorSchema, await h.json('/api/keys/nope/usage', { status: 404 }), 'usage of an unknown key');
    // a disabled key has no traffic
    const off = keys.find((k) => !k.enabled) as ApiKey;
    expect(conforms(Usage, await h.json(`/api/keys/${off.id}/usage?range=24h`), 'idle usage').totals.requests).toBe(0);
  });

  test('an operator sees and changes only the keys they created', async () => {
    const h = as('operator');
    const all = conforms(KeyList, await as('owner').json('/api/keys'), 'owner list').keys;
    mockState.user = user('operator');
    const mine = conforms(KeyList, await h.json('/api/keys'), 'operator list').keys;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.length).toBeLessThan(all.length);
    expect(mine.every((k) => k.created_by === 'user:usr_operator')).toBe(true);
    const foreign = all.find((k) => k.created_by !== 'user:usr_operator') as ApiKey;
    // someone else's key is a 404, never a 403
    for (const [method, path, body] of [['GET', `/api/keys/${foreign.id}`], ['PATCH', `/api/keys/${foreign.id}`, { note: 'x' }], ['DELETE', `/api/keys/${foreign.id}`], ['POST', `/api/keys/${foreign.id}/rotate`], ['GET', `/api/keys/${foreign.id}/usage`]] as const) {
      const res = await h.call(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      conforms(MoonPieErrorSchema, await res.json(), `${method} ${path}`);
    }
    const made = conforms(WithSecret, await h.json('/api/keys', { body: { name: 'op key', scopes: ['llm', 'images'] }, status: 201 }), 'operator key');
    expect(made.api_key.created_by).toBe('user:usr_operator');
    conforms(Key, await h.json(`/api/keys/${made.api_key.id}`, { method: 'PATCH', body: { rpm: 30 } }), 'own key patched');
  });

  test('nobody can grant a scope they do not hold: an operator cannot make or promote an admin key', async () => {
    const h = as('operator');
    const denied = conforms(MoonPieErrorSchema, await h.json('/api/keys', { body: { name: 'root', scopes: ['llm', 'admin'] }, status: 403 }), 'admin grant');
    expect(denied.error).toMatchObject({ code: 'scope_denied', message: 'you cannot grant the admin scope' });
    const mine = conforms(KeyList, await h.json('/api/keys'), 'operator list').keys[0] as ApiKey;
    expect(conforms(MoonPieErrorSchema, await h.json(`/api/keys/${mine.id}`, { method: 'PATCH', body: { scopes: ['admin'] }, status: 403 }), 'admin promote').error.code).toBe('scope_denied');
    // every scope an operator holds can be granted
    conforms(WithSecret, await h.json('/api/keys', { body: { name: 'wide', scopes: ['llm', 'images', '3d', 'sound', 'video', 'avatar', 'voice', 'decisions', 'agents', 'projects', 'monitor:read', 'keys:manage'] }, status: 201 }), 'operator wide key');
    // an owner can
    mockState.user = user('owner');
    conforms(WithSecret, await h.json('/api/keys', { body: { name: 'root', scopes: ['admin'] }, status: 201 }), 'owner admin key');
  });

  test('a viewer is refused by the auth layer before any key route runs', () => {
    harness();
    mockState.user = user('viewer');
    for (const [method, path] of [['GET', '/api/keys'], ['POST', '/api/keys'], ['GET', '/api/keys/x/usage']] as const) expect(guard(method, path)?.status, path).toBe(403);
    mockState.user = user('operator');
    expect(guard('GET', '/api/keys')).toBeNull();
    mockState.user = null;
    expect(guard('GET', '/api/keys')?.status).toBe(401);
  });
});

describe.skipIf(!liveEnabled)(`keys contract against ${LIVE_URL || 'a real server'}`, () => {
  test('list, create, usage, patch, rotate, delete match the same schemas', async () => {
    const live = await liveSession();
    conforms(KeyList, await live.json('/api/keys'), 'live key list');
    const made = conforms(WithSecret, await live.json('/api/keys', { body: { name: `contract ${Date.now()}`, scopes: ['llm'], rpm: 2 }, status: 201 }), 'live created key');
    const id = made.api_key.id;
    try {
      expect(made.api_key.created_by).toMatch(/^user:/);
      conforms(Key, await live.json(`/api/keys/${id}`), 'live key');
      for (const range of USAGE_RANGES) {
        const u = conforms(Usage, await live.json(`/api/keys/${id}/usage?range=${range}`), `live usage ${range}`);
        const [seconds, n] = BUCKETS[range];
        expect(u.bucket_seconds).toBe(seconds);
        expect(u.series).toHaveLength(n);
      }
      conforms(Key, await live.json(`/api/keys/${id}`, { method: 'PATCH', body: { enabled: false } }), 'live patched key');
      expect(conforms(WithSecret, await live.json(`/api/keys/${id}/rotate`, { method: 'POST' }), 'live rotated key').key).not.toBe(made.key);
      expect(conforms(MoonPieErrorSchema, await live.json('/api/keys', { body: { name: 'x', scopes: [] }, status: 400 }), 'live invalid').error.code).toBe('invalid_request');
      expect(conforms(MoonPieErrorSchema, await live.json(`/api/keys/${id}/usage?range=1y`, { status: 400 }), 'live bad range').error.code).toBe('invalid_request');
    } finally {
      expect((await live.call('DELETE', `/api/keys/${id}`)).status).toBe(204);
    }
    conforms(MoonPieErrorSchema, await live.json(`/api/keys/${id}`, { status: 404 }), 'live deleted key');
  }, 30_000);
});
