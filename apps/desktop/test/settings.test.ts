import { describe, expect, it } from 'vitest';
import { applySettingsPatch, defaultSettings, migrateSettings, normalizeServerUrl } from '../src/shared/settings';
import { SETTINGS_VERSION } from '../src/shared/types';

describe('settings migration', () => {
  it('returns defaults for missing or garbage input', () => {
    for (const input of [null, undefined, 'x', 42, [], true]) {
      const r = migrateSettings(input);
      expect(r.settings).toEqual(defaultSettings());
      expect(r).toMatchObject({ from: null, migrated: false, downgraded: false });
    }
    expect(defaultSettings().version).toBe(SETTINGS_VERSION);
    expect(defaultSettings().updates).toEqual({ source: 'auto', channel: 'stable', autoDownload: true });
    expect(defaultSettings().defaults.permissionMode).toBe('ask');
    expect(defaultSettings().security.allowWeakSecretStorage).toBe(false);
  });

  it('migrates v1 (single server, flat) through v2 to the current version', () => {
    const r = migrateSettings({
      version: 1,
      serverUrl: 'https://mp.example.com/v1/',
      keyTail: 'abcd',
      model: 'qwen3.8-27b-uncensored',
      permissionMode: 'dont-ask',
      theme: 'light',
      reducedMotion: true,
      onboarded: true,
      recentFolders: ['/a', '/a', '/b'],
      sshHosts: [{ id: 'h1', name: 'box', host: 'h', username: 'u', port: 2222, auth: 'key', keyPath: '/k' }, 'junk'],
      mcpServers: [{ name: 'files', transport: 'stdio', command: 'npx' }],
    });
    expect(r).toMatchObject({ from: 1, migrated: true, downgraded: false });
    const s = r.settings;
    expect(s.version).toBe(SETTINGS_VERSION);
    expect(s.servers).toEqual([{ id: 'default', name: 'Moon-Pie server', url: 'https://mp.example.com', keyTail: 'abcd', hasKey: true, scopes: [], lastOkAt: null, updateUrl: null }]);
    expect(s.activeServerId).toBe('default');
    expect(s.onboarded).toBe(true);
    expect(s.defaults.model).toBe('qwen3.8-27b-uncensored');
    expect(s.defaults.permissionMode).toBe('bypass');
    expect(s.appearance.theme).toMatchObject({ mode: 'light', palette: 'moonpie', motion: 'reduced' });
    expect(s.recentFolders).toEqual(['/a', '/b']);
    expect(s.ssh.hosts).toEqual([{ id: 'h1', name: 'box', host: 'h', username: 'u', port: 2222, auth: 'key', keyPath: '/k', hasSecret: false, jumpHostId: null, keepaliveSec: 15, defaultCwd: null }]);
    expect(s.mcp.servers[0]).toMatchObject({ name: 'files', enabled: true, args: [], envKeys: [] });
  });

  it('a file without a version is treated as v1; no server means not onboarded', () => {
    const r = migrateSettings({ onboarded: true, model: 'm' });
    expect(r.from).toBe(1);
    expect(r.settings.onboarded).toBe(false);
    expect(r.settings.servers).toEqual([]);
    expect(r.settings.activeServerId).toBeNull();
    expect(r.settings.defaults.model).toBe('m');
    expect(r.settings.defaults.permissionMode).toBe('ask');
  });

  it('keeps valid sections of a partly invalid file', () => {
    const r = migrateSettings({
      version: SETTINGS_VERSION,
      onboarded: 'yes',
      servers: [{ id: 's1', name: 'A', url: 'http://a' }],
      activeServerId: 's1',
      defaults: { model: '', permissionMode: 'auto', contextWindow: 5, maxTurns: 80 },
      appearance: 'broken',
      sampling: { temperature: 0.4, topP: 7 },
      fleet: { defaultConcurrency: 1000 },
      permissions: { protectedPaths: 'x', workspaces: { 'local:/a': { allow: ['bash(ls)'], ask: [], deny: [] } }, autoApproveWebFetch: true },
      unknownKey: 1,
    });
    const s = r.settings;
    const d = defaultSettings();
    expect(r.migrated).toBe(false);
    expect(s.onboarded).toBe(false);
    expect(s.servers[0]).toMatchObject({ id: 's1', hasKey: false, scopes: [] });
    expect(s.defaults).toEqual({ model: d.defaults.model, permissionMode: 'auto', contextWindow: d.defaults.contextWindow, maxTurns: 80 });
    expect(s.appearance).toEqual(d.appearance);
    expect(s.sampling.temperature).toBe(0.4);
    expect(s.sampling.topP).toBeNull();
    expect(s.fleet.defaultConcurrency).toBe(4);
    expect(s.permissions.protectedPaths).toEqual(d.permissions.protectedPaths);
    expect(s.permissions.workspaces['local:/a']!.allow).toEqual(['bash(ls)']);
    expect(s.permissions.autoApproveWebFetch).toBe(true);
    expect('unknownKey' in s).toBe(false);
  });

  it('flags a newer file as downgraded and still reads it', () => {
    const r = migrateSettings({ version: 99, onboarded: true, servers: [{ id: 'a', name: 'A', url: 'http://a' }], activeServerId: 'a' });
    expect(r).toMatchObject({ from: 99, downgraded: true, migrated: true });
    expect(r.settings.version).toBe(SETTINGS_VERSION);
    expect(r.settings.onboarded).toBe(true);
  });

  it('repairs references', () => {
    const host = (id: string, jumpHostId: string | null) => ({ id, name: id, host: 'h', username: 'u', jumpHostId });
    const s = migrateSettings({ version: 2, servers: [{ id: 'a', name: 'A', url: 'http://a' }], activeServerId: 'gone', ssh: { hosts: [host('h1', 'h1'), host('h2', 'missing'), host('h3', 'h1')] }, recentFolders: Array.from({ length: 30 }, (_, i) => `/f${i}`) }).settings;
    expect(s.activeServerId).toBe('a');
    expect(s.ssh.hosts.map((h) => h.jumpHostId)).toEqual([null, null, 'h1']);
    expect(s.recentFolders).toHaveLength(12);
  });

  it('is stable: migrating the result again changes nothing', () => {
    const once = migrateSettings({ version: 1, serverUrl: 'http://x:7700', onboarded: true }).settings;
    const twice = migrateSettings(JSON.parse(JSON.stringify(once)));
    expect(twice.settings).toEqual(once);
    expect(twice.migrated).toBe(false);
  });
});

