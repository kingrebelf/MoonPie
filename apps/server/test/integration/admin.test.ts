import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, MoonPieApiError, type LegacyKeyImportItem } from '@moonpie/shared';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { unpackTar } from '../../src/util/tar.js';
import { CHAT, login, startTestServer, type TestServer } from '../helpers.js';

let server: TestServer;
let admin: string;

beforeAll(async () => {
  server = await startTestServer();
  admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  await server.app.ctx.users.create('owner', 'owner-password-123', 'owner');
});
afterAll(() => server.close());

describe('/api/keys', () => {
  it('creates a key, shows the secret once, and never again', async () => {
    const created = await server.call('/api/keys', {
      key: admin,
      body: { name: 'Agent fleet', scopes: ['llm', 'agents'], models: ['test-model'], rpm: 120, tpm: 50_000, max_concurrent: 4, monthly_token_quota: 1_000_000, daily_job_quota: 10, priority: 'batch', ip_allow: ['10.0.0.0/8', '2001:db8::/32'], expires_at: Date.now() / 1000 + 86400, note: 'for the nightly run' },
    });
    expect(created.status).toBe(201);
    const { key, api_key: apiKey } = created.json;
    expect(key).toMatch(/^mp_[0-9a-z]{8}_/);
    expect(apiKey).toMatchObject({ name: 'Agent fleet', scopes: ['llm', 'agents'], models: ['test-model'], rpm: 120, tpm: 50_000, max_concurrent: 4, monthly_token_quota: 1_000_000, daily_job_quota: 10, priority: 'batch', ip_allow: ['10.0.0.0/8', '2001:db8::/32'], enabled: true, legacy: false, note: 'for the nightly run', last_used_at: null });
    expect(apiKey.created_by).toMatch(/^key:/);
    const secret = key.slice(12);
    const fetched = await server.call(`/api/keys/${apiKey.id}`, { key: admin });
    expect(fetched.json).toEqual(apiKey);
    const listed = await server.call('/api/keys', { key: admin });
    expect(listed.text).not.toContain(secret);
    expect(fetched.text).not.toContain(secret);
    expect(listed.json.keys.some((entry: { id: string }) => entry.id === apiKey.id)).toBe(true);
  });

  it('validates input', async () => {
    const post = (body: unknown) => server.call('/api/keys', { key: admin, body });
    expect((await post({ name: 'x', scopes: [] })).status).toBe(400);
    expect((await post({ name: 'x', scopes: ['everything'] })).status).toBe(400);
    expect((await post({ scopes: ['llm'] })).json.error.message).toMatch(/^name:/);
    const cidr = await post({ name: 'x', scopes: ['llm'], ip_allow: ['300.1.1.1/8'] });
    expect(cidr.status).toBe(400);
    expect(cidr.json.error.message).toMatch(/not an IPv4 or IPv6/);
    expect((await server.call('/api/keys/nope0000', { key: admin })).status).toBe(404);
  });

  it('updates, disables, rotates and deletes', async () => {
    const { key, api_key: apiKey } = (await server.call('/api/keys', { key: admin, body: { name: 'lifecycle', scopes: ['llm'] } })).json;
    expect((await server.call('/v1/models', { key })).status).toBe(200);

    const patched = await server.call(`/api/keys/${apiKey.id}`, { method: 'PATCH', key: admin, body: { name: 'renamed', rpm: 9, enabled: false } });
    expect(patched.json).toMatchObject({ name: 'renamed', rpm: 9, enabled: false, scopes: ['llm'] });
    expect((await server.call('/v1/models', { key })).status).toBe(401);
    await server.call(`/api/keys/${apiKey.id}`, { method: 'PATCH', key: admin, body: { enabled: true } });

    const rotated = await server.call(`/api/keys/${apiKey.id}/rotate`, { method: 'POST', key: admin });
    expect(rotated.json.api_key).toMatchObject({ id: apiKey.id, name: 'renamed', rpm: 9 });
    expect(rotated.json.key).not.toBe(key);
    expect((await server.call('/v1/models', { key })).status).toBe(401);
    expect((await server.call('/v1/models', { key: rotated.json.key })).status).toBe(200);

    expect((await server.call(`/api/keys/${apiKey.id}`, { method: 'DELETE', key: admin })).status).toBe(204);
    expect((await server.call('/v1/models', { key: rotated.json.key })).status).toBe(401);
    expect((await server.call(`/api/keys/${apiKey.id}`, { method: 'DELETE', key: admin })).status).toBe(404);
  });

  it('reports usage per key: totals, series, per model, quota counters', async () => {
    const { key, api_key: apiKey } = server.createKey({ name: 'measured' });
    await server.call('/v1/chat/completions', { key, body: CHAT });
    await server.call('/v1/chat/completions', { key, body: { ...CHAT, stream: true } });
    await server.call('/v1/chat/completions', { key, body: { messages: [{ role: 'user', content: 'FAIL500' }] } });
    server.app.ctx.usage.recordEvent({ key_id: apiKey.id, kind: 'image', model: 'flux', jobs: 1, units: 2 });

    const usage = (await server.call(`/api/keys/${apiKey.id}/usage?range=1h`, { key: admin })).json;
    expect(usage).toMatchObject({ key_id: apiKey.id, range: '1h', bucket_seconds: 60, month_tokens: 26, day_jobs: 1 });
    expect(usage.totals).toEqual({ requests: 4, failed_requests: 1, prompt_tokens: 12, cached_tokens: 8, output_tokens: 6, jobs: 1 });
    expect(usage.series).toHaveLength(60);
    expect(usage.series.reduce((sum: number, bucket: { requests: number }) => sum + bucket.requests, 0)).toBe(4);
    expect(usage.by_model).toEqual(expect.arrayContaining([{ model: 'test-model', requests: 3, prompt_tokens: 12, cached_tokens: 8, output_tokens: 6 }, { model: 'flux', requests: 1, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0 }]));
    for (const range of ['24h', '7d', '30d']) expect((await server.call(`/api/keys/${apiKey.id}/usage?range=${range}`, { key: admin })).json.totals.requests).toBe(4);
    expect((await server.call(`/api/keys/${apiKey.id}/usage`, { key: admin })).json.range).toBe('24h');
    expect((await server.call(`/api/keys/${apiKey.id}/usage?range=1y`, { key: admin })).status).toBe(400);
  });
});

