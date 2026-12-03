import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localFs, MemoryStore, memorySlug, type MemorySnapshot, type MemorySyncSide } from '@moonpie/harness';
import { parseRequest } from '../src/shared/api';
import { applySettingsPatch, defaultSettings } from '../src/shared/settings';
import type { AppContext } from '../src/main/context';
import { MemorySyncService, serverMemorySide, syncKeyOf } from '../src/main/memory-sync';
import { syncSummary } from '../src/renderer/screens/MemorySyncCard';

vi.mock('electron', () => ({
  app: {}, BrowserWindow: class {}, Menu: {}, nativeImage: {}, Notification: class {}, protocol: {}, screen: {}, session: {}, shell: {}, Tray: class {}, ipcMain: {},
}));

/** A server's memory kept in a map. */
function fakeServer(items: MemorySnapshot[] = []): MemorySyncSide & { items: Map<string, MemorySnapshot> } {
  const items_ = new Map(items.map((m) => [memorySlug(m.name), m]));
  return {
    label: 'server',
    items: items_,
    list: async () => [...items_.values()],
    put: async (m) => void items_.set(memorySlug(m.name), { ...m }),
    remove: async (name) => void items_.delete(memorySlug(name)),
  };
}

describe('memory sync service', () => {
  let dir: string;
  let settings = defaultSettings();
  const logs: string[] = [];
  const ctx = () => ({ settings: { get value() { return settings; } }, log: (_level: string, message: string) => void logs.push(message) }) as unknown as AppContext;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mp-memsync-'));
    settings = applySettingsPatch(defaultSettings(), { memory: { syncServerId: 'srv1', syncAuto: false } });
    logs.length = 0;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('syncs both ways, records the base per server and key, and reports', async () => {
    const globalDir = join(dir, 'harness', 'memory');
    const local = new MemoryStore({ global: { fs: localFs, dir: globalDir } });
    await local.write('global', { name: 'Editor', description: 'vim', type: 'user', content: 'vim', updated: '2026-11-01T00:00:00.000Z' });
    const server = fakeServer([{ name: 'Ports', description: 'ports', type: 'project', content: '8080', updated: '2026-11-02T00:00:00.000Z' }]);
    const svc = new MemorySyncService({ ctx: ctx(), auth: () => ({ url: 'http://x', apiKey: 'mp_ab12cd34_secretsecretsecret' }), serverName: () => 'Home', remote: () => server, globalDir, now: () => 1234 });

    expect(await svc.status()).toMatchObject({ serverId: 'srv1', serverName: 'Home', lastSyncAt: null, running: false });
    const status = await svc.run();
    expect(status.lastSyncAt).toBe(1234);
    expect(status.lastReport).toMatchObject({ pushed: ['Editor'], pulled: ['Ports'], conflicts: [] });
    expect((await local.read('global', 'Ports'))?.content).toBe('8080');
    expect(server.items.get('editor')?.content).toBe('vim');

    const saved = JSON.parse(await readFile(join(dir, 'harness', 'memory-sync.json'), 'utf8'));
    expect(Object.keys(saved.entries)).toEqual(['srv1:ab12cd34']);
    // The key itself is never written down.
    expect(JSON.stringify(saved)).not.toContain('secretsecret');

    // Deleted here after a sync: the next sync deletes it on the server.
    await local.delete('global', 'Editor');
    const again = await svc.run();
    expect(again.lastReport?.deletedRemote).toEqual(['Editor']);
    expect(server.items.has('editor')).toBe(false);
  });

  it('keeps both versions on a conflict', async () => {
    const globalDir = join(dir, 'memory');
    const local = new MemoryStore({ global: { fs: localFs, dir: globalDir } });
    await local.write('global', { name: 'Style', description: 'd', type: 'user', content: 'tabs', updated: '2026-11-05T00:00:00.000Z' });
    const server = fakeServer([{ name: 'Style', description: 'd', type: 'user', content: 'spaces', updated: '2026-11-01T00:00:00.000Z' }]);
    const svc = new MemorySyncService({ ctx: ctx(), auth: () => ({ url: 'http://x', apiKey: null }), serverName: () => null, remote: () => server, globalDir });
    const status = await svc.run();
    expect(status.lastReport?.conflicts).toEqual([{ name: 'Style', winner: 'local', copy: 'Style (conflict, server 2026-11-01)' }]);
    expect(server.items.get('style')?.content).toBe('tabs');
    expect((await local.read('global', 'Style (conflict, server 2026-11-01)'))?.content).toBe('spaces');
    expect(syncSummary(status.lastReport)).toEqual([{ icon: 'merge', text: '1 conflict, both kept' }]);
    expect(syncSummary({ pushed: ['a', 'b'], pulled: ['c'], deletedLocal: ['d'], deletedRemote: [], conflicts: [], unchanged: 0 }).map((p) => p.text)).toEqual(['2 sent', '1 received', '1 deleted']);
    expect(syncSummary({ pushed: [], pulled: [], deletedLocal: [], deletedRemote: [], conflicts: [], unchanged: 1, failed: [{ name: 'x', error: 'too long' }] })).toEqual([{ icon: 'alert', text: '1 not synced', title: 'x: too long' }]);
  });

  it('reports a failure in the status and needs a server', async () => {
    const svc = new MemorySyncService({
      ctx: ctx(),
      auth: () => ({ url: 'http://x', apiKey: null }),
      serverName: () => null,
      remote: () => ({ label: 'server', list: async () => { throw new Error('offline'); }, put: async () => {}, remove: async () => {} }),
      globalDir: join(dir, 'memory'),
    });
    await expect(svc.run()).rejects.toThrow('offline');
    expect((await svc.status()).lastError).toBe('offline');
    settings = applySettingsPatch(settings, { memory: { syncServerId: null } });
    await expect(svc.run()).rejects.toThrow(/Choose a server/);
  });

  it('names bases by server and key id without the key', () => {
    expect(syncKeyOf('s', 'mp_abcd1234_xyz')).toBe('s:abcd1234');
    expect(syncKeyOf('s', null)).toBe('s:nokey');
    const legacy = syncKeyOf('s', 'legacy-secret-value');
    expect(legacy).toMatch(/^s:h[0-9a-f]{12}$/);
    expect(legacy).not.toContain('legacy');
  });
});