describe('applySettingsPatch', () => {
  it('merges sections one level deep and replaces arrays and model records', () => {
    const base = defaultSettings();
    base.models = { a: { contextWindow: 4096 } };
    const next = applySettingsPatch(base, { defaults: { model: 'x' }, tools: { disabled: ['bash'] }, models: { b: { vision: true } }, onboarded: true, nothing: undefined });
    expect(next.defaults).toEqual({ ...base.defaults, model: 'x' });
    expect(next.tools.disabled).toEqual(['bash']);
    expect(next.models).toEqual({ b: { vision: true } });
    expect(next.onboarded).toBe(true);
    expect(base.defaults.model).toBe(defaultSettings().defaults.model); // the base is not changed
  });
  it('re-validates: an invalid value falls back instead of being stored', () => {
    const next = applySettingsPatch(defaultSettings(), { defaults: { permissionMode: 'nope' }, computer: { maxWidth: 1 } });
    expect(next.defaults.permissionMode).toBe('ask');
    expect(next.computer.maxWidth).toBe(1280);
  });
});

describe('normalizeServerUrl', () => {
  it('adds a scheme, strips /v1 and trailing slashes', () => {
    expect(normalizeServerUrl('moonpie.example.com')).toBe('https://moonpie.example.com');
    expect(normalizeServerUrl('localhost:7700')).toBe('http://localhost:7700');
    expect(normalizeServerUrl('127.0.0.1:7700/v1/')).toBe('http://127.0.0.1:7700');
    expect(normalizeServerUrl('192.168.1.20:7700')).toBe('http://192.168.1.20:7700');
    expect(normalizeServerUrl('  https://a.b/base/v1  ')).toBe('https://a.b/base');
    expect(normalizeServerUrl('HTTP://A.B///')).toBe('http://a.b');
    expect(normalizeServerUrl('https://a.b/?q=1#x')).toBe('https://a.b');
    expect(() => normalizeServerUrl('http://')).toThrow();
  });
});