describe('legacy key import', () => {
  const legacy: LegacyKeyImportItem[] = [
    { plaintext: 'strata_Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6', scopes: ['llm', 'decisions'], name: 'Strata: laptop' },
    { plaintext: 'f'.repeat(64), scopes: ['admin'], name: 'Strata primary key' },
    { plaintext: 'flux_QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoxMjM0NTY3', scopes: ['images'], name: 'Images: site' },
  ];
  const [laptopKey, primaryKey, imagesKey] = legacy.map((item) => item.plaintext) as [string, string, string];

  it('keeps existing clients working with the scopes they had, flagged legacy, rotatable', async () => {
    const result = server.app.ctx.keys.importLegacy(legacy);
    expect(result.imported).toHaveLength(3);
    // The old keys work as they are, on both listeners, with either header.
    expect((await server.call('/v1/chat/completions', { key: laptopKey, body: CHAT })).status).toBe(200);
    expect((await server.call('/v1/chat/completions', { headers: { 'x-api-key': laptopKey }, body: CHAT, port: server.publicPort })).status).toBe(200);
    expect((await server.call('/v1/decide', { key: laptopKey, body: { state: 's', questions: { q: { type: 'noul', instructions: 'x' } } } })).status).toBe(200);
    expect((await server.call('/api/keys', { key: laptopKey })).status).toBe(403); // an extra key was never an admin
    expect((await server.call('/api/settings', { key: primaryKey })).status).toBe(200); // the primary key was
    expect((await server.call('/v1/chat/completions', { key: imagesKey, body: CHAT })).status).toBe(403);

    const listed = (await server.call('/api/keys', { key: admin })).json.keys as { name: string; legacy: boolean; prefix: string; id: string }[];
    const imported = listed.filter((entry) => entry.legacy);
    expect(imported.map((entry) => `${entry.name}|${entry.prefix}`).sort()).toEqual(['Images: site|flux_', 'Strata primary key|legacy', 'Strata: laptop|strata_']);
    // Nothing anywhere holds the plaintext.
    const dump = JSON.stringify(server.app.ctx.db.all('SELECT * FROM api_keys')) + JSON.stringify(server.app.ctx.db.all('SELECT * FROM audit_log'));
    for (const item of legacy) expect(dump).not.toContain(item.plaintext);

    const laptop = imported.find((entry) => entry.name === 'Strata: laptop')!;
    const rotated = await server.call(`/api/keys/${laptop.id}/rotate`, { method: 'POST', key: admin });
    expect(rotated.json.api_key).toMatchObject({ legacy: false, scopes: ['llm', 'decisions'] });
    expect((await server.call('/v1/models', { key: laptopKey })).status).toBe(401);
    expect((await server.call('/v1/models', { key: rotated.json.key })).status).toBe(200);
  });
});

