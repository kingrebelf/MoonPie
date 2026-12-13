/** Built-in updates from GitHub or a fork (`settings.updates`): check, fast-forward, build, roll back, restart. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_UPDATE_REPO, SettingsSchema, UpdateCheckSchema } from '@moonpie/shared';
import { Updater, realRunner, safeUrl, type CommandRunner } from '../../src/admin/updater.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

const PASSWORD = 'correct horse battery staple';
const FORK = 'https://github.com/someone/MoonPie.git';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** An "upstream" repository and a clone of it, the clone standing for the checkout the server runs from. */
function repos(): { root: string; upstream: string; checkout: string; commit: (message: string, version?: string) => string } {
  const root = mkdtempSync(join(tmpdir(), 'moonpie-updater-'));
  const upstream = join(root, 'upstream');
  execFileSync('git', ['init', '-q', '-b', 'main', upstream]);
  const commit = (message: string, version = '0.2.0'): string => {
    execFileSync('mkdir', ['-p', join(upstream, 'apps/server')]);
    writeFileSync(join(upstream, 'apps/server/package.json'), JSON.stringify({ version }));
    writeFileSync(join(upstream, 'notes.txt'), `${message}\n`);
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', message);
    return git(upstream, 'rev-parse', 'HEAD');
  };
  commit('first');
  const checkout = join(root, 'checkout');
  execFileSync('git', ['clone', '-q', upstream, checkout]);
  return { root, upstream, checkout, commit };
}

/** Real git, with the configured https address swapped for the local upstream; npm is faked. */
function runner(upstream: string, npm: { fail?: 'install' | 'build'; calls: string[] }): CommandRunner {
  return async (command, args, options) => {
    if (command === 'npm') {
      npm.calls.push(args.join(' '));
      const failed = (npm.fail === 'install' && args[0] === 'install') || (npm.fail === 'build' && args[0] === 'run');
      return { ok: !failed, code: failed ? 1 : 0, stdout: '', stderr: failed ? 'npm ERR! it broke' : '' };
    }
    const swapped = args.map((arg) => (arg.startsWith('https://') ? upstream : arg));
    return realRunner(command, swapped, options);
  };
}

function fakeCtx(home: string, updates: Record<string, unknown>, restarts: number[] = []) {
  const settings = SettingsSchema.parse({ updates });
  return {
    config: { settings },
    paths: { state: join(home, 'state'), logs: join(home, 'logs') },
    version: '0.2.0',
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    requestRestart: (code: number) => restarts.push(code),
  } as unknown as ConstructorParameters<typeof Updater>[0];
}

const until = async (test: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
};

describe('settings.updates', () => {
  it('follows the official repository by default and accepts a fork', () => {
    const defaults = SettingsSchema.parse({}).updates;
    expect(defaults).toEqual({ enabled: false, repo_url: DEFAULT_UPDATE_REPO, branch: 'main', check_every_hours: 24 });
    expect(SettingsSchema.parse({ updates: { repo_url: FORK } }).updates.repo_url).toBe(FORK);
    expect(SettingsSchema.parse({ updates: { repo_url: 'git@github.com:someone/MoonPie.git' } }).updates.repo_url).toContain('git@');
  });

  it('refuses local paths, options, credentials in the address, and odd branch names', () => {
    for (const repo_url of ['/tmp/repo', 'file:///tmp/repo', '--upload-pack=sh', 'https://user:token@github.com/a/b.git', 'http://github.com/a/b.git']) {
      expect(SettingsSchema.safeParse({ updates: { repo_url } }).success, repo_url).toBe(false);
    }
    for (const branch of ['-x', 'a..b', 'has space']) expect(SettingsSchema.safeParse({ updates: { branch } }).success, branch).toBe(false);
    expect(safeUrl('https://x:y@github.com/a.git')).toBe('https://github.com/a.git');
  });
});

