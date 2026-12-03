import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { ApiError, onUnauthorized } from '../../src/api/http';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';

// The real client, through the real fetch interceptor (auth layer included): the auth, settings and admin surface.
beforeAll(() => {
  installMock();
});
afterAll(() => {
  stopWorld();
});

describe('mock server through the typed client', () => {
  it('starts signed in as the owner and answers every admin read', async () => {
    const me = await api.auth.me();
    expect(me?.user.role).toBe('owner');
    const results = await Promise.all([
      api.setup.status(), api.settings.get(), api.settings.schema(), api.registry.list(), api.llm.status(), api.tunnel.status(), api.tunnel.routes(), api.services.list(),
      api.audit.list({ action: 'auth.' }), api.system.info(), api.system.updateCheck(), api.system.downloads(), api.auth.users.list(), api.pool.snapshot(),
    ]);
    for (const r of results) expect(r).toBeDefined();
    expect((await api.setup.status()).setup_complete).toBe(true);
    expect((await api.system.downloads()).configured).toBe(true);
  });

  it('saves settings as a deep partial and reports what needs a restart', async () => {
    const before = await api.settings.get();
    const after = await api.settings.patch({ settings: { logging: { level: 'debug' } } });
    expect(after.config.settings.logging.level).toBe('debug');
    expect(after.config.settings.logging.retention_days).toBe(before.config.settings.logging.retention_days);
    expect(after.restart_required).toEqual([]);
    await expect(api.settings.patch({ settings: { logging: { level: 'loud' } } })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    const listeners = [...after.config.listeners, { name: 'extra', host: '127.0.0.1', port: 7799, profile: 'public-api' as const }];
    expect((await api.settings.patch({ listeners })).restart_required).toEqual(['listeners']);
    await expect(api.settings.patch({ listeners: [...listeners, { name: 'extra', host: '127.0.0.1', port: 7798, profile: 'full' as const }] })).rejects.toMatchObject({ status: 400 });
    const audit = await api.audit.list({ action: 'settings.', limit: 1 });
    expect(audit.entries[0]).toMatchObject({ action: 'settings.update', actor_label: 'owner' });
  });

  it('edits the model registry and downloads a backup', async () => {
    const model = await api.registry.upsert({ id: 'tiny', type: 'external', url: 'http://127.0.0.1:9000' });
    expect(model).toMatchObject({ id: 'tiny', slots: 1, enabled: true });
    expect((await api.registry.verify('tiny')).ok).toBe(true);
    expect((await api.settings.get()).config.models.llm.some((m) => m.id === 'tiny')).toBe(true);
    await api.registry.remove('tiny');
    await expect(api.registry.verify('tiny')).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
    const { blob, filename } = await api.system.backup({ include_secrets: true, include_metrics: true });
    expect(filename).toMatch(/^moonpie-backup-.*\.tar\.gz$/);
    expect(blob.size).toBeGreaterThan(100);
    expect((await api.system.restoreStatus()).pending).toBeNull();
    const staged = await api.system.restore(new Uint8Array([0x1f, 0x8b]), { config: 'replace' });
    expect(staged).toMatchObject({ restart_required: true, restored: ['db/moonpie.sqlite', 'config.json'] });
    expect(staged.skipped.length).toBe(2);
    expect((await api.system.restoreStatus()).pending?.restored).toEqual(staged.restored);
    expect((await api.system.cancelRestore()).cancelled).toBe(true);
    expect((await api.system.restoreStatus()).pending).toBeNull();
  });

  it('enforces sign-in and roles, and tells the shell about a 401', async () => {
    let told = 0;
    const off = onUnauthorized(() => { told++; });
    await api.auth.logout();
    expect(await api.auth.me()).toBeNull();
    await expect(api.settings.get()).rejects.toMatchObject({ status: 401 });
    expect(told).toBe(1);
    await expect(api.auth.login({ username: 'owner', password: 'wrong' })).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(told).toBe(1);
    const need = await api.auth.login({ username: 'totp', password: 'secret' }).catch((e: unknown) => e);
    expect(need).toBeInstanceOf(ApiError);
    expect((need as ApiError).param).toBe('totp');
    expect((await api.auth.login({ username: 'totp', password: 'secret', totp: '123456' })).user.username).toBe('totp');
    // An operator: read-only views work, admin routes answer 403 scope_denied.
    expect((await api.services.list()).length).toBeGreaterThan(0);
    await expect(api.settings.get()).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
    await expect(api.pool.drainGpu(0)).rejects.toMatchObject({ status: 403 });
    await expect(api.auth.users.list()).rejects.toMatchObject({ status: 403 });
    await api.auth.logout();
    expect((await api.auth.login({ username: 'viewer', password: 'secret' })).user.role).toBe('viewer');
    expect((await api.system.info()).name).toBe('moonpie');
    await expect(api.keys.list()).rejects.toMatchObject({ status: 403 });
    await api.auth.changePassword({ current_password: 'secret', new_password: 'a-much-longer-one' });
    await api.auth.logout();
    off();
    expect((await api.auth.login({ username: 'owner', password: 'secret' })).user.role).toBe('owner');
  });
});