describe('/api/settings and /api/models', () => {
  it('returns the config and applies safe changes at once', async () => {
    const before = await server.call('/api/settings', { key: admin });
    expect(before.json.restart_required).toEqual([]);
    expect(before.json.config.settings.queue.max_length).toBe(512);
    const patched = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { settings: { queue: { max_length: 77 }, logging: { level: 'warn' } } } });
    expect(patched.status).toBe(200);
    expect(patched.json.config.settings.queue).toMatchObject({ max_length: 77, heartbeat_s: 10 });
    expect(server.app.ctx.config.settings.queue.max_length).toBe(77);
    expect(server.app.ctx.log.level === 'warn' || server.app.ctx.log.level === 'silent').toBe(true);
    expect(JSON.parse(readFileSync(join(server.home, 'config.json'), 'utf8')).settings.queue.max_length).toBe(77);
    expect(statSync(join(server.home, 'config.json')).mode & 0o007).toBe(0); // not world-readable
  });

  it('refuses invalid settings and reports sections that need a restart', async () => {
    const bad = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { settings: { queue: { max_length: 'many' } } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/settings\.queue\.max_length/);
    expect(server.app.ctx.config.settings.queue.max_length).toBe(77);
    const listeners = await server.call('/api/settings', {
      method: 'PATCH', key: admin,
      body: { hosts: { 'api.example.com': 'public-api' } },
    });
    expect(listeners.json.restart_required).toEqual(['hosts']);
    // Still serving on the old configuration until restarted.
    expect((await server.call('/api/system', { key: admin, headers: { host: 'api.example.com' } })).status).toBe(200);    // A single setting read once at start is named by its path.
    const agents = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { agents: { enabled: false } } });
    expect(agents.json.restart_required).toContain('agents.enabled');
    expect((await server.call('/api/settings', { key: admin })).json.restart_required).toEqual(expect.arrayContaining(['hosts', 'agents.enabled']));
  });

  it('serves a JSON schema the UI can build forms from', async () => {
    const response = await server.call('/api/settings/schema', { key: admin });
    const schema = response.json.schema;
    expect(schema.type).toBe('object');
    expect(schema.properties.settings.properties.queue.properties.max_length).toMatchObject({ type: 'integer', minimum: 1, default: 512 });
    expect(schema.properties.settings.properties.logging.properties.level.enum).toEqual(['trace', 'debug', 'info', 'warn', 'error']);
    expect(response.json.restart_required_sections).toEqual(['listeners', 'hosts', 'web']);
  });

  it('refuses a save made against an older revision (409) and accepts the current one', async () => {
    const first = await server.call('/api/settings', { key: admin });
    const revision: string = first.json.revision;
    expect(revision).toMatch(/^[0-9a-f]{16}$/);
    // Another admin saves meanwhile.
    const other = await server.call('/api/settings', { method: 'PATCH', key: admin, headers: { 'if-match': `"${revision}"` }, body: { settings: { queue: { max_length: 91 } } } });
    expect(other.status).toBe(200);
    expect(other.json.revision).not.toBe(revision);
    // The first page saves with its stale revision: refused, with the current settings in the answer, nothing written.
    const stale = await server.call('/api/settings', { method: 'PATCH', key: admin, headers: { 'if-match': `"${revision}"` }, body: { settings: { queue: { max_length: 92 } } } });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe('conflict');
    expect(stale.json.settings.revision).toBe(other.json.revision);
    expect(stale.json.settings.config.settings.queue.max_length).toBe(91);
    // With the new revision (or none, or `*`) it saves.
    expect((await server.call('/api/settings', { method: 'PATCH', key: admin, headers: { 'if-match': `"${other.json.revision}"` }, body: { settings: { queue: { max_length: 92 } } } })).status).toBe(200);
    expect((await server.call('/api/settings', { method: 'PATCH', key: admin, headers: { 'if-match': '*' }, body: { settings: { queue: { max_length: 93 } } } })).status).toBe(200);
  });

  it('removes a key sent as null (JSON Merge Patch)', async () => {
    const added = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { hosts: { 'keep.example': 'public-api', 'gone.example': 'public-api' } } });
    expect(added.status).toBe(200);
    expect(Object.keys(added.json.config.hosts)).toEqual(expect.arrayContaining(['keep.example', 'gone.example']));
    const removed = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { hosts: { 'gone.example': null } } });
    expect(removed.status).toBe(200);
    expect(removed.json.config.hosts).toHaveProperty('keep.example');
    expect(removed.json.config.hosts).not.toHaveProperty('gone.example');
    const onDisk = JSON.parse(readFileSync(server.app.ctx.config.file, 'utf8'));
    expect(onDisk.hosts).not.toHaveProperty('gone.example');
    // A nullable setting sent as null falls back to its default (null).
    const nulled = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { models: { default_llm: null } } });
    expect(nulled.json.config.models.default_llm).toBeNull();
    await server.call('/api/settings', { method: 'PATCH', key: admin, body: { hosts: { 'keep.example': null } } });
  });

  it('names each changed setting in the audit log, and the dangerous ones it turned on', async () => {
    const saved = await server.call('/api/settings', { method: 'PATCH', key: admin, body: { agents: { allow_unsandboxed: true }, settings: { queue: { heartbeat_s: 11 } } } });
    expect(saved.status).toBe(200);
    const entry = (await server.call('/api/audit?action=settings.update&limit=1', { key: admin })).json.entries[0];
    expect(entry.detail.settings).toEqual(expect.arrayContaining(['agents.allow_unsandboxed', 'settings.queue.heartbeat_s']));
    expect(entry.detail.danger).toEqual(['agents.allow_unsandboxed']);
    await server.call('/api/settings', { method: 'PATCH', key: admin, body: { agents: { allow_unsandboxed: false }, settings: { queue: { heartbeat_s: 10 } } } });
    const back = (await server.call('/api/audit?action=settings.update&limit=1', { key: admin })).json.entries[0];
    expect(back.detail.danger).toBeUndefined();
  });

  it('adds, verifies and removes models without a restart', async () => {
    const model = { id: 'second-model', type: 'external', url: server.fake.url, slots: 1, upstream_model: 'fake-model', aliases: ['second'] };
    const added = await server.call('/api/models/second-model', { method: 'PUT', key: admin, body: model });
    expect(added.status).toBe(200);
    expect(added.json).toMatchObject({ id: 'second-model', enabled: true, slots: 1 });
    const llm = server.createKey({ name: 'llm' });
    expect((await server.call('/v1/models', { key: llm.key })).json.data.map((entry: { id: string }) => entry.id)).toEqual(['test-model', 'second-model']);
    expect((await server.call('/v1/chat/completions', { key: llm.key, body: { ...CHAT, model: 'second' } })).json.model).toBe('second-model');
    expect((await server.call('/api/models', { key: admin })).json).toMatchObject({ default_llm: 'test-model' });

    expect((await server.call('/api/models/second-model/verify', { method: 'POST', key: admin })).json).toEqual({ ok: true, checks: [{ name: 'upstream', ok: true, detail: `${server.fake.url} answers /health` }] });
    await server.call('/api/models/managed', { method: 'PUT', key: admin, body: { id: 'managed', type: 'llama-server', gguf: '/nonexistent/model.gguf', binary: '/nonexistent/llama-server', enabled: false } });
    const verify = (await server.call('/api/models/managed/verify', { method: 'POST', key: admin })).json;
    expect(verify.ok).toBe(false);
    expect(verify.checks.map((check: { name: string; ok: boolean }) => `${check.name}:${check.ok}`)).toEqual(['binary:false', 'gguf:false']);

    expect((await server.call('/api/models/second-model', { method: 'PUT', key: admin, body: { ...model, id: 'mismatch' } })).status).toBe(400);
    expect((await server.call('/api/models/clash', { method: 'PUT', key: admin, body: { ...model, id: 'clash', aliases: ['test-alias'] } })).json.error.message).toMatch(/used by both/);
    expect((await server.call('/api/models/second-model', { method: 'DELETE', key: admin })).status).toBe(204);
    expect((await server.call('/api/models/managed', { method: 'DELETE', key: admin })).status).toBe(204);
    expect((await server.call('/v1/chat/completions', { key: llm.key, body: { ...CHAT, model: 'second' } })).status).toBe(404);
    expect(server.app.ctx.replicas.listReplicas().map((replica) => replica.id)).toEqual(['test-model@external']);
  });
});

