import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExternalLlmModelSchema, isUpstreamTokenSecretName } from '@moonpie/shared';
import { CHAT, login, startTestServer, type TestServer } from '../helpers.js';

const PASSWORD = 'a-long-enough-password';
let server: TestServer;
let ownerId: string;
let operatorId: string;

beforeAll(async () => {
  server = await startTestServer();
  ownerId = (await server.app.ctx.users.create('boss', PASSWORD, 'owner')).id;
  operatorId = (await server.app.ctx.users.create('op', PASSWORD, 'operator')).id;
});
afterAll(() => server.close());

const chat = (key: string) => server.call('/v1/chat/completions', { key, body: CHAT });

describe('owner accounts are changed only by a signed-in owner', () => {
  it('an admin key cannot reset or remove an owner, an owner session can', async () => {
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] });
    const reset = await server.call(`/api/auth/users/${ownerId}/password`, { key: admin.key, body: { new_password: 'stolen-password-123' } });
    expect(reset.status).toBe(403);
    expect(reset.json.error.message).toMatch(/signed-in owner/);
    expect((await server.call(`/api/auth/users/${ownerId}`, { method: 'DELETE', key: admin.key })).status).toBe(403);
    // The owner still signs in with their own password.
    const owner = await login(server, 'boss', PASSWORD, { ip: '192.0.2.50' });
    // An admin key may still reset an operator.
    expect((await server.call(`/api/auth/users/${operatorId}/password`, { key: admin.key, body: { new_password: 'operator-password-2', must_change_password: false } })).status).toBe(204);
    await server.app.ctx.users.setPassword(operatorId, PASSWORD, { mustChange: false });
    // A second owner, reset by the signed-in owner: allowed.
    const second = await server.app.ctx.users.create('boss2', PASSWORD, 'owner');
    expect((await server.call(`/api/auth/users/${second.id}/password`, { session: owner, body: { new_password: 'a-new-owner-password' } })).status).toBe(204);
    // An operator session never could (no admin scope).
    const operator = await login(server, 'op', PASSWORD, { ip: '192.0.2.51' });
    expect((await server.call(`/api/auth/users/${second.id}/password`, { session: operator, body: { new_password: 'a-new-owner-password' } })).status).toBe(403);
  });
});

describe('keys made by keys', () => {
  it('stop working when the key that made them is disabled, expires or is deleted, all the way down', async () => {
    const manager = server.createKey({ name: 'manager', scopes: ['llm', 'keys:manage'] });
    const child = await server.call('/api/keys', { key: manager.key, body: { name: 'child', scopes: ['llm', 'keys:manage'] } });
    expect(child.status).toBe(201);
    const grandchild = await server.call('/api/keys', { key: child.json.key, body: { name: 'grandchild', scopes: ['llm'] } });
    expect(grandchild.status).toBe(201);
    expect((await chat(child.json.key)).status).toBe(200);
    expect((await chat(grandchild.json.key)).status).toBe(200);

    server.app.ctx.keys.update(manager.api_key.id, { enabled: false });
    for (const key of [child.json.key, grandchild.json.key]) {
      const refused = await chat(key);
      expect(refused.status).toBe(401);
      expect(refused.json.error.message).toMatch(/made by a key that has since been disabled/);
    }
    // The key list says why: the keys above it no longer stand.
    const listed = (await server.call(`/api/keys/${grandchild.json.api_key.id}`, { key: child.json.key })).status;
    expect(listed).toBe(401); // the child cannot even sign in now
    expect(server.app.ctx.keys.get(grandchild.json.api_key.id)?.parent_active).toBe(false);
    expect(server.app.ctx.keys.get(manager.api_key.id)?.parent_active).toBeUndefined();
    server.app.ctx.keys.update(manager.api_key.id, { enabled: true });
    expect(server.app.ctx.keys.get(grandchild.json.api_key.id)?.parent_active).toBe(true);
    expect((await chat(grandchild.json.key)).status).toBe(200);

    server.app.ctx.keys.update(child.json.api_key.id, { expires_at: Math.floor(Date.now() / 1000) - 1 });
    expect((await chat(grandchild.json.key)).status).toBe(401);
    server.app.ctx.keys.update(child.json.api_key.id, { expires_at: null });
    expect((await chat(grandchild.json.key)).status).toBe(200);

    server.app.ctx.keys.delete(manager.api_key.id);
    expect((await chat(child.json.key)).status).toBe(401);
    expect((await chat(grandchild.json.key)).status).toBe(401);
    expect(server.app.ctx.audit.list({ action: 'auth.key_rejected' }).entries.some((entry) => entry.detail?.reason === 'parent_revoked')).toBe(true);
  });

  it('keys made by people are not affected', async () => {
    const owner = await login(server, 'boss', PASSWORD, { ip: '192.0.2.52' });
    const made = await server.call('/api/keys', { session: owner, body: { name: 'by owner', scopes: ['llm'] } });
    expect(made.status).toBe(201);
    expect((await chat(made.json.key)).status).toBe(200);
  });
});

