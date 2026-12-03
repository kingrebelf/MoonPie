import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyStagedRestore, createBackup, stageRestore } from '../../src/admin/backup.js';
import { pathsFor } from '../../src/config/paths.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { openMetricsDb } from '../../src/monitor/metrics-db.js';
import { readTarStream, tarChunks, unpackTar, type TarSource } from '../../src/util/tar.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

const GZIP = { 'content-type': 'application/gzip' };

async function archiveOf(sources: TarSource[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of tarChunks(sources, () => Readable.from([]))) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}

async function names(archive: Buffer): Promise<string[]> {
  const out: string[] = [];
  await readTarStream(Readable.from([gunzipSync(archive)]), (entry) => {
    out.push(entry.name);
    return null;
  });
  return out;
}

describe('backup and restore options', () => {
  let server: TestServer;
  let admin: string;
  const owner = () => login(server, 'restorer', 'restorer-password-1');
  const patchQueue = (n: number) => server.call('/api/settings', { method: 'PATCH', key: admin, body: { settings: { queue: { max_length: n } } } });
  const restart = async (): Promise<void> => {
    await server.stopApp();
    await server.restartApp();
  };

  beforeEach(async () => {
    server = await startTestServer();
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    // A restore takes a signed-in owner, not an admin key.
    await server.app.ctx.users.create('restorer', 'restorer-password-1', 'owner');
  });
  afterEach(async () => {
    await server.close();
  });

  it('a restore keeps config.json by default, and says what it left out', async () => {
    await patchQueue(33);
    const backup = await server.call('/api/system/backup', { method: 'POST', key: admin });
    const later = server.createKey({ name: 'after the backup' });
    await patchQueue(44);
    const staged = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: backup.raw, headers: GZIP });
    expect(staged.json).toEqual({ restored: ['db/moonpie.sqlite'], skipped: ['config.json (config=replace)'], restart_required: true });
    expect((await server.call('/api/system/restore', { key: admin })).json.pending.restored).toEqual(['db/moonpie.sqlite']);
    await restart();
    expect((await server.call('/v1/models', { key: later.key })).status).toBe(401); // the database is the backup's
    expect(server.app.ctx.config.settings.queue.max_length).toBe(44); // the config is not
    expect((await server.call('/api/system/restore', { key: admin })).json.pending).toBeNull();
    expect((await server.call('/api/system/restore?config=sometimes', { method: 'POST', session: await owner(), body: backup.raw, headers: GZIP })).status).toBe(400);
  });

  it('config=replace never overwrites a config change made between staging and the restart', async () => {
    await patchQueue(33);
    const backup = await server.call('/api/system/backup', { method: 'POST', key: admin });
    const staged = await server.call('/api/system/restore?config=replace', { method: 'POST', session: await owner(), body: backup.raw, headers: GZIP });
    expect(staged.json.restored).toEqual(['db/moonpie.sqlite', 'config.json']);
    // The owner keeps working before the restart.
    await patchQueue(55);
    await restart();
    expect(server.app.ctx.config.settings.queue.max_length).toBe(55);
    const last = (await server.call('/api/system/restore', { key: admin })).json.last_applied;
    expect(last.applied).toEqual([join(server.home, 'db', 'moonpie.sqlite')]);
    expect(last.skipped.join(' ')).toMatch(/changed after the restore was staged/);
    // The archive's config is set aside, not lost.
    const aside = readdirSync(server.home).find((name) => name.startsWith('config.json.restore-skipped-'));
    expect(JSON.parse(readFileSync(join(server.home, aside!), 'utf8')).settings.queue.max_length).toBe(33);
    expect(server.app.ctx.audit.list({ action: 'system.restore_applied' }).entries).toHaveLength(1);
  });

  it('a restore that brings back the master key seals the SMTP password again with it, so mail keeps working', async () => {
    const backup = await server.call('/api/system/backup?include_secrets=1', { method: 'POST', key: admin });
    const keyFile = join(server.home, 'secrets', 'master.key');
    const keyA = readFileSync(keyFile);
    const original = admin;
    // A new master key (a reinstall, another machine), and the SMTP password set with it.
    await server.stopApp();
    rmSync(keyFile);
    await server.restartApp();
    admin = server.createKey({ name: 'admin again', scopes: ['admin'] }).key;
    expect(readFileSync(keyFile).equals(keyA)).toBe(false);
    server.app.ctx.mailer.setPassword('smtp-app-password');
    const staged = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: backup.raw, headers: GZIP });
    expect(staged.json.restored).toContain('secrets/master.key');
    await restart();
    expect(readFileSync(keyFile).equals(keyA)).toBe(true);
    // Opened with the restored key: the same password.
    expect(server.app.ctx.secrets.open(server.app.ctx.secrets.read('smtp-password') as string)).toBe('smtp-app-password');
    // The database is the backup's again, so is the admin key made before it.
    const last = (await server.call('/api/system/restore', { key: original })).json.last_applied;
    expect(last.applied.join(' ')).toMatch(/smtp-password \(sealed again/);
  });

  it('a staged restore can be cancelled; a refused archive leaves nothing staged', async () => {
    const backup = await server.call('/api/system/backup', { method: 'POST', key: admin });
    await server.call('/api/system/restore?config=replace', { method: 'POST', session: await owner(), body: backup.raw, headers: GZIP });
    const key = server.createKey({ name: 'survives' });
    expect((await server.call('/api/system/restore', { method: 'DELETE', key: admin })).json).toEqual({ cancelled: true });
    expect(readdirSync(join(server.home, 'db')).filter((name) => name.includes('restore'))).toEqual([]);
    expect(existsSync(join(server.home, 'config.json.restore'))).toBe(false);
    // An archive from a newer server is refused whole.
    const future = await archiveOf([{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ app: 'moonpie', schema_version: MIGRATIONS.length + 1 })) }, { name: 'db/moonpie.sqlite', data: Buffer.from('SQLite format 3\0') }]);
    const refused = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: future, headers: GZIP });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toMatch(/newer server/);
    expect(readdirSync(join(server.home, 'db')).filter((name) => name.includes('restore'))).toEqual([]);
    await restart();
    expect((await server.call('/v1/models', { key: key.key })).status).toBe(200);
  });

  it('projects, agent data and metrics are in a backup only when asked for, and restored only when asked for', async () => {
    const paths = pathsFor(server.home);
    const deep = join('prj_one', 'src', 'a'.repeat(60), 'b'.repeat(60), 'deep-file.txt'); // a name over 100 bytes
    mkdirSync(join(paths.projects, 'prj_one', 'src', 'a'.repeat(60), 'b'.repeat(60)), { recursive: true });
    writeFileSync(join(paths.projects, deep), 'deep');
    writeFileSync(join(paths.projects, 'prj_one', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync(join(paths.secrets, 'master.key'), join(paths.projects, 'prj_one', 'link-to-key'));
    mkdirSync(join(server.home, 'agents', 'owners', 'key_x'), { recursive: true });
    writeFileSync(join(server.home, 'agents', 'owners', 'key_x', 'memory.md'), 'remember');
    const metrics = openMetricsDb(paths.metricsDbFile);
    metrics.run("INSERT INTO meta (key, value, updated_at) VALUES ('probe', 'before', 1)");
    metrics.close();

    const plain = await server.call('/api/system/backup', { method: 'POST', key: admin });
    expect(await names(plain.raw)).toEqual(['manifest.json', 'db/moonpie.sqlite', 'config.json']);

    const full = await server.call('/api/system/backup?include_projects=1&include_metrics=1', { method: 'POST', key: admin });
    const listed = await names(full.raw);
    expect(listed).toEqual(expect.arrayContaining(['db/metrics.sqlite', 'projects/prj_one/', `projects/${deep}`, 'projects/prj_one/run.sh', 'agents/owners/key_x/memory.md']));
    // A link could point anywhere on the host (here: at the master key). It is not archived.
    expect(listed.some((name) => name.includes('link-to-key'))).toBe(false);
    expect(listed).not.toContain('secrets/master.key');
    expect(server.app.ctx.audit.list({ action: 'system.backup' }).entries[0]!.detail).toMatchObject({ with_projects: true, with_metrics: true, with_master_key: false });

    // After the backup: a project changes, one appears, the metrics move on.
    writeFileSync(join(paths.projects, deep), 'changed');
    mkdirSync(join(paths.projects, 'prj_two'));
    const live = openMetricsDb(paths.metricsDbFile);
    live.run("UPDATE meta SET value = 'after' WHERE key = 'probe'");
    live.close();

    // Default restore: projects and metrics are named as skipped and stay untouched.
    const careful = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: full.raw, headers: GZIP });
    expect(careful.json.restored).toEqual(['db/moonpie.sqlite']);
    expect(careful.json.skipped).toEqual(expect.arrayContaining(['db/metrics.sqlite (metrics=1)', 'projects/ (projects=1)', 'agents/ (projects=1)', 'config.json (config=replace)']));
    await restart();
    expect(readFileSync(join(paths.projects, deep), 'utf8')).toBe('changed');
    expect(existsSync(join(paths.projects, 'prj_two'))).toBe(true);

    // Explicit restore of both.
    const explicit = await server.call('/api/system/restore?projects=1&metrics=1', { method: 'POST', session: await owner(), body: full.raw, headers: GZIP });
    expect(explicit.json.restored).toEqual(['db/moonpie.sqlite', 'db/metrics.sqlite', 'projects/', 'agents/']);
    expect(readFileSync(join(paths.projects, deep), 'utf8')).toBe('changed'); // nothing live is touched before the restart
    await restart();
    expect(readFileSync(join(paths.projects, deep), 'utf8')).toBe('deep');
    expect(statSync(join(paths.projects, 'prj_one', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(existsSync(join(paths.projects, 'prj_two'))).toBe(false);
    // What was replaced is kept beside it.
    expect(readdirSync(server.home).some((name) => name.startsWith('projects.before-restore-'))).toBe(true);
    const restoredMetrics = openMetricsDb(paths.metricsDbFile);
    expect(restoredMetrics.get<{ value: string }>("SELECT value FROM meta WHERE key = 'probe'")?.value).toBe('before');
    restoredMetrics.close();
  });

  it('an archive cannot write outside the project trees, plant links, or pose as a backup', async () => {
    const paths = pathsFor(server.home);
    const db = await createBackup(paths, server.app.ctx.db, 'test');
    const database = unpackTar(gunzipSync(db)).find((entry) => entry.name === 'db/moonpie.sqlite')!.data;
    const manifest = { name: 'manifest.json', data: Buffer.from(JSON.stringify({ app: 'moonpie', schema_version: MIGRATIONS.length })) };
    const hostile = await archiveOf([
      manifest,
      { name: 'db/moonpie.sqlite', data: database },
      { name: 'projects/../../outside.txt', data: Buffer.from('x') },
      { name: 'projects/ok/../../../outside2.txt', data: Buffer.from('x') },
      { name: '/etc/moonpie-absolute', data: Buffer.from('x') },
      { name: 'secrets/tunnel-token', data: Buffer.from('x') },
      { name: 'state/pool-children.json', data: Buffer.from('x') },
      { name: 'projects/good/file.txt', data: Buffer.from('fine') },
      { name: 'db/moonpie.sqlite', data: Buffer.from('a second database entry is ignored') },
    ]);
    const result = await stageRestore(paths, hostile, { schemaVersion: MIGRATIONS.length, projects: true });
    expect(result.restored).toEqual(['db/moonpie.sqlite', 'projects/']);
    const staged = join(server.home, 'projects.restore');
    expect(readdirSync(staged)).toEqual(['good']);
    expect(existsSync(join(server.home, 'outside.txt'))).toBe(false);
    expect(existsSync(join(server.home, '..', 'outside.txt'))).toBe(false);
    expect(existsSync(join(server.home, 'secrets', 'tunnel-token'))).toBe(false);
    expect(readFileSync(join(server.home, 'db', 'moonpie.sqlite.restore')).equals(database)).toBe(true);
    rmSync(staged, { recursive: true, force: true });

    for (const bad of [
      await archiveOf([{ name: 'db/moonpie.sqlite', data: database }]), // no manifest
      await archiveOf([manifest]), // no database
      await archiveOf([manifest, { name: 'db/moonpie.sqlite', data: Buffer.from('not sqlite at all, really') }]),
      await archiveOf([{ name: 'manifest.json', data: Buffer.from('{"app":"other"}') }, { name: 'db/moonpie.sqlite', data: database }]),
      gzipSync(Buffer.from('garbage that is not a tar archive'.repeat(40))),
      Buffer.from('not gzip'),
    ]) {
      await expect(stageRestore(paths, bad, { schemaVersion: MIGRATIONS.length })).rejects.toMatchObject({ status: 400 });
      expect(readdirSync(join(server.home, 'db')).filter((name) => name.includes('restore'))).toEqual([]);
    }
    expect(applyStagedRestore(paths)).toEqual({ applied: [], skipped: [] });
  });
});