describe('/api/audit, /api/system, /api/services, /api/tunnel', () => {
  it('audits every admin action, newest first, filterable, without secrets', async () => {
    const all = (await server.call('/api/audit?limit=500', { key: admin })).json;
    const actions = new Set(all.entries.map((entry: { action: string }) => entry.action));
    for (const action of ['key.create', 'key.update', 'key.rotate', 'key.delete', 'settings.update', 'model.upsert', 'model.delete']) expect(actions, action).toContain(action);
    expect(all.entries[0].id).toBeGreaterThan(all.entries.at(-1).id);
    const created = (await server.call('/api/audit?action=key.create&limit=2', { key: admin })).json;
    expect(created.entries).toHaveLength(2);
    expect(created.entries[0]).toMatchObject({ action: 'key.create', ok: true, ip: '127.0.0.1', actor_label: 'admin' });
    expect(created.next_before).toBe(created.entries[1].id);
    const older = (await server.call(`/api/audit?action=key.create&before=${created.next_before}`, { key: admin })).json;
    expect(older.entries.every((entry: { id: number }) => entry.id < created.next_before)).toBe(true);
    const raw = JSON.stringify(server.app.ctx.db.all('SELECT * FROM audit_log'));
    expect(raw).not.toContain(admin);
    expect(raw).not.toContain('owner-password-123');
  });

  it('reports system info and supervised services', async () => {
    const info = (await server.call('/api/system', { key: admin })).json;
    expect(info).toMatchObject({ name: 'moonpie', version: '0.2.0', home: server.home, schema_version: MIGRATIONS.length, setup_complete: true });
    expect(info.listeners).toEqual([
      { name: 'main', host: '127.0.0.1', port: server.port, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: server.publicPort, profile: 'public-api' },
    ]);
    expect((await server.call('/api/services', { key: admin })).json).toEqual({ services: [] });
    expect((await server.call('/api/services/ghost/restart', { method: 'POST', key: admin })).status).toBe(404);
    expect((await server.call('/api/system/update-check', { key: admin })).json).toEqual({ current: '0.2.0', latest: null, checked: false, enabled: false, run: null });
  });

  it('reports the tunnel and refuses to start it without a token', async () => {
    expect((await server.call('/api/tunnel', { key: admin })).json).toEqual({ enabled: false, token_present: false, service: null, connections: null, quick: null });
    const start = await server.call('/api/tunnel/start', { method: 'POST', key: admin });
    expect(start.status).toBe(409);
    expect(start.json.error.message).toMatch(/secrets\/tunnel-token/);
    expect((await server.call('/api/tunnel/routes', { key: admin })).json).toEqual({ available: false, ingress: [] });
    expect((await server.call('/api/tunnel/stop', { method: 'POST', key: admin })).status).toBe(200);
  });
});