describe('Updater', () => {
  let r: ReturnType<typeof repos>;
  let home: string;
  beforeEach(() => {
    r = repos();
    home = join(r.root, 'home');
  });

  it('never calls out while off', async () => {
    const calls: string[] = [];
    const updater = new Updater(fakeCtx(home, {}), { dir: r.checkout, run: async (c, a) => (calls.push(`${c} ${a.join(' ')}`), { ok: true, code: 0, stdout: '', stderr: '' }) });
    expect(await updater.status()).toEqual({ current: '0.2.0', latest: null, checked: false, enabled: false, run: null });
    expect(() => updater.check()).toThrow(/off/);
    await updater.tick();
    expect(calls).toEqual([]);
    rmSync(r.root, { recursive: true, force: true });
  });

  it('checks, lists the new commits, updates fast-forward, builds and restarts', async () => {
    const npm = { calls: [] as string[] };
    const restarts: number[] = [];
    const backups: string[] = [];
    r.commit('second');
    const newest = r.commit('third', '0.3.0');
    const updater = new Updater(fakeCtx(home, { enabled: true, repo_url: FORK }, restarts), {
      dir: r.checkout, run: runner(r.upstream, npm), backup: async () => (backups.push('b'), 'moonpie-backup-x.tar.gz'), canRestart: async () => true,
    });
    const before = UpdateCheckSchema.parse(await updater.status());
    expect(before).toMatchObject({ enabled: true, checked: false, can_update: false, source: { repo_url: FORK, branch: 'main', official: false } });
    await updater.check();
    const status = await updater.status();
    expect(status).toMatchObject({ checked: true, behind: 2, ahead: 0, latest: '0.3.0', latest_commit: newest, can_update: true, blocked: null, can_restart: true });
    expect(status.commits?.map((c) => c.subject)).toEqual(['third', 'second']);

    const run = await updater.begin({ restart: true });
    expect(run.state).toBe('running');
    await until(async () => (await updater.status()).run?.state !== 'running');
    const after = await updater.status();
    expect(after.run).toMatchObject({ state: 'done', to: newest, backup: 'moonpie-backup-x.tar.gz', restart: 'scheduled', error: null });
    expect(git(r.checkout, 'rev-parse', 'HEAD')).toBe(newest);
    expect(npm.calls).toEqual(['install --no-audit --no-fund', 'run build']);
    expect(backups).toHaveLength(1);
    await until(() => restarts.length > 0, 4000);
    expect(restarts).toEqual([75]);
    // The run is kept across the restart.
    await expect(new Updater(fakeCtx(home, { enabled: true }), { dir: r.checkout }).status()).resolves.toMatchObject({ run: { state: 'done', to: newest } });
    rmSync(r.root, { recursive: true, force: true });
  });

  it('puts the old code back when the build fails', async () => {
    const npm = { calls: [] as string[], fail: 'build' as const };
    const start = git(r.checkout, 'rev-parse', 'HEAD');
    r.commit('broken');
    const updater = new Updater(fakeCtx(home, { enabled: true }), { dir: r.checkout, run: runner(r.upstream, npm), backup: async () => 'b.tar.gz', canRestart: async () => true });
    await updater.begin({ restart: true });
    await until(async () => (await updater.status()).run?.state !== 'running');
    const { run } = await updater.status();
    expect(run).toMatchObject({ state: 'failed', to: null });
    expect(run?.error).toMatch(/build failed.*old code is back/);
    expect(git(r.checkout, 'rev-parse', 'HEAD')).toBe(start);
    rmSync(r.root, { recursive: true, force: true });
  });

  it('refuses a checkout with local changes or commits the branch lacks, and changes nothing', async () => {
    const npm = { calls: [] as string[] };
    r.commit('new upstream');
    writeFileSync(join(r.checkout, 'notes.txt'), 'local edit\n');
    const updater = new Updater(fakeCtx(home, { enabled: true }), { dir: r.checkout, run: runner(r.upstream, npm), backup: async () => 'b.tar.gz' });
    await expect(updater.begin({ restart: false })).rejects.toThrow(/local changes in 1 file\(s\): notes\.txt/);
    git(r.checkout, 'commit', '-q', '-am', 'local commit');
    await updater.check();
    expect(await updater.status()).toMatchObject({ ahead: 1, behind: 1, can_update: false });
    expect((await updater.status()).blocked).toMatch(/cannot move forward/);
    expect(npm.calls).toEqual([]);
    rmSync(r.root, { recursive: true, force: true });
  });

  it('reports a failed check without throwing', async () => {
    const updater = new Updater(fakeCtx(home, { enabled: true, branch: 'no-such-branch' }), { dir: r.checkout, run: runner(r.upstream, { calls: [] }) });
    await updater.check();
    expect(await updater.status()).toMatchObject({ checked: false, can_update: false });
    expect((await updater.status()).error).toMatch(/git fetch failed/);
    rmSync(r.root, { recursive: true, force: true });
  });
});

describe('/api/system/update', () => {
  let server: TestServer;
  let owner: { cookie: string; csrf: string };
  let adminKey: string;
  let r: ReturnType<typeof repos>;

  beforeAll(async () => {
    server = await startTestServer();
    await server.app.ctx.users.create('boss', PASSWORD, 'owner');
    owner = await login(server, 'boss', PASSWORD);
    adminKey = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    r = repos();
    r.commit('upstream change');
    server.app.ctx.updater = new Updater(server.app.ctx, { dir: r.checkout, run: runner(r.upstream, { calls: [] }), backup: async () => 'b.tar.gz', canRestart: async () => false });
  });
  afterAll(async () => {
    await server.close();
    rmSync(r.root, { recursive: true, force: true });
  });

  it('says only the version while off, and refuses to check or update', async () => {
    const res = await server.call('/api/system/update-check', { key: adminKey });
    expect(res.json).toEqual({ current: server.app.ctx.version, latest: null, checked: false, enabled: false, run: null });
    expect((await server.call('/api/system/update-check', { method: 'POST', key: adminKey, body: {} })).status).toBe(409);
    expect((await server.call('/api/system/update', { method: 'POST', session: owner, body: { current_password: PASSWORD } })).status).toBe(403);
  });

  it('checks for an admin, updates only for the owner with the password', async () => {
    server.app.ctx.config.patch({ settings: { updates: { enabled: true } } });
    const checked = await server.call('/api/system/update-check', { method: 'POST', key: adminKey, body: {} });
    expect(checked.status).toBe(200);
    expect(checked.json).toMatchObject({ behind: 1, can_update: true, source: { repo_url: DEFAULT_UPDATE_REPO, official: true } });
    expect((await server.call('/api/system/update', { method: 'POST', key: adminKey, body: { current_password: PASSWORD } })).status).toBe(403);
    expect((await server.call('/api/system/update', { method: 'POST', session: owner, body: { current_password: 'not it' } })).status).toBe(403);
    expect((await server.call('/api/system/update', { key: adminKey, port: server.publicPort })).status).toBe(404);
    const res = await server.call('/api/system/update', { method: 'POST', session: owner, body: { current_password: PASSWORD } });
    expect(res.status).toBe(202);
    await until(async () => (await server.call('/api/system/update-check', { key: adminKey })).json.run.state !== 'running');
    const done = (await server.call('/api/system/update-check', { key: adminKey })).json;
    expect(done.run).toMatchObject({ state: 'done', restart: 'manual' });
    const row = server.app.ctx.db.get<{ ok: number }>("SELECT ok FROM audit_log WHERE action = 'system.update' ORDER BY id DESC LIMIT 1");
    expect(row?.ok).toBe(1);
  });
});
