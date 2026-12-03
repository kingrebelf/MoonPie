/**
 * Contract of the auth, setup and admin mock routes: every answer parses against the shared zod schema of the real
 * server's answer, and the mock's auth layer (`guard`) gives each role what `auth:` in the server's route tables gives it.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AuditEntrySchema, BackupCodesSchema, ConfigSchema, DownloadsResponseSchema, LlmModelSchema, LlmStatusSchema, MoonPieErrorSchema, ROLE_SCOPES, ServiceStatusSchema, SessionInfoSchema,
  SettingsResponseSchema, SetupStatusSchema, SystemInfoSchema, TotpSetupSchema, TunnelRoutesSchema, TunnelStatusSchema, UpdateCheckSchema, UserImpactSchema, UserListSchema, UserSchema, WhoAmISchema,
} from '@moonpie/shared';
import type { Role, User } from '@moonpie/shared';
import { guard, routeNeed } from '../../src/api/mock';
import { MOCK_SETUP_TOKEN } from '../../src/api/mock/state';
import { conforms, harness, mockState } from './harness';
import { ModelChecksumSchema, ModelDownloadListSchema, ModelDownloadSchema, RestoreResponseSchema, RestoreStatusSchema } from './schemas/admin';

const AuditPage = z.strictObject({ entries: z.array(AuditEntrySchema), next_before: z.number().nullable() });
const Registry = z.strictObject({ models: z.array(LlmModelSchema), default_llm: z.string().nullable() });
const Check = z.strictObject({ ok: z.boolean(), checks: z.array(z.strictObject({ name: z.string(), ok: z.boolean(), detail: z.string() })) });
const SchemaAnswer = z.strictObject({ schema: z.record(z.string(), z.unknown()), restart_required_sections: z.array(z.string()) });

describe('auth routes', () => {
  it('me, login, password, logout', async () => {
    const h = harness();
    conforms(SessionInfoSchema, await h.json('/api/auth/me'), 'GET /api/auth/me');
    expect((await h.call('POST', '/api/auth/password', { current_password: 'wrong-one', new_password: 'a-long-new-password' })).status).toBe(403);
    expect((await h.call('POST', '/api/auth/password', { current_password: 'right', new_password: 'short' })).status).toBe(400);
    expect((await h.call('POST', '/api/auth/password', { current_password: 'right', new_password: 'a-long-new-password' })).status).toBe(204);
    expect((await h.call('POST', '/api/auth/logout')).status).toBe(204);
    conforms(MoonPieErrorSchema, await h.json('/api/auth/me', { status: 401 }), 'me signed out');
    const bad = conforms(MoonPieErrorSchema, await h.json('/api/auth/login', { body: { username: 'owner', password: 'wrong' }, status: 401 }), 'bad login');
    expect(bad.error).toEqual({ code: 'unauthorized', message: 'wrong username, password or code' });
    const s = conforms(SessionInfoSchema, await h.json('/api/auth/login', { body: { username: 'owner', password: 'correct-horse-battery' } }), 'login');
    expect(s.user.role).toBe('owner');
    expect(s.expires_at).toBeGreaterThan(s.user.created_at);
  });

  it('asks for the second factor with param totp, and locks after repeated failures', async () => {
    const h = harness({ loggedOut: true });
    const need = conforms(MoonPieErrorSchema, await h.json('/api/auth/login', { body: { username: 'totp', password: 'secret-pw' }, status: 401 }), 'totp needed');
    expect(need.error.param).toBe('totp');
    expect((await h.call('POST', '/api/auth/login', { username: 'totp', password: 'secret-pw', totp: '12' })).status).toBe(400);
    conforms(SessionInfoSchema, await h.json('/api/auth/login', { body: { username: 'totp', password: 'secret-pw', totp: '123456' } }), 'totp login');
    await h.call('POST', '/api/auth/logout');
    let last: Response | undefined;
    for (let i = 0; i < 9; i++) last = await h.call('POST', '/api/auth/login', { username: 'viewer', password: 'wrong' });
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(conforms(MoonPieErrorSchema, await last?.json(), 'lockout').error.code).toBe('locked_out');
  });

  it('enrols and disables TOTP', async () => {
    const h = harness();
    expect((await h.call('POST', '/api/auth/totp/enable', { code: '123456' })).status).toBe(409);
    // Enrolling takes the current password.
    expect((await h.call('POST', '/api/auth/totp/setup', {})).status).toBe(400);
    expect((await h.call('POST', '/api/auth/totp/setup', { current_password: 'wrong-password' })).status).toBe(403);
    const setup = conforms(TotpSetupSchema, await h.json('/api/auth/totp/setup', { body: { current_password: 'right-password' } }), 'totp setup');
    expect(setup.otpauth_url).toContain(`secret=${setup.secret}`);
    expect((await h.call('POST', '/api/auth/totp/enable', { code: '000000' })).status).toBe(400);
    const codes = conforms(BackupCodesSchema, await h.json('/api/auth/totp/enable', { body: { code: '123456' } }), 'totp enable');
    expect(codes.backup_codes).toHaveLength(10);
    expect((await h.json<{ user: User }>('/api/auth/me')).user).toMatchObject({ totp_enabled: true, backup_codes_left: 10 });
    expect((await h.call('POST', '/api/auth/totp/disable', { password: 'wrong' })).status).toBe(403);
    // The password alone does not turn the second factor off.
    expect((await h.call('POST', '/api/auth/totp/disable', { password: 'right' })).status).toBe(401);
    expect((await h.call('POST', '/api/auth/totp/disable', { password: 'right', totp: '123456' })).status).toBe(204);
  });

  it('lists, creates and deletes users', async () => {
    const h = harness();
    const list = conforms(UserListSchema.strict(), await h.json('/api/auth/users'), 'users');
    expect(Object.keys(list.usage ?? {})).toEqual(list.users.map((u) => u.id));
    expect(list.users.map((u) => u.role)).toContain('viewer');
    const made = conforms(UserSchema, await h.json('/api/auth/users', { body: { username: 'sam', password: 'a-long-password', role: 'operator' } }), 'create user');
    expect((await h.call('POST', '/api/auth/users', { username: 'sam', password: 'a-long-password', role: 'operator' })).status).toBe(409);
    expect((await h.call('POST', '/api/auth/users', { username: 's', password: 'short', role: 'boss' })).status).toBe(400);
    const changed = conforms(UserSchema, await h.json(`/api/auth/users/${made.id}`, { method: 'PATCH', body: { rank: 2, disabled: true } }), 'update user');
    expect(changed).toMatchObject({ disabled: true, access: { rank: 2 } });
    expect((await h.call('PATCH', `/api/auth/users/${made.id}`, { rank: 10 })).status).toBe(400);
    expect((await h.call('PATCH', '/api/auth/users/usr_owner', { role: 'viewer' })).status).toBe(409);
    conforms(UserImpactSchema, await h.json(`/api/auth/users/${made.id}/impact`), 'impact');
    expect((await h.call('DELETE', `/api/auth/users/${made.id}`)).status).toBe(204);
    expect((await h.call('DELETE', `/api/auth/users/${made.id}`)).status).toBe(404);
    expect((await h.call('DELETE', '/api/auth/users/usr_owner')).status).toBe(409);
    // Sign-in sessions exist since SEC-F03 (the signed-in user's own list); an unknown auth route is still a 404.
    expect((await h.call('GET', '/api/auth/sessions')).status).toBe(200);
    expect((await h.call('GET', '/api/auth/no-such-route')).status).toBe(404);
  });
});

describe('first-run setup', () => {
  it('walks status, owner, complete', async () => {
    const h = harness({ setup: true });
    expect(mockState.user).toBeNull();
    expect(conforms(SetupStatusSchema, await h.json('/api/setup/status'), 'status')).toEqual({ setup_complete: false, allowed: true });
    expect((await h.call('POST', '/api/setup/complete')).status).toBe(409);
    expect((await h.call('POST', '/api/setup/owner', { username: 'x', password: 'short' })).status).toBe(400);
    const s = conforms(SessionInfoSchema, await h.json('/api/setup/owner', { body: { username: 'ben', password: 'a-long-password' } }), 'owner');
    expect(s.user.role).toBe('owner');
    expect((await h.call('POST', '/api/setup/owner', { username: 'ben2', password: 'a-long-password' })).status).toBe(409);
    expect(conforms(SetupStatusSchema, await h.json('/api/setup/complete', { method: 'POST' }), 'complete')).toEqual({ setup_complete: true, allowed: false });
    expect((await h.call('POST', '/api/setup/owner', { username: 'ben3', password: 'a-long-password' })).status).toBe(404);
    expect(conforms(SetupStatusSchema, await h.json('/api/setup/status'), 'status after').setup_complete).toBe(true);
  });

  it('needs the token when the request is not local', async () => {
    const h = harness({ setup: true, setupToken: true });
    expect(await h.json('/api/setup/status')).toEqual({ setup_complete: false, allowed: false });
    expect((await h.call('POST', '/api/setup/owner', { username: 'ben', password: 'a-long-password' })).status).toBe(403);
    const withToken = { 'x-moonpie-setup-token': MOCK_SETUP_TOKEN };
    expect(await (await h.call('GET', '/api/setup/status', undefined, withToken)).json()).toEqual({ setup_complete: false, allowed: true });
    expect((await h.call('POST', '/api/setup/owner', { username: 'ben', password: 'a-long-password' }, withToken)).status).toBe(200);
    expect((await h.call('POST', '/api/setup/complete', undefined, withToken)).status).toBe(200);
  });
});

describe('admin routes', () => {
  it('settings: get, schema, patch with the real validation', async () => {
    const h = harness();
    const before = conforms(SettingsResponseSchema, await h.json('/api/settings'), 'GET /api/settings');
    expect(before.restart_required).toEqual([]);
    const schema = conforms(SchemaAnswer, await h.json('/api/settings/schema'), 'schema');
    expect(schema.restart_required_sections).toEqual(['listeners', 'hosts', 'web']);
    expect(JSON.stringify(schema.schema)).toContain('Seconds between `: queue N` comments on a waiting stream.');
    const after = conforms(SettingsResponseSchema, await h.json('/api/settings', { method: 'PATCH', body: { settings: { queue: { heartbeat_s: 12 } } } }), 'PATCH');
    expect(after.config.settings.queue.heartbeat_s).toBe(12);
    expect(after.config.settings.queue.max_length).toBe(before.config.settings.queue.max_length);
    const bad = conforms(MoonPieErrorSchema, await h.json('/api/settings', { method: 'PATCH', body: { settings: { queue: { heartbeat_s: 0 } } }, status: 400 }), 'bad patch');
    expect(bad.error.code).toBe('invalid_request');
    expect(bad.error.message).toContain('settings.queue.heartbeat_s');
    const restart = conforms(SettingsResponseSchema, await h.json('/api/settings', { method: 'PATCH', body: { hosts: { 'x.example.com': 'public-api' } } }), 'restart patch');
    expect(restart.restart_required).toEqual(['hosts']);
    conforms(ConfigSchema, restart.config, 'config');
  });

  it('model registry and LLM replicas', async () => {
    const h = harness();
    const reg = conforms(Registry, await h.json('/api/models'), 'GET /api/models');
    expect(reg.models.map((m) => m.type)).toContain('external');
    const model = { id: 'tiny', type: 'external', url: 'http://127.0.0.1:9999', slots: 2 };
    conforms(LlmModelSchema, await h.json('/api/models/tiny', { method: 'PUT', body: model }), 'PUT model');
    expect((await h.call('PUT', '/api/models/other', model)).status).toBe(400);
    expect((await h.call('PUT', '/api/models/bad', { id: 'bad', type: 'external', url: 'not a url' })).status).toBe(400);
    conforms(Check, await h.json('/api/models/tiny/verify', { method: 'POST' }), 'verify');
    expect((await h.call('POST', '/api/models/nope/verify')).status).toBe(404);
    expect((await h.call('DELETE', '/api/models/tiny')).status).toBe(204);
    expect((await h.call('DELETE', '/api/models/tiny')).status).toBe(404);
    expect((await h.call('POST', '/api/models/tiny/download')).status).toBe(404);

    const status = conforms(LlmStatusSchema, await h.json('/api/llm'), 'GET /api/llm');
    const managed = status.replicas.find((r) => r.type === 'llama-server');
    const external = status.replicas.find((r) => r.type === 'external');
    conforms(LlmStatusSchema, await h.json(`/api/llm/models/${managed?.model}/start`, { body: { gpu: 1 } }), 'start');
    conforms(LlmStatusSchema, await h.json(`/api/llm/replicas/${encodeURIComponent(managed?.id ?? '')}/stop`, { method: 'POST' }), 'stop');
    expect((await h.call('POST', `/api/llm/replicas/${encodeURIComponent(external?.id ?? '')}/stop`)).status).toBe(409);
  });

  it('services, tunnel, system, backup, downloads', async () => {
    const h = harness();
    const services = conforms(z.strictObject({ services: z.array(ServiceStatusSchema) }), await h.json('/api/services'), 'services');
    conforms(ServiceStatusSchema, await h.json(`/api/services/${services.services[0]?.id}/restart`, { method: 'POST' }), 'restart');
    expect((await h.call('POST', '/api/services/nope/restart')).status).toBe(404);

    const off = conforms(TunnelStatusSchema, await h.json('/api/tunnel'), 'tunnel');
    expect(off.service).toBeNull();
    expect(conforms(TunnelRoutesSchema, await h.json('/api/tunnel/routes'), 'routes off')).toEqual({ available: false, ingress: [] });
    expect(conforms(TunnelStatusSchema, await h.json('/api/tunnel/start', { method: 'POST' }), 'start').service?.state).toBe('starting');
    expect(conforms(TunnelStatusSchema, await h.json('/api/tunnel/stop', { method: 'POST' }), 'stop').service).toBeNull();
    expect((await harness({ empty: true }).call('POST', '/api/tunnel/start')).status).toBe(409);

    conforms(SystemInfoSchema, await h.json('/api/system'), 'system');
    expect(conforms(UpdateCheckSchema, await h.json('/api/system/update-check'), 'update')).toMatchObject({ latest: null, checked: false });
    const backup = await h.call('POST', '/api/system/backup?include_secrets=1');
    expect(backup.headers.get('Content-Type')).toBe('application/gzip');
    expect(backup.headers.get('Content-Disposition')).toMatch(/^attachment; filename="moonpie-backup-[\d-]+\.tar\.gz"$/);
    expect(new Uint8Array(await backup.arrayBuffer()).slice(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
    // A restore is staged with safe defaults: the database only; the config, projects and metrics are named options.
    expect(conforms(RestoreStatusSchema, await h.json('/api/system/restore'), 'restore status')).toEqual({ pending: null, last_applied: null });
    const staged = conforms(RestoreResponseSchema, await h.json('/api/system/restore', { method: 'POST' }), 'restore');
    expect(staged).toMatchObject({ restored: ['db/moonpie.sqlite'], restart_required: true });
    expect(staged.skipped).toHaveLength(3);
    const all = conforms(RestoreResponseSchema, await h.json('/api/system/restore?config=replace&projects=1&metrics=1', { method: 'POST' }), 'restore all');
    expect(all.skipped).toEqual([]);
    expect(all.restored).toContain('config.json');
    expect((await h.call('POST', '/api/system/restore?config=maybe')).status).toBe(400);
    expect(conforms(RestoreStatusSchema, await h.json('/api/system/restore'), 'restore pending').pending?.restored).toEqual(all.restored);
    expect(await h.json('/api/system/restore', { method: 'DELETE' })).toEqual({ cancelled: true });
    expect(await h.json('/api/system/restore', { method: 'DELETE' })).toEqual({ cancelled: false });
    // Backups the server keeps itself (the schedule, "Back up to the server now"): a list, newest first.
    expect((await h.json<{ backups: { name: string }[] }>('/api/system/backups')).backups.length).toBeGreaterThan(0);

    const downloads = conforms(DownloadsResponseSchema, await h.json('/api/system/downloads'), 'downloads');
    expect(downloads.artifacts.every((a) => a.url === `/downloads/${a.name}` && /^[0-9a-f]{64}$/.test(a.sha256))).toBe(true);
    expect(conforms(DownloadsResponseSchema, await harness({ empty: true }).json('/api/system/downloads'), 'downloads empty').artifacts).toEqual([]);
  });

  it('settings schema: the extension sections are real schemas, and a bad value names its field', async () => {
    const h = harness();
    const { schema } = await h.json<{ schema: { properties: Record<string, { properties?: Record<string, unknown>; additionalProperties?: unknown }> } }>('/api/settings/schema');
    for (const section of ['pool', 'generators', 'monitor', 'agents']) expect(Object.keys(schema.properties[section]?.properties ?? {}).length, section).toBeGreaterThan(5);
    expect(Object.keys(schema.properties['pool']?.properties ?? {})).toEqual(expect.arrayContaining(['min_yield_idle_s', 'vram_slack_mb', 'park_ttl_s', 'load_retry']));
    const bad = conforms(MoonPieErrorSchema, await h.json('/api/settings', { method: 'PATCH', body: { pool: { tick_ms: 1, load_retry: { max_failures: 0 } }, generators: { max_attempts: 99 } }, status: 400 }), 'bad sections');
    expect(bad.error.message).toBe('config is not valid: pool.tick_ms: Too small: expected number to be >=50; pool.load_retry.max_failures: Too small: expected number to be >=1; generators.max_attempts: Too big: expected number to be <=5');
    const mode = conforms(MoonPieErrorSchema, await h.json('/api/settings', { method: 'PATCH', body: { agents: { sessions: { max_mode: 'nope' } } }, status: 400 }), 'bad enum');
    expect(mode.error.message).toBe('config is not valid: agents.sessions.max_mode: Invalid option: expected one of "plan"|"ask"|"auto"|"bypass"');
    const ok = conforms(SettingsResponseSchema, await h.json('/api/settings', { method: 'PATCH', body: { pool: { min_yield_idle_s: 45, load_retry: { backoff_s: 12 } }, monitor: { fast_interval_s: 3 } } }), 'good sections');
    expect((ok.config.pool as { min_yield_idle_s?: number; load_retry?: { backoff_s?: number } }).load_retry?.backoff_s).toBe(12);
  });

  it('model downloads: start, progress events, cancel, resume, refusals, checksum', async () => {
    const h = harness();
    expect(conforms(ModelDownloadListSchema, await h.json('/api/models/downloads'), 'empty list').downloads).toEqual([]);
    const refuse = async (body: Record<string, unknown>, status: number, text: RegExp): Promise<void> => {
      expect(conforms(MoonPieErrorSchema, await h.json('/api/models/downloads', { body, status }), `refused ${JSON.stringify(body)}`).error.message).toMatch(text);
    };
    await refuse({ url: 'http://huggingface.co/a/b/resolve/main/x.gguf' }, 400, /^url: only https/);
    await refuse({ url: 'https://example.com/x.gguf' }, 400, /^url: example\.com is not on the download allow-list/);
    await refuse({ url: 'https://user:pw@huggingface.co/x.gguf' }, 400, /^url: URLs with credentials/);
    await refuse({ url: 'https://huggingface.co/a/b/resolve/main/x.bin' }, 400, /^filename:/);
    await refuse({ url: 'https://huggingface.co/a/b/resolve/main/Qwen3.8-27B-Q4_K_M.gguf' }, 409, /already exists/);
    await refuse({ url: 'https://huggingface.co/a/b/resolve/main/x.gguf', sha256: 'abc' }, 400, /^sha256:/);

    const started = conforms(ModelDownloadSchema, await h.json('/api/models/downloads', { body: { url: 'https://huggingface.co/a/b/resolve/main/tiny-Q4.gguf', register: { id: 'tiny-q4' } }, status: 202 }), 'start');
    expect(started).toMatchObject({ filename: 'tiny-Q4.gguf', state: 'downloading', bytes: 0, resumable: false });
    const queued = conforms(ModelDownloadSchema, await h.json('/api/models/downloads', { body: { url: 'https://huggingface.co/a/b/resolve/main/second.gguf' }, status: 202 }), 'second');
    expect(queued).toMatchObject({ state: 'queued', queue_position: 1 });
    const events = await h.sse(`/api/models/downloads/${started.id}/events`, 1);
    expect(events[0]?.event).toBe('progress');
    conforms(ModelDownloadSchema, JSON.parse(events[0]?.data ?? '{}'), 'progress event');
    conforms(ModelDownloadSchema, await h.json(`/api/models/downloads/${started.id}`), 'one');

    const cancelled = conforms(ModelDownloadSchema, await h.json(`/api/models/downloads/${started.id}?keep_part=1`, { method: 'DELETE' }), 'cancel');
    expect(cancelled).toMatchObject({ state: 'cancelled', resumable: true });
    const resumed = conforms(ModelDownloadSchema, await h.json(`/api/models/downloads/${started.id}/resume`, { method: 'POST', status: 202 }), 'resume');
    expect(['queued', 'downloading']).toContain(resumed.state);
    expect((await h.call('POST', '/api/models/downloads/dl_nope/resume')).status).toBe(404);
    conforms(ModelDownloadSchema, await h.json(`/api/models/downloads/${queued.id}`, { method: 'DELETE' }), 'cancel queued');
    conforms(ModelDownloadSchema, await h.json(`/api/models/downloads/${queued.id}`, { method: 'DELETE' }), 'forget');
    expect(conforms(ModelDownloadListSchema, await h.json('/api/models/downloads'), 'list').downloads.map((d) => d.id)).toEqual([started.id]);

    const sum = conforms(ModelChecksumSchema, await h.json('/api/models/qwen3.8-27b/checksum', { body: {} }), 'checksum');
    expect(sum.matches).toBeNull();
    expect(conforms(ModelChecksumSchema, await h.json('/api/models/qwen3.8-27b/checksum', { body: { sha256: sum.sha256 } }), 'match').matches).toBe(true);
    expect(conforms(ModelChecksumSchema, await h.json('/api/models/qwen3.8-27b/checksum', { body: { sha256: 'f'.repeat(64) } }), 'mismatch').matches).toBe(false);
    expect((await h.call('POST', '/api/models/small/checksum', {})).status).toBe(400);
    expect((await h.call('POST', '/api/models/nope/checksum', {})).status).toBe(404);
  });

  it('whoami: what the session may do, by role', async () => {
    const owner = conforms(WhoAmISchema, await harness().json('/api/auth/whoami'), 'owner');
    expect(owner).toMatchObject({ kind: 'session', role: 'owner', priority: 'interactive' });
    expect(owner.scopes).toEqual([...ROLE_SCOPES.owner]);
    const viewer = conforms(WhoAmISchema, await harness({ role: 'viewer' }).json('/api/auth/whoami'), 'viewer');
    expect(viewer.scopes).toEqual(['monitor:read']);
    expect((await harness({ loggedOut: true }).call('GET', '/api/auth/whoami')).status).toBe(401);
  });

  it('audit log: real entries, action prefix, paging by id', async () => {
    const h = harness();
    await h.json('/api/settings', { method: 'PATCH', body: { settings: { logging: { level: 'debug' } } } });
    const first = conforms(AuditPage, await h.json('/api/audit?limit=10'), 'audit');
    expect(first.entries).toHaveLength(10);
    expect(first.entries[0]).toMatchObject({ action: 'settings.update', actor: 'user:usr_owner', actor_label: 'owner', ok: true });
    expect(first.next_before).toBe(first.entries[9]?.id);
    const second = conforms(AuditPage, await h.json(`/api/audit?limit=10&before=${first.next_before}`), 'audit page 2');
    expect(second.entries[0]?.id).toBeLessThan(first.entries[9]?.id ?? 0);
    const auth = conforms(AuditPage, await h.json('/api/audit?action=auth.&limit=500'), 'audit auth');
    expect(auth.entries.length).toBeGreaterThan(0);
    expect(auth.entries.every((e) => e.action.startsWith('auth.'))).toBe(true);
    expect(auth.next_before).toBeNull();
    const mine = conforms(AuditPage, await h.json('/api/audit?actor=user:usr_owner'), 'audit actor');
    expect(mine.entries.every((e) => e.actor === 'user:usr_owner')).toBe(true);
    conforms(AuditPage, await h.json('/api/monitor/audit?limit=5'), 'monitor audit');
  });
});

describe('the mock auth layer mirrors the server scope rules', () => {
  const as = (role: Role | null): void => {
    harness(role ? { role } : { loggedOut: true });
    expect(mockState.user?.role ?? null).toBe(role);
  };
  const status = (method: string, path: string): number => guard(method, path)?.status ?? 200;
  // [method, path, scope the real route declares] from apps/server/src/admin/*.ts and pool/index.ts.
  const ADMIN: [string, string][] = [
    ['GET', '/api/settings'], ['PATCH', '/api/settings'], ['GET', '/api/settings/schema'], ['GET', '/api/models'], ['PUT', '/api/models/x'], ['DELETE', '/api/models/x'],
    ['POST', '/api/models/x/verify'], ['POST', '/api/llm/models/x/start'], ['POST', '/api/llm/replicas/x/stop'], ['GET', '/api/audit'], ['GET', '/api/system/update-check'],
    ['POST', '/api/system/backup'], ['POST', '/api/system/restore'], ['GET', '/api/system/backups'], ['POST', '/api/system/backups'], ['DELETE', '/api/system/backups/x'],
    ['POST', '/api/system/backups/x/restore'], ['GET', '/api/system/backup/estimate'], ['POST', '/api/services/x/restart'], ['GET', '/api/tunnel'], ['POST', '/api/tunnel/start'],
    ['POST', '/api/tunnel/stop'], ['GET', '/api/tunnel/routes'], ['GET', '/api/auth/users'], ['POST', '/api/auth/users'], ['DELETE', '/api/auth/users/x'], ['POST', '/api/auth/users/x/password'],
    ['GET', '/api/mail'], ['PUT', '/api/mail/password'], ['DELETE', '/api/mail/password'], ['POST', '/api/mail/test'],
    ['POST', '/api/pool/models/x/load'], ['POST', '/api/pool/models/x/unload'], ['POST', '/api/pool/gpus/0/drain'], ['POST', '/api/pool/gpus/0/resume'], ['PATCH', '/api/pool/models/x'], ['PATCH', '/api/pool'],
  ];
  const MONITOR: [string, string][] = [['GET', '/api/pool'], ['GET', '/api/pool/switches'], ['GET', '/api/pool/events'], ['GET', '/api/llm'], ['GET', '/api/system'], ['GET', '/api/services'], ['GET', '/api/monitor/snapshot'], ['GET', '/api/monitor/audit'], ['GET', '/metrics']];
  const SESSION: [string, string][] = [['GET', '/api/auth/me'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/password'], ['POST', '/api/auth/totp/setup'], ['POST', '/api/auth/totp/enable'], ['POST', '/api/auth/totp/disable'], ['GET', '/api/system/downloads'],
    ['POST', '/api/auth/totp/backup-codes'], ['POST', '/api/auth/email'], ['POST', '/api/auth/email/verify'], ['DELETE', '/api/auth/email'], ['POST', '/api/auth/email/skip']];
  const PUBLIC: [string, string][] = [['GET', '/health'], ['GET', '/api/health'], ['POST', '/api/auth/login'], ['GET', '/api/setup/status'], ['POST', '/api/setup/owner'], ['POST', '/api/setup/complete'], ['GET', '/v1/active-model'],
    ['POST', '/api/auth/recover'], ['POST', '/api/auth/recover/complete']];

  it('signed out: 401 everywhere but the public routes', () => {
    as(null);
    for (const [m, p] of PUBLIC) expect(status(m, p), `${m} ${p}`).toBe(200);
    for (const [m, p] of [...ADMIN, ...MONITOR, ...SESSION, ['GET', '/api/keys'], ['GET', '/v1/models']] as [string, string][]) expect(status(m, p), `${m} ${p}`).toBe(401);
  });
  it('viewer: monitor:read and its own account, nothing else', () => {
    as('viewer');
    for (const [m, p] of [...MONITOR, ...SESSION, ...PUBLIC]) expect(status(m, p), `${m} ${p}`).toBe(200);
    for (const [m, p] of [...ADMIN, ['GET', '/api/keys'], ['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['GET', '/api/projects'], ['GET', '/api/sessions'], ['GET', '/v1/jobs'], ['POST', '/v1/images/generations']] as [string, string][]) {
      expect(status(m, p), `${m} ${p}`).toBe(403);
    }
    expect(guard('GET', '/api/settings')?.status).toBe(403);
  });
  it('operator: everything except admin', async () => {
    as('operator');
    for (const [m, p] of [...MONITOR, ...SESSION, ['GET', '/api/keys'], ['POST', '/api/keys'], ['GET', '/v1/models'], ['GET', '/api/projects'], ['POST', '/api/sessions/x/messages'], ['GET', '/v1/jobs'], ['POST', '/v1/decide']] as [string, string][]) {
      expect(status(m, p), `${m} ${p}`).toBe(200);
    }
    for (const [m, p] of ADMIN) expect(status(m, p), `${m} ${p}`).toBe(403);
    const denied = conforms(MoonPieErrorSchema, await guard('GET', '/api/settings')?.json(), 'scope denied');
    expect(denied.error).toEqual({ code: 'scope_denied', message: 'your role does not have the admin scope' });
  });
  it('owner: everything', () => {
    as('owner');
    for (const [m, p] of [...ADMIN, ...MONITOR, ...SESSION]) expect(status(m, p), `${m} ${p}`).toBe(200);
  });
  it('agrees with ROLE_SCOPES for every rule', () => {
    expect(routeNeed('GET', '/api/keys/abc/usage')).toBe('keys:manage');
    expect(routeNeed('POST', '/api/projects/p1/sessions')).toBe('agents');
    expect(routeNeed('GET', '/api/projects/p1/tree')).toBe('projects');
    expect(ROLE_SCOPES.viewer).toEqual(['monitor:read']);
  });
});