describe('shared client', () => {
  it('talks to the server with an API key and maps errors', async () => {
    const client = createClient({ baseUrl: server.base, apiKey: admin });
    const { key, api_key: apiKey } = await client.keys.create({ name: 'via client', scopes: ['llm'] });
    expect((await client.keys.get(apiKey.id)).name).toBe('via client');
    expect((await client.keys.usage(apiKey.id, '1h')).totals.requests).toBe(0);
    expect((await client.settings.get()).config.listeners).toHaveLength(2);
    expect((await client.llm.status()).replicas).toHaveLength(1);
    expect((await client.system.info()).name).toBe('moonpie');
    expect((await createClient({ baseUrl: server.base, apiKey: key }).models.list()).data[0]!.id).toBe('test-model');
    await client.keys.remove(apiKey.id);
    const failure = await client.keys.get(apiKey.id).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MoonPieApiError);
    expect(failure).toMatchObject({ status: 404, code: 'not_found' });
    expect((failure as MoonPieApiError).requestId).toMatch(/^req_/);
    const openai = await createClient({ baseUrl: server.base, apiKey: 'mp_wrong' }).models.list().catch((error: unknown) => error);
    expect(openai).toMatchObject({ status: 401, code: 'unauthorized' });
  });

  it('talks to the server with a session and attaches the CSRF token', async () => {
    const session = await login(server, 'owner', 'owner-password-123', { ip: '192.0.2.50' });
    const cookieFetch: typeof fetch = (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie: session.cookie } });
    const client = createClient({ baseUrl: server.base, session: { csrf: session.csrf }, fetch: cookieFetch });
    expect((await client.auth.me()).user.username).toBe('owner');
    const created = await client.keys.create({ name: 'from session', scopes: ['llm'] });
    expect(created.api_key.created_by).toMatch(/^user:/);
    client.setCsrf(null);
    await expect(client.keys.remove(created.api_key.id)).rejects.toMatchObject({ status: 403, code: 'csrf_failed' });
  });
});

