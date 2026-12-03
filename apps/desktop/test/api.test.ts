import { describe, expect, it, vi } from 'vitest';
import { ZodError, z } from 'zod';
import { api, CHANNELS, isChannel, parseRequest, SettingsPatchSchema, type Channel } from '../src/shared/api';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

const ok = (ch: Channel, payload: unknown) => expect(() => parseRequest(ch, payload)).not.toThrow();
const bad = (ch: Channel, payload: unknown) => expect(() => parseRequest(ch, payload)).toThrow(ZodError);
const local = { kind: 'local', cwd: '/tmp/x' };

describe('IPC contract', () => {
  it('has a zod schema for every channel', () => {
    expect(CHANNELS.length).toBeGreaterThan(90);
    for (const ch of CHANNELS) expect(api[ch].schema).toBeInstanceOf(z.ZodType);
  });

  it('isChannel only accepts own keys', () => {
    expect(isChannel('sessions.send')).toBe(true);
    for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'nope', 5, null, undefined, {}]) expect(isChannel(k)).toBe(false);
  });

  it('accepts representative valid payloads', () => {
    ok('app.bootstrap', undefined);
    ok('app.bootstrap', null);
    ok('app.window', { action: 'minimize' });
    ok('sessions.create', { env: local });
    ok('sessions.create', { env: { kind: 'ssh', hostId: 'h1', cwd: '~' }, permissionMode: 'auto', model: 'qwen3.8-27b' });
    ok('sessions.create', { env: { kind: 'project', serverId: 's', projectId: 'p', projectName: 'P' } });
    ok('sessions.send', { sessionId: 'a', text: 'hi', attachments: [{ kind: 'image', name: 'a.png', mimeType: 'image/png', dataBase64: 'aGk=' }, { kind: 'file', name: 'f', path: '/x' }, { kind: 'text', name: 't', text: 'x' }] });
    ok('sessions.permission', { sessionId: 'a', requestId: 'r', response: { decision: 'allow_always', scope: 'workspace', rule: 'bash(npm test:*)' } });
    ok('servers.test', { url: 'http://127.0.0.1:7700', apiKey: 'mp_x' });
    ok('servers.test', { serverId: 'abc' });
    ok('ssh.save', { name: 'box', host: 'build.example.com', port: 22, username: 'dev', auth: 'key', keyPath: '/home/me/.ssh/id', jumpHostId: null, keepaliveSec: 15, defaultCwd: null, secret: 'pw' });
    ok('ssh.save', { name: 'v6', host: '[::1]', port: 2222, username: 'dev', auth: 'agent', keyPath: null, jumpHostId: null, keepaliveSec: 0, defaultCwd: null });
    ok('mcp.save', { name: 'files', transport: 'stdio', command: 'npx', args: ['-y', 'x'], cwd: null, url: null, enabled: true, env: { TOKEN: 'x' }, envKeys: ['TOKEN'], headerKeys: [] });
    ok('fleet.create', { name: 'f', tasks: [{ label: 'a', prompt: 'do', env: local }], concurrency: 4, model: 'm', permissionMode: 'auto' });
    ok('settings.update', { defaults: { model: 'x' }, appearance: { theme: { v: 1, mode: 'light', palette: 'aurora' }, bg: { dark: '#0a0920', light: '#f7efe0' } }, security: { allowWeakSecretStorage: true } });
    ok('memory.list', { scope: 'global' });
    ok('memory.list', { scope: 'project', env: local });
    ok('skills.create', { name: 'my-skill', description: 'd', template: 'blank' });
    ok('app.saveUi', { state: { route: 'fleet', panel: true, n: 1, x: null } });
  });

  it('rejects wrong types and unknown shapes', () => {
    bad('app.window', { action: 'explode' });
    bad('sessions.create', { env: { kind: 'local', cwd: 5 } });
    bad('sessions.create', { env: { kind: 'docker', cwd: '/x' } });
    bad('sessions.create', { env: { kind: 'ssh', cwd: '/x' } });
    bad('sessions.create', {});
    bad('sessions.send', { sessionId: '', text: 'x' });
    bad('sessions.send', { sessionId: 'a' });
    bad('sessions.permission', { sessionId: 'a', requestId: 'r', response: { decision: 'yes' } });
    bad('sessions.setMode', { sessionId: 'a', mode: 'yolo' });
    bad('fleet.create', { name: 'f', tasks: [], concurrency: 4, model: 'm', permissionMode: 'auto' });
    bad('fleet.create', { name: 'f', tasks: [{ label: 'a', prompt: 'x', env: local }], concurrency: 0, model: 'm', permissionMode: 'auto' });
    bad('fleet.create', { name: 'f', tasks: [{ label: 'a', prompt: 'x', env: local }], concurrency: 65, model: 'm', permissionMode: 'auto' });
    bad('app.saveUi', { state: { x: { nested: true } } });
    bad('approvals.resolve', { keys: [], response: { decision: 'deny' } });
  });

  it('rejects over-long strings and oversized attachments', () => {
    bad('sessions.send', { sessionId: 'a', text: 'x'.repeat(400_001) });
    bad('sessions.send', { sessionId: 'a', text: '', attachments: [{ kind: 'image', name: 'a', mimeType: 'image/png', dataBase64: 'A'.repeat(16_000_001) }] });
    bad('sessions.send', { sessionId: 'a', text: '', attachments: [{ kind: 'image', name: 'a', mimeType: 'image/svg+xml', dataBase64: 'aGk=' }] });
    bad('sessions.send', { sessionId: 'a', text: '', attachments: [{ kind: 'image', name: 'a', mimeType: 'image/png', dataBase64: '<script>' }] });
    bad('sessions.send', { sessionId: 'a', text: '', attachments: Array.from({ length: 21 }, () => ({ kind: 'text', name: 'a', text: 'x' })) });
    bad('sessions.rename', { sessionId: 'a', title: 'x'.repeat(201) });
    bad('sessions.create', { env: { kind: 'local', cwd: '/'.repeat(5000) } });
    bad('app.openExternal', { url: 'x'.repeat(4001) });
  });

  it('rejects URLs with credentials or non-http schemes', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', 'http://user:pw@host', 'https://user@host', 'not a url', '']) bad('servers.test', { url });
    bad('servers.save', { name: 'x', url: 'ssh://host' });
    bad('servers.setUpdateUrl', { id: 's1', url: 'file:///x' });
    bad('settings.update', { updates: { source: 'everywhere' } });
    bad('mcp.save', { name: 'a', transport: 'http', command: null, args: [], cwd: null, url: 'http://u:p@h/mcp', enabled: true, envKeys: [], headerKeys: [] });
  });

  it('rejects bad SSH host and user names', () => {
    const base = { name: 'box', host: 'h', port: 22, username: 'dev', auth: 'agent', keyPath: null, jumpHostId: null, keepaliveSec: 15, defaultCwd: null };
    for (const host of ['a b', 'h;rm -rf /', '$(x)', 'a/b', '-oProxyCommand=x x', '']) bad('ssh.save', { ...base, host });
    for (const username of ['a b', 'a@b', 'a:b', 'a/b', '']) bad('ssh.save', { ...base, username });
    bad('ssh.save', { ...base, port: 0 });
    bad('ssh.save', { ...base, port: 70000 });
    bad('ssh.save', { ...base, auth: 'none' });
  });

  it('rejects bad MCP names and env keys', () => {
    const base = { transport: 'stdio', command: 'x', args: [], cwd: null, url: null, enabled: true, envKeys: [], headerKeys: [] };
    for (const name of ['', '-x', 'a b', 'a/b', 'a.b', 'x'.repeat(49), '__proto__x y']) bad('mcp.save', { ...base, name });
    bad('mcp.save', { ...base, name: 'ok', env: { 'BAD KEY': 'v' } });
    bad('mcp.save', { ...base, name: 'ok', headers: { 'Bad Header': 'v' } });
  });

  it('settings patch is strict and bounded', () => {
    expect(SettingsPatchSchema.safeParse({ servers: [] }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ version: 9 }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ ssh: { hosts: [] } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ defaults: { permissionMode: 'never' } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ defaults: { contextWindow: 10 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ sampling: { temperature: 9 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ appearance: { accent: 'pink' } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ appearance: { theme: 'light' } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ appearance: { bg: { dark: 'red', light: '#ffffff' } } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ appearance: { theme: { blob: 'x'.repeat(20_000) } } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({}).success).toBe(true);
  });

  it('skill names are slugs', () => {
    for (const name of ['../x', 'A', 'a b', '', '-a', 'a/b']) bad('skills.create', { name, description: 'd', template: 'blank' });
  });
});