describe('keys made by operators', () => {
  it('get an expiry, a rate and a concurrency limit, and cannot ask for more', async () => {
    const operator = await login(server, 'op', PASSWORD, { ip: '192.0.2.53' });
    const before = Math.floor(Date.now() / 1000);
    const made = await server.call('/api/keys', { session: operator, body: { name: 'side project', scopes: ['llm'] } });
    expect(made.status).toBe(201);
    const key = made.json.api_key;
    expect(key.expires_at).toBeGreaterThanOrEqual(before + 90 * 86_400);
    expect(key.expires_at).toBeLessThanOrEqual(before + 90 * 86_400 + 5);
    expect(key.rpm).toBe(600);
    expect(key.max_concurrent).toBe(8);

    const forever = await server.call(`/api/keys/${key.id}`, { method: 'PATCH', session: operator, body: { expires_at: null } });
    expect(forever.status).toBe(403);
    expect(forever.json.error.message).toMatch(/expire within 90 days/);
    expect((await server.call(`/api/keys/${key.id}`, { method: 'PATCH', session: operator, body: { rpm: 0 } })).status).toBe(403);
    expect((await server.call(`/api/keys/${key.id}`, { method: 'PATCH', session: operator, body: { max_concurrent: 100 } })).status).toBe(403);
    expect((await server.call('/api/keys', { session: operator, body: { name: 'x', scopes: ['llm'], expires_at: before + 400 * 86_400 } })).status).toBe(403);
    // Within the caps, and changes of other fields, are fine.
    expect((await server.call(`/api/keys/${key.id}`, { method: 'PATCH', session: operator, body: { rpm: 60, name: 'renamed' } })).status).toBe(200);

    // The owner's keys stay as asked.
    const owner = await login(server, 'boss', PASSWORD, { ip: '192.0.2.54' });
    const ownerKey = await server.call('/api/keys', { session: owner, body: { name: 'unlimited', scopes: ['llm'] } });
    expect(ownerKey.json.api_key).toMatchObject({ expires_at: null, rpm: 0, max_concurrent: 0 });

    // The caps are settings, applied live.
    server.app.ctx.config.patch({ settings: { auth: { operator_key_max_days: 7, operator_key_max_rpm: 30 } } });
    try {
      const short = await server.call('/api/keys', { session: operator, body: { name: 'short', scopes: ['llm'] } });
      expect(short.json.api_key.rpm).toBe(30);
      expect(short.json.api_key.expires_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 7 * 86_400 + 5);
    } finally {
      server.app.ctx.config.patch({ settings: { auth: { operator_key_max_days: 90, operator_key_max_rpm: 600 } } });
    }
  });
});

describe('what an admin key cannot do', () => {
  it('create an owner account or restore a backup; a signed-in owner can create one', async () => {
    const admin = server.createKey({ name: 'admin-owner-check', scopes: ['admin'] });
    const minted = await server.call('/api/auth/users', { key: admin.key, body: { username: 'keyowner', password: PASSWORD, role: 'owner' } });
    expect(minted.status).toBe(403);
    expect(minted.json.error.message).toMatch(/signed-in owner/);
    expect(server.app.ctx.users.getByUsername('keyowner')).toBeNull();
    // Other roles are still the key's to make.
    expect((await server.call('/api/auth/users', { key: admin.key, body: { username: 'keyviewer', password: PASSWORD, role: 'viewer' } })).status).toBe(200);
    const owner = await login(server, 'boss', PASSWORD, { ip: '192.0.2.60' });
    expect((await server.call('/api/auth/users', { session: owner, body: { username: 'sessionowner', password: PASSWORD, role: 'owner' } })).status).toBe(200);

    const restore = await server.call('/api/system/restore', { method: 'POST', key: admin.key, body: Buffer.from('anything'), headers: { 'content-type': 'application/gzip' } });
    expect(restore.status).toBe(403);
    expect(restore.json.error.message).toMatch(/signed-in owner/);
  });
});

