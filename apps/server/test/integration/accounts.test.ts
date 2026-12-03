import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT, login, startTestServer, type CallOptions, type TestServer } from '../helpers.js';

const PASSWORD = 'a-long-enough-password';

let server: TestServer;
let ipCounter = 0;
const freshIp = (): string => {
  ipCounter += 1;
  return `203.0.${113 + Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
type Session = { cookie: string; csrf: string };

let owner: { id: string; session: Session };

beforeAll(async () => {
  server = await startTestServer();
  const user = await server.app.ctx.users.create('boss', PASSWORD, 'owner');
  owner = { id: user.id, session: await login(server, 'boss', PASSWORD, { ip: freshIp() }) };
});
afterAll(async () => {
  await server.close();
});

const ctx = () => server.app.ctx;
let counter = 0;
async function makeUser(role: 'owner' | 'operator' | 'viewer' = 'operator') {
  counter += 1;
  const username = `member${counter}`;
  const user = await ctx().users.create(username, PASSWORD, role);
  return { ...user, username, session: await login(server, username, PASSWORD, { ip: freshIp() }) };
}
const asOwner = (options: CallOptions = {}): CallOptions => ({ session: owner.session, ip: freshIp(), ...options });
const as = (session: Session, options: CallOptions = {}): CallOptions => ({ session, ip: freshIp(), ...options });
const patch = (id: string, body: unknown, options: CallOptions = asOwner()) => server.call(`/api/auth/users/${id}`, { ...options, method: 'PATCH', body });
const auditOf = (target: string) => ctx().audit.list({ limit: 1000 }).entries.filter((entry) => entry.target === target);
/** A key made by a user, as the Keys page would make it. */
function keyOf(userId: string, input: Record<string, unknown> = {}) {
  return ctx().keys.create({ name: `k${(counter += 1)}`, scopes: ['llm'], ...input }, `user:${userId}`);
}

describe('defaults', () => {
  it('lists every account with its access and what it used', async () => {
    const member = await makeUser();
    const list = await server.call('/api/auth/users', asOwner());
    expect(list.status).toBe(200);
    const mine = list.json.users.find((user: { id: string }) => user.id === owner.id);
    expect(mine.access).toEqual({ priority: 'interactive', rank: 0, limits: { rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0 }, models: [], scopes: null });
    expect(mine.last_login_at).toEqual(expect.any(Number));
    const theirs = list.json.users.find((user: { id: string }) => user.id === member.id);
    expect(theirs.access.rank).toBe(5);
    expect(list.json.usage[member.id]).toEqual({ month_tokens: 0, day_jobs: 0, running: 0 });
  });

  it('an existing owner key keeps working unchanged', async () => {
    const key = keyOf(owner.id, { scopes: ['llm', 'admin'], priority: 'interactive' });
    const who = await server.call('/api/auth/whoami', { key: key.key });
    expect(who.status).toBe(200);
    expect(who.json.scopes).toEqual(['llm', 'admin']);
    expect(who.json.priority).toBe('interactive');
    expect(who.json.limits).toEqual({ rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0 });
    expect(who.json.account).toMatchObject({ id: owner.id, rank: 0 });
    const chat = await server.call('/v1/chat/completions', { key: key.key, body: { model: 'test-model', ...CHAT } });
    expect(chat.status).toBe(200);
  });

  it('a key with no account behind it is not capped', async () => {
    const key = server.createKey({ scopes: ['llm'], priority: 'batch', rpm: 7 });
    const who = await server.call('/api/auth/whoami', { key: key.key });
    expect(who.json.account).toBeNull();
    expect(who.json.limits.rpm).toBe(7);
  });
});

describe('roles', () => {
  it('changes a role and audits it', async () => {
    const member = await makeUser('viewer');
    const changed = await patch(member.id, { role: 'operator' });
    expect(changed.status).toBe(200);
    expect(changed.json.role).toBe('operator');
    expect(auditOf(member.id).some((entry) => entry.action === 'user.role' && entry.detail?.from === 'viewer' && entry.detail?.to === 'operator')).toBe(true);
  });

  it('never removes the last enabled owner', async () => {
    const demote = await patch(owner.id, { role: 'operator' });
    expect(demote.status).toBe(409);
    const another = await makeUser('owner');
    // With a second owner the first may step down; then the second is the last one.
    expect((await patch(another.id, { role: 'operator' })).status).toBe(200);
    expect((await patch(another.id, { role: 'owner' })).status).toBe(200);
    expect((await server.call(`/api/auth/users/${another.id}`, asOwner({ method: 'DELETE' }))).status).toBe(204);
    expect((await patch(owner.id, { disabled: true })).status).toBe(409);
  });

  it('an admin key cannot touch an owner account or make an owner', async () => {
    const admin = server.createKey({ scopes: ['admin'] });
    const member = await makeUser('viewer');
    expect((await patch(owner.id, { rank: 3 }, { key: admin.key })).status).toBe(403);
    expect((await patch(member.id, { role: 'owner' }, { key: admin.key })).status).toBe(403);
    expect((await patch(member.id, { role: 'operator' }, { key: admin.key })).status).toBe(200);
  });

  it('an operator cannot manage accounts', async () => {
    const member = await makeUser('operator');
    expect((await server.call('/api/auth/users', as(member.session))).status).toBe(403);
    expect((await patch(member.id, { rank: 0 }, as(member.session))).status).toBe(403);
  });
});

describe('disable and enable', () => {
  it('signs the account out, refuses sign-in and rests its keys until enabled', async () => {
    const member = await makeUser();
    const key = keyOf(member.id);
    const child = ctx().keys.create({ name: 'child', scopes: ['llm'] }, `key:${key.api_key.id}`);
    expect((await server.call('/api/auth/whoami', { key: child.key })).status).toBe(200);

    const off = await patch(member.id, { disabled: true });
    expect(off.status).toBe(200);
    expect(off.json.disabled).toBe(true);
    expect(off.json.disabled_at).toEqual(expect.any(Number));
    expect((await server.call('/api/auth/me', as(member.session))).status).toBe(401);
    const signIn = await server.call('/api/auth/login', { ip: freshIp(), body: { username: member.username, password: PASSWORD } });
    expect(signIn.status).not.toBe(200);
    for (const k of [key, child]) {
      const refused = await server.call('/api/auth/whoami', { key: k.key });
      expect(refused.status).toBe(401);
      expect(refused.json.error.message).toMatch(/disabled/);
    }
    expect(auditOf(member.id).some((entry) => entry.action === 'user.disable')).toBe(true);

    expect((await patch(member.id, { disabled: false })).json.disabled).toBe(false);
    expect((await server.call('/api/auth/whoami', { key: key.key })).status).toBe(200);
    expect(auditOf(member.id).some((entry) => entry.action === 'user.enable')).toBe(true);
  });

  it('an owner cannot disable their own account', async () => {
    const second = await makeUser('owner');
    expect((await patch(second.id, { disabled: true }, as(second.session))).status).toBe(409);
    await patch(second.id, { role: 'viewer' });
  });
});

describe('password reset', () => {
  it('sets a password the user must change at next sign-in', async () => {
    const member = await makeUser();
    const reset = await server.call(`/api/auth/users/${member.id}/password`, asOwner({ body: { new_password: 'handed-out-password-1' } }));
    expect(reset.status).toBe(204);
    const session = await login(server, member.username, 'handed-out-password-1', { ip: freshIp() });
    const me = await server.call('/api/auth/me', as(session));
    expect(me.json.user.must_change_password).toBe(true);
  });
});

describe('per-user access', () => {
  it('validates the patch', async () => {
    const member = await makeUser('viewer');
    expect((await patch(member.id, { rank: 12 })).status).toBe(400);
    expect((await patch(member.id, { scopes: ['llm'] })).status).toBe(400);
    expect((await patch(member.id, { color: 'red' })).status).toBe(400);
  });

  it('narrows scopes, models and class, and audits each change', async () => {
    const member = await makeUser('operator');
    const changed = await patch(member.id, { scopes: ['llm', 'images'], models: ['other-model'], priority: 'batch', rank: 9, limits: { rpm: 30 } });
    expect(changed.status).toBe(200);
    expect(changed.json.access).toMatchObject({ scopes: ['llm', 'images'], models: ['other-model'], priority: 'batch', rank: 9, limits: { rpm: 30, tpm: 0 } });
    const who = await server.call('/api/auth/whoami', as(member.session));
    expect(who.json.scopes).toEqual(['llm', 'images']);
    expect(who.json.priority).toBe('batch');
    expect(who.json.limits.rpm).toBe(30);
    expect(who.json.account).toMatchObject({ rank: 9, priority: 'batch' });
    // A route outside the narrowed scopes.
    expect((await server.call('/api/keys', as(member.session))).status).toBe(403);
    // A model outside the allow-list.
    const denied = await server.call('/v1/chat/completions', as(member.session, { body: { model: 'test-model', ...CHAT } }));
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('model_denied');
    const entry = auditOf(member.id).find((row) => row.action === 'user.access');
    expect(entry?.detail).toMatchObject({ priority: { from: 'interactive', to: 'batch' }, rank: { from: 5, to: 9 } });
  });

  it("caps the user's keys by the account", async () => {
    const member = await makeUser('operator');
    await patch(member.id, { priority: 'standard', limits: { rpm: 10, max_concurrent: 2, monthly_token_quota: 1000 }, scopes: ['llm', 'images'] });
    const key = keyOf(member.id, { scopes: ['llm', 'agents'], priority: 'interactive', rpm: 50, max_concurrent: 1 });
    const who = await server.call('/api/auth/whoami', { key: key.key });
    expect(who.json.scopes).toEqual(['llm']);
    expect(who.json.priority).toBe('standard');
    expect(who.json.limits).toMatchObject({ rpm: 10, max_concurrent: 1, monthly_token_quota: 1000 });
    // The stored key is unchanged: lifting the account's cap gives it back its own settings.
    expect(ctx().keys.get(key.api_key.id)?.priority).toBe('interactive');
  });

  it('enforces the monthly token quota over sessions and keys together', async () => {
    const member = await makeUser('operator');
    const key = keyOf(member.id);
    await patch(member.id, { limits: { monthly_token_quota: 5 } });
    // Usage of a key counts against its account.
    ctx().usage.recordEvent({ key_id: key.api_key.id, kind: 'llm', model: 'test-model', prompt_tokens: 3, output_tokens: 3 });
    expect(ctx().usage.accountMonthTokens(member.id)).toBe(6);
    const viaSession = await server.call('/v1/chat/completions', as(member.session, { body: { model: 'test-model', ...CHAT } }));
    expect(viaSession.status).toBe(429);
    expect(viaSession.json.error.code).toBe('quota_exceeded');
    const viaKey = await server.call('/v1/chat/completions', { key: key.key, body: { model: 'test-model', ...CHAT } });
    expect(viaKey.status).toBe(429);
  });

  it('enforces the account request rate on generation routes only', async () => {
    const member = await makeUser('operator');
    await patch(member.id, { limits: { rpm: 1 } });
    const first = await server.call('/v1/chat/completions', as(member.session, { body: { model: 'test-model', ...CHAT } }));
    expect(first.status).toBe(200);
    const second = await server.call('/v1/chat/completions', as(member.session, { body: { model: 'test-model', ...CHAT } }));
    expect(second.status).toBe(429);
    // Reading pages is not a generation.
    expect((await server.call('/api/auth/whoami', as(member.session))).status).toBe(200);
  });
});

describe('delete', () => {
  it('says what goes with the account, then stops and optionally removes its keys', async () => {
    const member = await makeUser();
    const key = keyOf(member.id);
    keyOf(member.id, { enabled: false });
    const impact = await server.call(`/api/auth/users/${member.id}/impact`, asOwner());
    expect(impact.status).toBe(200);
    expect(impact.json).toMatchObject({ user_id: member.id, keys: { total: 2, enabled: 1 }, jobs: { active: 0 }, last_owner: false });
    const ownerImpact = await server.call(`/api/auth/users/${owner.id}/impact`, asOwner());
    expect(ownerImpact.json.last_owner).toBe(true);

    const removed = await server.call(`/api/auth/users/${member.id}?delete_keys=true`, asOwner({ method: 'DELETE' }));
    expect(removed.status).toBe(204);
    expect(ctx().keys.get(key.api_key.id)).toBeNull();
    const entry = auditOf(member.id).find((row) => row.action === 'user.delete');
    expect(entry?.detail).toMatchObject({ keys: 2, keys_deleted: 2 });
  });

  it('without delete_keys the keys stay but stop working', async () => {
    const member = await makeUser();
    const key = keyOf(member.id);
    expect((await server.call(`/api/auth/users/${member.id}`, asOwner({ method: 'DELETE' }))).status).toBe(204);
    expect(ctx().keys.get(key.api_key.id)).not.toBeNull();
    expect((await server.call('/api/auth/whoami', { key: key.key })).status).toBe(401);
  });

  it('an owner cannot delete their own account', async () => {
    expect((await server.call(`/api/auth/users/${owner.id}`, asOwner({ method: 'DELETE' }))).status).toBe(409);
  });
});

describe('migration 12 on an existing database', () => {
  it('keeps every account and key as before and counts earlier key usage against its maker', async () => {
    const { Database } = await import('../../src/db/database.js');
    const { MIGRATIONS } = await import('../../src/db/migrations.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'mp-mig12-'));
    try {
      const db = new Database(join(dir, 'moonpie.sqlite'));
      for (const [index, migration] of MIGRATIONS.slice(0, 11).entries()) {
        db.transaction(() => {
          if (typeof migration === 'string') db.exec(migration);
          else migration(db);
          db.exec(`PRAGMA user_version = ${index + 1}`);
        });
      }
      db.run("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('usr_o', 'o', 'x', 'owner', 1), ('usr_p', 'p', 'x', 'operator', 1)");
      const key = (id: string, by: string | null) => db.run("INSERT INTO api_keys (id, key_hash, prefix, last_four, name, scopes, created_by, created_at) VALUES (?, ?, 'mp_', 'abcd', ?, '[\"llm\"]', ?, 1)", id, `h-${id}`, id, by);
      key('kp', 'user:usr_p');
      key('kchild', 'key:kp');
      key('ksys', 'system');
      for (const id of ['kp', 'kchild', 'ksys']) db.run("INSERT INTO usage_events (time, key_id, kind, prompt_tokens) VALUES (?, ?, 'llm', 10)", Date.now() / 1000, id);
      // Migration 12 and every later one run (13: the Dataset Library).
      expect(db.migrate()[0]).toBe(12);
      const owners = db.all<{ user_id: string | null; key_id: string }>('SELECT key_id, user_id FROM usage_events ORDER BY key_id');
      expect(owners).toEqual([{ key_id: 'kchild', user_id: 'usr_p' }, { key_id: 'kp', user_id: 'usr_p' }, { key_id: 'ksys', user_id: null }]);
      const row = db.get<Record<string, unknown>>("SELECT priority, queue_rank, rpm, models, scopes, disabled_at FROM users WHERE id = 'usr_p'");
      expect(row).toEqual({ priority: null, queue_rank: null, rpm: 0, models: '[]', scopes: null, disabled_at: null });
      // Run again (a restored file whose version was set back): nothing breaks or doubles.
      db.exec('PRAGMA user_version = 11');
      expect(db.migrate()[0]).toBe(12);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