describe('backup and restore', () => {
  it('backs up a consistent database and the config, restores them on the next start', async () => {
    const restorable = await startTestServer();
    try {
      const adminKey = restorable.createKey({ name: 'admin', scopes: ['admin'] }).key;
      await restorable.app.ctx.users.create('restorer', 'restorer-password-1', 'owner');
      const kept = restorable.createKey({ name: 'in the backup' });
      await restorable.call('/api/settings', { method: 'PATCH', key: adminKey, body: { settings: { queue: { max_length: 33 } } } });

      const backup = await restorable.call('/api/system/backup', { method: 'POST', key: adminKey });
      expect(backup.status).toBe(200);
      expect(backup.headers['content-type']).toBe('application/gzip');
      expect(backup.headers['content-disposition']).toMatch(/^attachment; filename="moonpie-backup-[\d-]+\.tar\.gz"$/);
      const entries = unpackTar(gunzipSync(backup.raw));
      expect(entries.map((entry) => entry.name)).toEqual(['manifest.json', 'db/moonpie.sqlite', 'config.json']);
      expect(JSON.parse(entries[0]!.data.toString())).toMatchObject({ app: 'moonpie', schema_version: MIGRATIONS.length, includes_secrets: false });
      expect(entries[1]!.data.subarray(0, 15).toString()).toBe('SQLite format 3');
      const withSecrets = await restorable.call('/api/system/backup?include_secrets=1', { method: 'POST', key: adminKey });
      expect(unpackTar(gunzipSync(withSecrets.raw)).map((entry) => entry.name)).toContain('secrets/master.key');

      expect(restorable.app.ctx.audit.list({ action: 'system.backup' }).entries.map((entry) => entry.detail.with_master_key)).toEqual([true, false]);

      // Changes made after the backup...
      const later = restorable.createKey({ name: 'after the backup' });
      await restorable.call('/api/settings', { method: 'PATCH', key: adminKey, body: { settings: { queue: { max_length: 44 } } } });

      expect((await restorable.call('/api/system/restore', { method: 'POST', session: await login(restorable, 'restorer', 'restorer-password-1', { ip: '192.0.2.77' }), body: Buffer.from('not an archive'), headers: { 'content-type': 'application/gzip' } })).status).toBe(400);
      const restored = await restorable.call('/api/system/restore?config=replace', { method: 'POST', session: await login(restorable, 'restorer', 'restorer-password-1', { ip: '192.0.2.77' }), body: backup.raw, headers: { 'content-type': 'application/gzip' } });
      expect(restored.json).toEqual({ restored: ['db/moonpie.sqlite', 'config.json'], skipped: [], restart_required: true });
      // ...are still there until the restart...
      expect((await restorable.call('/v1/models', { key: later.key })).status).toBe(200);
      await restorable.stopApp();
      await restorable.restartApp();
      // ...and gone after it.
      expect((await restorable.call('/v1/models', { key: later.key })).status).toBe(401);
      expect((await restorable.call('/v1/models', { key: kept.key })).status).toBe(200);
      expect(restorable.app.ctx.config.settings.queue.max_length).toBe(33);
    } finally {
      await restorable.close();
    }
  });
});
