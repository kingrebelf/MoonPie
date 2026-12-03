import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { SETTINGS_VERSION } from '../src/shared/types';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionEngine } from '@moonpie/harness';
import { withComputerPolicy } from '../src/main/computer/policy.js';
import { computerTool } from '../../../packages/harness/src/tools/computer.js';
import { copyDataFolder, DataMoveError, hasData } from '../src/main/data-move.js';
import { featuresFromScopes, testConnection, whoAmI } from '../src/main/server-api.js';
import { fleetStats, parseFleet, taskResult, taskState, taskToSnapshot, type RemoteFleet } from '../src/main/server-fleet.js';
import { themeMode, windowBackground } from '../src/shared/appearance.js';
import { migrateSettings } from '../src/shared/settings.js';

/* ------------------------------------------------------------------ whoami */

interface Hit {
  method: string;
  path: string;
}
const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A tiny stand-in for a Moon-Pie server. `whoami: null` makes it an older server without the route. */
async function fakeServer(opts: { whoami: Record<string, unknown> | null; scopes: string[] }): Promise<{ url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const has = (s: string) => opts.scopes.includes('admin') || opts.scopes.includes(s);
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    hits.push({ method: req.method ?? 'GET', path });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const need = (scope: string, body: unknown) => (has(scope) ? send(200, body) : send(403, { error: { code: 'scope_denied', message: 'no' } }));
    if (path === '/health') return send(200, { status: 'ok', version: '1.2.3' });
    if (path === '/api/auth/whoami') return opts.whoami ? send(200, opts.whoami) : send(404, { error: { code: 'not_found', message: 'nope' } });
    if (path === '/v1/models') return need('llm', { data: [{ id: 'qwen3.8-27b', capabilities: { vision: false }, context_length: 32768 }] });
    if (path === '/v1/active-model') return send(200, { name: 'qwen3.8-27b' });
    if (path === '/api/llm') return need('monitor:read', { replicas: [], queues: [{ model: 'qwen3.8-27b', waiting: 1, running: 2, capacity: 4, free_slots: 2 }] });
    if (path === '/api/settings') return need('admin', {});
    if (path === '/api/keys') return need('keys:manage', { keys: [] });
    if (path.startsWith('/api/keys/')) return need('keys:manage', { id: 'abcd1234', scopes: opts.scopes });
    if (path === '/api/projects') return need('projects', { projects: [] });
    if (path === '/v1/tools/web-search') return has('agents') ? send(400, { error: { code: 'invalid_request', message: 'bad' } }) : send(403, { error: { code: 'scope_denied', message: 'no' } });
    send(404, { error: { code: 'not_found', message: 'nope' } });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

const WHO = {
  kind: 'key',
  id: 'abcd1234',
  name: 'laptop',
  role: null,
  scopes: ['llm', 'monitor:read', 'projects'],
  priority: 'standard',
  models: [],
  limits: { rpm: 60, tpm: 0, max_concurrent: 2, monthly_token_quota: 1000, daily_job_quota: 0 },
  usage: { month_tokens: 12, day_jobs: 0 },
  ip_allow: [],
  expires_at: null,
  legacy: false,
  policy: { agents: { max_mode: 'auto' } },
  server: { version: '9.9.9', profile: 'full' },
};
const KEY = 'mp_abcd1234_0000000000000000000000000000000000000000000';

describe('scope detection', () => {
  it('uses whoami and makes no probe that could be refused', async () => {
    const { url, hits } = await fakeServer({ whoami: WHO, scopes: WHO.scopes });
    const res = await testConnection({ url, apiKey: KEY });
    expect(res.ok).toBe(true);
    expect(res.scopesExact).toBe(true);
    expect(res.scopes).toEqual(['llm', 'monitor:read', 'projects']);
    expect(res.features).toMatchObject({ monitor: true, projects: true, admin: false, keys: false, webTools: false });
    expect(res.queue?.[0]).toMatchObject({ waiting: 1, running: 2 });
    const paths = hits.map((h) => h.path);
    expect(paths).toContain('/api/auth/whoami');
    // None of the routes this key may not call was touched: nothing lands in the audit log.
    for (const forbidden of ['/api/settings', '/api/keys', '/v1/tools/web-search']) expect(paths).not.toContain(forbidden);
    expect(paths.some((p) => p.startsWith('/api/keys/'))).toBe(false);
  });

  it('falls back to probing when the server has no whoami route (404)', async () => {
    const { url, hits } = await fakeServer({ whoami: null, scopes: ['llm', 'agents'] });
    const res = await testConnection({ url, apiKey: KEY });
    expect(res.ok).toBe(true);
    expect(res.scopesExact).toBe(false);
    expect(res.scopes).toEqual(['agents', 'llm']);
    expect(res.features).toMatchObject({ monitor: false, projects: false, webTools: true });
    expect(hits.map((h) => h.path)).toEqual(expect.arrayContaining(['/api/settings', '/api/keys', '/api/projects', '/v1/tools/web-search']));
  });

  it('whoAmI reports missing, denied and ok', async () => {
    const old = await fakeServer({ whoami: null, scopes: [] });
    expect((await whoAmI({ url: old.url, apiKey: KEY })).status).toBe('missing');
    const cur = await fakeServer({ whoami: WHO, scopes: WHO.scopes });
    const ok = await whoAmI({ url: cur.url, apiKey: KEY });
    expect(ok.status).toBe('ok');
    if (ok.status === 'ok') {
      expect(ok.info.limits.rpm).toBe(60);
      expect(ok.info.policy.agents?.max_mode).toBe('auto');
      expect(ok.info.serverVersion).toBe('9.9.9');
    }
  });

  it('admin implies every feature', () => {
    expect(featuresFromScopes(['admin'], true)).toEqual({ projects: true, monitor: true, keys: true, admin: true, webTools: true });
    expect(featuresFromScopes(['llm'], true)).toEqual({ projects: false, monitor: false, keys: false, admin: false, webTools: false });
    expect(featuresFromScopes(['projects'], false).projects).toBe(false);
  });
});

/* -------------------------------------------------- computer confirm-in-Ask */

describe('confirm computer actions in Ask mode', () => {
  const base = { allow: ['computer(screenshot)', 'computer(click)'], ask: [], deny: [] };
  const engine = (mode: 'ask' | 'auto' | 'bypass', confirmInAsk: boolean) => {
    const rules = withComputerPolicy(base, { mode, confirmInAsk, computerEnabled: true });
    return new PermissionEngine({ mode, workspaceRoots: ['/work'], cwd: '/work', home: '/home/u', os: 'linux', rules });
  };
  const click = { tool: 'computer', risk: 'computer' as const, key: 'click' };

  it('asks for every action in Ask mode even when a rule allows it', () => {
    expect(engine('ask', true).check(click).behavior).toBe('ask');
    expect(engine('ask', true).check({ tool: 'computer', risk: 'computer', key: 'screenshot' }).behavior).toBe('ask');
  });
  it('asks before a screenshot in Auto mode unless a rule allows it', () => {
    const risk = computerTool.risk as (a: { action: string }) => 'read' | 'computer';
    const shot = { tool: 'computer', risk: risk({ action: 'screenshot' }), key: 'screenshot' };
    const pos = { tool: 'computer', risk: risk({ action: 'cursor_position' }), key: 'cursor_position' };
    const bare = new PermissionEngine({ mode: 'auto', workspaceRoots: ['/work'], cwd: '/work', home: '/home/u', os: 'linux', rules: withComputerPolicy({ allow: [], ask: [], deny: [] }, { mode: 'auto', confirmInAsk: true, computerEnabled: true }) });
    expect(bare.check(shot).behavior).toBe('ask');
    expect(bare.check(pos).behavior).toBe('allow');
    expect(engine('auto', true).check(shot).behavior).toBe('allow');
  });
  it('lets allow rules apply in Ask mode when the setting is off', () => {
    expect(engine('ask', false).check(click).behavior).toBe('allow');
    expect(engine('ask', false).check({ tool: 'computer', risk: 'computer', key: 'type' }).behavior).toBe('ask');
  });
  it('does not touch Auto, Don\'t ask, or sessions without computer control', () => {
    expect(engine('auto', true).check(click).behavior).toBe('allow');
    expect(engine('bypass', true).check(click).behavior).toBe('allow');
    expect(withComputerPolicy(base, { mode: 'ask', confirmInAsk: true, computerEnabled: false })).toBe(base);
    expect(withComputerPolicy({ ...base, ask: ['computer'] }, { mode: 'ask', confirmInAsk: true, computerEnabled: true }).ask).toEqual(['computer']);
  });
});

/* -------------------------------------------------------------- data folder */

describe('data folder copy', () => {
  const tmp = () => mkdtempSync(join(os.tmpdir(), 'mp-data-'));
  const seed = (dir: string) => {
    mkdirSync(join(dir, 'sessions'), { recursive: true });
    mkdirSync(join(dir, 'harness', 'memory'), { recursive: true });
    mkdirSync(join(dir, 'Cache'), { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{"version":3}');
    writeFileSync(join(dir, 'secrets.json'), '{"v":1,"items":{}}');
    writeFileSync(join(dir, 'sessions', 'a.jsonl'), 'line\n'.repeat(1000));
    writeFileSync(join(dir, 'harness', 'memory', 'MEMORY.md'), '- x');
    writeFileSync(join(dir, 'Cache', 'blob'), 'chromium');
  };

  it('copies the app files, verifies them, reports progress and leaves the source alone', async () => {
    const from = tmp();
    const to = tmp();
    seed(from);
    const seen: number[] = [];
    const res = await copyDataFolder(from, to, (p) => seen.push(p.done));
    expect(res.files).toBe(4);
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(readFileSync(join(to, 'sessions', 'a.jsonl'), 'utf8')).toBe('line\n'.repeat(1000));
    expect(existsSync(join(to, 'Cache'))).toBe(false);
    expect(existsSync(join(from, 'settings.json'))).toBe(true);
    expect(await hasData(to)).toBe(true);
  });

  it('refuses a folder that already holds data, and nested folders', async () => {
    const from = tmp();
    const to = tmp();
    seed(from);
    seed(to);
    await expect(copyDataFolder(from, to)).rejects.toMatchObject({ code: 'not_empty' });
    await expect(copyDataFolder(from, join(from, 'inner'))).rejects.toBeInstanceOf(DataMoveError);
    await expect(copyDataFolder(join(from, 'sessions'), from)).rejects.toMatchObject({ code: 'nested' });
  });
});

/* ------------------------------------------------------------ server fleets */

describe('server fleet mapping', () => {
  const fleet: RemoteFleet = {
    id: 'flt_1',
    name: 'x',
    state: 'running',
    concurrency: 2,
    created_at: 1_700_000_000,
    finished_at: null,
    tasks: [
      { id: 't1', index: 0, label: 'one', prompt: 'p', state: 'done', session_id: 's1', activity: '', turns: 2, tool_calls: 1, usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 0, total_tokens: 15, requests: 2 }, queue_position: null, attempts: 1, error: null, result_preview: 'ok', started_at: 1_700_000_001, finished_at: 1_700_000_004 },
      { id: 't2', index: 1, label: '', prompt: 'p', state: 'awaiting_permission', session_id: 's2', activity: 'Needs approval', turns: 1, tool_calls: 0, usage: null, queue_position: null, attempts: 1, error: null, result_preview: '', started_at: 1_700_000_002, finished_at: null },
      { id: 't3', index: 2, label: 'three', prompt: 'p', state: 'queued', session_id: null, activity: '', turns: 0, tool_calls: 0, usage: null, queue_position: 1, attempts: 0, error: null, result_preview: '', started_at: null, finished_at: null },
      { id: 't4', index: 3, label: 'four', prompt: 'p', state: 'interrupted', session_id: 's4', activity: '', turns: 0, tool_calls: 0, usage: null, queue_position: null, attempts: 1, error: 'stopped', result_preview: '', started_at: null, finished_at: null },
    ],
  };

  it('maps states, times and usage', () => {
    expect(['queued', 'running', 'awaiting_permission', 'done', 'failed', 'cancelled', 'interrupted'].map(taskState)).toEqual(['queued', 'running', 'waiting-permission', 'done', 'failed', 'cancelled', 'cancelled']);
    const done = taskToSnapshot(fleet.tasks[0]!, fleet, 'proj');
    expect(done).toMatchObject({ state: 'done', startedAt: 1_700_000_001_000, finishedAt: 1_700_000_004_000, usage: { totalTokens: 15, requests: 2 } });
    expect(taskToSnapshot(fleet.tasks[1]!, fleet, 'proj')).toMatchObject({ label: 'Task 2', state: 'waiting-permission', agentStatus: 'waiting_permission' });
    expect(taskToSnapshot(fleet.tasks[2]!, fleet, 'proj').queuePosition).toBe(1);
    expect(fleetStats(fleet)).toMatchObject({ total: 4, done: 1, waitingPermission: 1, queued: 1, cancelled: 1, failed: 0, concurrency: 2, usage: { completionTokens: 5 } });
    expect(taskResult(fleet.tasks[0]!)).toMatchObject({ state: 'done', durationMs: 3000, text: 'ok' });
    expect(taskResult(fleet.tasks[2]!)).toBeNull();
  });

  it('accepts the stream envelope and the bare object, rejects junk', () => {
    expect(parseFleet({ kind: 'fleet', fleet })?.id).toBe('flt_1');
    expect(parseFleet(fleet)?.id).toBe('flt_1');
    expect(parseFleet({ kind: 'fleet' })).toBeNull();
    expect(parseFleet(null)).toBeNull();
  });
});

/* --------------------------------------------------------------- appearance */

describe('appearance', () => {
  it('migrates the version 2 fields to a theme choice', () => {
    const { settings, from, migrated } = migrateSettings({ version: 2, onboarded: true, appearance: { theme: 'light', accent: 'mint', reducedMotion: 'on' } });
    expect(from).toBe(2);
    expect(migrated).toBe(true);
    expect(settings.version).toBe(SETTINGS_VERSION);
    expect(settings.appearance.theme).toMatchObject({ v: 1, mode: 'light', palette: 'mint-chip', motion: 'reduced' });
    expect(settings.appearance.bg).toBeNull();
  });
  it('keeps an untouched version 2 default as "never changed", and survives version 1', () => {
    expect(migrateSettings({ version: 2, appearance: { theme: 'dark', accent: 'violet', reducedMotion: 'system' } }).settings.appearance.theme).toBeNull();
    expect(migrateSettings({ version: 1, serverUrl: 'http://x', theme: 'system' }).settings.appearance.theme).toMatchObject({ mode: 'system', palette: 'moonpie' });
    expect(migrateSettings({ version: 3, appearance: { theme: { mode: 'light' }, bg: { dark: '#000000', light: 'red' } } }).settings.appearance).toEqual({ theme: { mode: 'light' }, bg: null });
  });
  it('picks the window colour for the mode', () => {
    const bg = { dark: '#101010', light: '#fafafa' };
    expect(themeMode(null)).toBe('dark');
    expect(windowBackground({ theme: { mode: 'light' }, bg }, true)).toBe('#fafafa');
    expect(windowBackground({ theme: { mode: 'system' }, bg }, true)).toBe('#101010');
    expect(windowBackground({ theme: { mode: 'system' }, bg }, false)).toBe('#fafafa');
    expect(windowBackground({ theme: null, bg: null }, false)).toBe('#0a0920');
  });
});