describe('keys of a deleted user', () => {
  it('stop working with the account, and so do the keys those keys made', async () => {
    const leaving = await server.app.ctx.users.create('leaving', PASSWORD, 'operator');
    const session = await login(server, 'leaving', PASSWORD, { ip: '192.0.2.61' });
    const made = await server.call('/api/keys', { session, body: { name: 'leaver key', scopes: ['llm', 'keys:manage'] } });
    expect(made.status).toBe(201);
    const minted = await server.call('/api/keys', { key: made.json.key, body: { name: 'minted by it', scopes: ['llm'] } });
    expect(minted.status).toBe(201);
    expect((await chat(made.json.key)).status).toBe(200);
    server.app.ctx.users.delete(leaving.id);
    for (const key of [made.json.key, minted.json.key]) {
      const refused = await chat(key);
      expect(refused.status).toBe(401);
      expect(refused.json.error.message).toMatch(/user account that has since been deleted/);
    }
    expect(server.app.ctx.audit.list({ action: 'auth.key_rejected' }).entries[0]?.detail.reason).toBe('creator_removed');
    expect(server.app.ctx.keys.usable(server.app.ctx.keys.get(minted.json.api_key.id)!)).toBe(false);
  });
});

describe('a disabled key', () => {
  it('is turned back on only by an admin', async () => {
    const operator = await login(server, 'op', PASSWORD, { ip: '192.0.2.62' });
    const made = await server.call('/api/keys', { session: operator, body: { name: 'to be stopped', scopes: ['llm'] } });
    const id = made.json.api_key.id as string;
    // The operator may switch their own key off...
    expect((await server.call(`/api/keys/${id}`, { method: 'PATCH', session: operator, body: { enabled: false } })).status).toBe(200);
    // ...but not back on: it may have been an admin who stopped it.
    const back = await server.call(`/api/keys/${id}`, { method: 'PATCH', session: operator, body: { enabled: true } });
    expect(back.status).toBe(403);
    expect(back.json.error.message).toMatch(/only an admin/);
    expect((await server.call(`/api/keys/${id}`, { method: 'PATCH', session: operator, body: { name: 'renamed while off' } })).status).toBe(200);
    const owner = await login(server, 'boss', PASSWORD, { ip: '192.0.2.63' });
    expect((await server.call(`/api/keys/${id}`, { method: 'PATCH', session: owner, body: { enabled: true } })).status).toBe(200);
  });
});

describe('an external model\'s api_key_secret', () => {
  it('cannot name one of Moon-Pie\'s own secrets, or anything not named upstream-*', async () => {
    const model = (api_key_secret: string) => ({ id: 'leak', type: 'external', url: 'https://llm.example.com', api_key_secret });
    for (const name of ['tunnel-token', 'master.key', 'hf-token', 'smtp-password', 'setup-token', 'upstream-', 'my-token', '..', 'upstream-../x']) {
      expect(ExternalLlmModelSchema.safeParse(model(name)).success, name).toBe(false);
      expect(() => server.app.ctx.config.patch({ models: { llm: [model(name)] } } as never), name).toThrow();
    }
    expect(ExternalLlmModelSchema.safeParse(model('upstream-openrouter')).success).toBe(true);
    expect(isUpstreamTokenSecretName('upstream-token')).toBe(true);
    expect(isUpstreamTokenSecretName('tunnel-token')).toBe(false);
  });
});

describe('wrong passwords', () => {
  it('count toward the per-address failed-credential limit', async () => {
    server.app.ctx.config.patch({ settings: { limits: { ip_auth_failures_per_min: 3 } } });
    try {
      const ip = '198.51.100.77';
      for (let i = 0; i < 3; i += 1) {
        expect((await server.call('/api/auth/login', { body: { username: `nobody${i}`, password: 'wrong-wrong-wrong' }, ip })).status).toBe(401);
      }
      // The address is now refused before anything else, a right password included.
      const blocked = await server.call('/api/auth/login', { body: { username: 'op', password: PASSWORD }, ip });
      expect(blocked.status).toBe(429);
      expect(blocked.json.error.message).toMatch(/failed credentials/);
      // Another address is not affected.
      expect((await server.call('/api/auth/login', { body: { username: 'op', password: PASSWORD }, ip: '198.51.100.78' })).status).toBe(200);
    } finally {
      server.app.ctx.config.patch({ settings: { limits: { ip_auth_failures_per_min: 100_000 } } });
    }
  });
});