describe('server memory side', () => {
  it('lists with content, puts with the name in the body and deletes by query', async () => {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const body = method === 'GET' ? { items: [{ name: 'A', description: 'd', type: 'user', file: 'a.md', hash: 'h', content: 'x', updated: '2026-01-01T00:00:00.000Z' }] } : method === 'DELETE' ? { deleted: true } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const side = serverMemorySide({ url: 'http://srv', apiKey: 'mp_ab12cd34_k' }, fetchImpl);
    expect(await side.list()).toEqual([{ name: 'A', description: 'd', type: 'user', content: 'x', updated: '2026-01-01T00:00:00.000Z' }]);
    await side.put({ name: 'B b', description: 'd', type: 'project', content: 'y' });
    await side.remove('B b');
    expect(calls[0]!.url).toBe('http://srv/api/agents/memory?content=1');
    expect(calls[1]).toMatchObject({ method: 'PUT', url: 'http://srv/api/agents/memory/item', body: { name: 'B b', type: 'project', content: 'y' } });
    expect(calls[2]!.method).toBe('DELETE');
    expect(calls[2]!.url).toMatch(/\/api\/agents\/memory\/item\?name=B(\+|%20)b$/);
  });

  it('explains a server without the memory API', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: { code: 'http_404', message: 'not found' } }), { status: 404, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    await expect(serverMemorySide({ url: 'http://srv', apiKey: null }, fetchImpl).list()).rejects.toThrow(/no memory API|not found/);
  });
});

describe('memory channels and settings', () => {
  it('validates the new channels', () => {
    expect(() => parseRequest('memory.search', { ref: { scope: 'global' }, query: 'build' })).not.toThrow();
    expect(() => parseRequest('memory.search', { ref: { scope: 'global' }, query: 'x'.repeat(600) })).toThrow();
    expect(() => parseRequest('memory.deleteMany', { ref: { scope: 'global' }, names: ['a', 'b'] })).not.toThrow();
    expect(() => parseRequest('memory.deleteMany', { ref: { scope: 'global' }, names: [] })).toThrow();
    expect(() => parseRequest('memory.sync.run', {})).not.toThrow();
    expect(() => parseRequest('settings.update', { memory: { syncServerId: 'abc', syncAuto: true } })).not.toThrow();
  });

  it('keeps sync settings when only auto-memory changes', () => {
    const s = applySettingsPatch(defaultSettings(), { memory: { syncServerId: 'abc', syncAuto: true } });
    const t = applySettingsPatch(s, { memory: { auto: false } });
    expect(t.memory).toEqual({ auto: false, syncServerId: 'abc', syncAuto: true, saveBeforeCompaction: true, sessionRecall: true });
    expect(defaultSettings().memory).toEqual({ auto: true, syncServerId: null, syncAuto: false, saveBeforeCompaction: true, sessionRecall: true });
  });
});