describe('ipc error shaping', () => {
  it('describes zod errors with paths and never a stack', async () => {
    const { describeZodError, toInvokeError } = await import('../src/main/ipc');
    let err: unknown;
    try {
      parseRequest('sessions.create', { env: { kind: 'local', cwd: 5 } });
    } catch (e) {
      err = e;
    }
    expect(describeZodError(err as ZodError)).toMatch(/^env\.cwd: /);
    const shaped = toInvokeError(err);
    expect(shaped.code).toBe('invalid_request');
    expect(Object.keys(shaped).sort()).toEqual(['code', 'message']);
  });

  it('maps codes, statuses and redacts secrets in messages', async () => {
    const { toInvokeError } = await import('../src/main/ipc');
    expect(toInvokeError(Object.assign(new Error('nope'), { code: 'no_server' }))).toEqual({ code: 'no_server', message: 'nope' });
    expect(toInvokeError(Object.assign(new Error('x'), { status: 403 })).code).toBe('http_403');
    expect(toInvokeError('boom')).toEqual({ code: 'error', message: 'Something went wrong.' });
    expect(toInvokeError(null).code).toBe('error');
    const leaked = toInvokeError(new Error('failed with Bearer abcdefghijklmnop and mp_ab12cd34_AAAAAAAAAAAAAAAAAAAAAAAA'));
    expect(leaked.message).not.toContain('abcdefghijklmnop');
    expect(leaked.message).not.toContain('AAAAAAAAAAAAAAAAAAAAAAAA');
    expect(toInvokeError(new Error('y'.repeat(5000))).message.length).toBeLessThanOrEqual(2000);
  });
});
