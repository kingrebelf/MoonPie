/**
 * Voices and starred results in backups (opt-in), the size estimate, backups kept on the server (list, download,
 * delete, restore from one) and the daily / weekly schedule with pruning. No models: jobs are rows written directly.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackupsConfigSchema, STORED_BACKUP_NAME } from '@moonpie/shared';
import { MEDIA_DIRS } from '../../src/admin/backup.js';
import { createBackupsExtension, lastSlot, nextSlot, type BackupsExtension } from '../../src/backups/index.js';
import { pathsFor } from '../../src/config/paths.js';
import { KIND_DIR } from '../../src/generators/jobs.js';
import { ageDecryptBuffer, generateIdentity, parseIdentity } from '../../src/util/age.js';
import { readTarStream } from '../../src/util/tar.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

const GZIP = { 'content-type': 'application/gzip' };

async function names(archive: Buffer): Promise<string[]> {
  const out: string[] = [];
  await readTarStream(Readable.from([gunzipSync(archive)]), (entry) => {
    out.push(entry.name);
    return null;
  });
  return out;
}

/** A finished image job row with a file, starred or not. */
function addImage(server: TestServer, id: string, favorite: boolean): string {
  const params = { op: 'generate', spec: {}, public: {}, meta: { name: id, favorite }, lease: true, attempts: 0, files: [{ name: 'out.png' }], result: {} };
  server.app.ctx.db.run(
    "INSERT INTO jobs (id, kind, model, state, params, outputs, created_at) VALUES (?, 'image', 'flux', 'succeeded', ?, '[\"out.png\"]', ?)",
    id, JSON.stringify(params), Date.now() / 1000,
  );
  const dir = join(server.home, 'outputs', 'images', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'out.png'), `png of ${id}`);
  return dir;
}

function addVoice(server: TestServer, id: string): void {
  const dir = join(server.home, 'outputs', 'avatar', 'voices');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.wav`), `wav of ${id}`);
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, name: `Voice ${id}` }));
}

describe('voices and starred results in backups', () => {
  let server: TestServer;
  let admin: string;
  const owner = () => login(server, 'restorer', 'restorer-password-1');
  beforeEach(async () => {
    server = await startTestServer({ app: { extensions: [createBackupsExtension({ schedule: false })] } });
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    // A restore takes a signed-in owner, not an admin key.
    await server.app.ctx.users.create('restorer', 'restorer-password-1', 'owner');
  });
  afterEach(async () => {
    await server.close();
  });

  it('the media folders the backup knows match the job kinds', () => {
    // Training runs (`train`: checkpoints, tens of GB) are never part of a backup, starred or not.
    expect([...MEDIA_DIRS].sort()).toEqual([...new Set(Object.values(KIND_DIR))].filter((dir) => dir !== 'train').sort());
  });

  it('are left out by default and put in only when asked; only starred results, never incognito files', async () => {
    addImage(server, 'img_starred0001', true);
    addImage(server, 'img_plainjob0001', false);
    addVoice(server, 'v0000aaaa');
    mkdirSync(join(server.home, 'outputs', 'incognito', 'images', 'img_secretjob01'), { recursive: true });
    writeFileSync(join(server.home, 'outputs', 'incognito', 'images', 'img_secretjob01', 'x.png'), 'x');
    symlinkSync(join(server.home, 'secrets', 'master.key'), join(server.home, 'outputs', 'images', 'img_starred0001', 'key-link'));

    const plain = await server.call('/api/system/backup', { method: 'POST', key: admin });
    expect((await names(plain.raw)).some((name) => name.startsWith('outputs/'))).toBe(false);

    const full = await server.call('/api/system/backup?include_voices=1&include_favourites=1', { method: 'POST', key: admin });
    const listed = await names(full.raw);
    expect(listed).toEqual(expect.arrayContaining(['outputs/avatar/voices/v0000aaaa.wav', 'outputs/avatar/voices/v0000aaaa.json', 'outputs/images/img_starred0001/out.png']));
    expect(listed.some((name) => name.includes('img_plainjob0001'))).toBe(false);
    expect(listed.some((name) => name.includes('incognito'))).toBe(false);
    expect(listed.some((name) => name.includes('key-link'))).toBe(false);
    const manifest = JSON.parse(gunzipSync(full.raw).subarray(512, 1024).toString('utf8').replace(/\0+$/, '')) as Record<string, unknown>;
    expect(manifest).toMatchObject({ includes_voices: true, includes_favourites: true, favourites: 1 });
    expect(server.app.ctx.audit.list({ action: 'system.backup' }).entries[0]!.detail).toMatchObject({ with_voices: true, favourites: 1 });

    // Lost after the backup: one voice file deleted, the starred image changed.
    const voices = join(server.home, 'outputs', 'avatar', 'voices');
    const { rmSync } = await import('node:fs');
    rmSync(join(voices, 'v0000aaaa.wav'));
    writeFileSync(join(server.home, 'outputs', 'images', 'img_starred0001', 'out.png'), 'edited since');

    // By default the restore names them as skipped.
    const careful = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: full.raw, headers: GZIP });
    expect(careful.json.skipped).toEqual(expect.arrayContaining(['outputs/avatar/voices/ (voices=1)', 'outputs/ starred results (favourites=1)']));
    const asked = await server.call('/api/system/restore?voices=1&favourites=1', { method: 'POST', session: await owner(), body: full.raw, headers: GZIP });
    expect(asked.json.restored).toEqual(['db/moonpie.sqlite', 'outputs/avatar/voices/ (missing files only)', 'outputs/ starred results (missing files only)']);
    await server.stopApp();
    await server.restartApp();
    // The missing voice file is back; the file that exists is kept as it is.
    expect(readFileSync(join(voices, 'v0000aaaa.wav'), 'utf8')).toBe('wav of v0000aaaa');
    expect(readFileSync(join(server.home, 'outputs', 'images', 'img_starred0001', 'out.png'), 'utf8')).toBe('edited since');
    expect(existsSync(join(server.home, 'outputs.restore'))).toBe(false);
    const last = (await server.call('/api/system/restore', { key: admin })).json.last_applied;
    expect(last.applied.join(' ')).toMatch(/1 file added, 2 already there kept/);
  });

  it('an archive can only add voice files and job folders below outputs/', async () => {
    const { stageRestore, createBackup } = await import('../../src/admin/backup.js');
    const { tarChunks, unpackTar } = await import('../../src/util/tar.js');
    const { gzipSync } = await import('node:zlib');
    const paths = pathsFor(server.home);
    const db = unpackTar(gunzipSync(await createBackup(paths, server.app.ctx.db, 'test'))).find((e) => e.name === 'db/moonpie.sqlite')!.data;
    const sources = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ app: 'moonpie', schema_version: 1 })) },
      { name: 'db/moonpie.sqlite', data: db },
      { name: 'outputs/incognito/images/img_aaaaaaaa1/x.png', data: Buffer.from('x') },
      { name: 'outputs/images/not-a-job-id/x.png', data: Buffer.from('x') },
      { name: 'outputs/avatar/voices/sub/deep.wav', data: Buffer.from('x') },
      { name: 'outputs/avatar/other.json', data: Buffer.from('x') },
      { name: 'outputs/images/img_aaaaaaaa1/../../../escape.txt', data: Buffer.from('x') },
      { name: 'outputs/images/img_aaaaaaaa1/ok.png', data: Buffer.from('fine') },
      { name: 'outputs/avatar/voices/vabcdef01.wav', data: Buffer.from('voice') },
    ];
    const chunks: Buffer[] = [];
    for await (const chunk of tarChunks(sources, () => Readable.from([]))) chunks.push(chunk);
    const result = await stageRestore(paths, gzipSync(Buffer.concat(chunks)), { schemaVersion: 99, voices: true, favourites: true });
    expect(result.restored).toEqual(['db/moonpie.sqlite', 'outputs/avatar/voices/ (missing files only)', 'outputs/ starred results (missing files only)']);
    const staged = join(server.home, 'outputs.restore');
    expect(readdirSync(staged).sort()).toEqual(['avatar', 'images']);
    expect(readdirSync(join(staged, 'images'))).toEqual(['img_aaaaaaaa1']);
    expect(readdirSync(join(staged, 'avatar'))).toEqual(['voices']);
    expect(readdirSync(join(staged, 'avatar', 'voices'))).toEqual(['vabcdef01.wav']);
    expect(statSync(join(staged, 'images', 'img_aaaaaaaa1', 'ok.png')).mode & 0o111).toBe(0);
    expect(existsSync(join(server.home, 'escape.txt'))).toBe(false);
    // Cancelling removes the staged outputs too.
    expect((await server.call('/api/system/restore', { method: 'DELETE', key: admin })).json).toEqual({ cancelled: true });
    expect(existsSync(staged)).toBe(false);
  });
});

describe('backups kept on the server', () => {
  let server: TestServer;
  let admin: string;
  const owner = () => login(server, 'restorer', 'restorer-password-1');
  let now = new Date(2026, 10, 2, 12, 0, 0).getTime(); // a Monday, noon, local time
  let ext: BackupsExtension;
  const setBackups = (backups: Record<string, unknown>) => server.call('/api/settings', { method: 'PATCH', key: admin, body: { backups } });

  beforeEach(async () => {
    now = new Date(2026, 10, 2, 12, 0, 0).getTime();
    ext = createBackupsExtension({ clock: () => now, schedule: false });
    server = await startTestServer({ app: { extensions: [ext] } });
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    // A restore takes a signed-in owner, not an admin key.
    await server.app.ctx.users.create('restorer', 'restorer-password-1', 'owner');
  });
  afterEach(async () => {
    await server.close();
  });

  it('works out the last and next scheduled moment', () => {
    const daily = BackupsConfigSchema.parse({ schedule: 'daily', hour: 3 });
    const monday = new Date(2026, 10, 2, 12, 0, 0).getTime();
    expect(new Date(lastSlot(daily, monday)!).toString()).toBe(new Date(2026, 10, 2, 3, 0, 0).toString());
    expect(new Date(nextSlot(daily, monday)!).toString()).toBe(new Date(2026, 10, 3, 3, 0, 0).toString());
    const early = new Date(2026, 10, 2, 1, 0, 0).getTime();
    expect(new Date(lastSlot(daily, early)!).toString()).toBe(new Date(2026, 10, 1, 3, 0, 0).toString());
    const weekly = BackupsConfigSchema.parse({ schedule: 'weekly', hour: 3, weekday: 6 }); // Saturday
    expect(new Date(lastSlot(weekly, monday)!).toString()).toBe(new Date(2026, 9, 31, 3, 0, 0).toString());
    expect(new Date(nextSlot(weekly, monday)!).toString()).toBe(new Date(2026, 10, 7, 3, 0, 0).toString());
    expect(lastSlot(BackupsConfigSchema.parse({}), monday)).toBeNull();
    expect(BackupsConfigSchema.safeParse({ dir: 'relative/path' }).success).toBe(false);
  });

  it('writes, lists, downloads, restores from and deletes a backup; admins only', async () => {
    addImage(server, 'img_starred0002', true);
    const user = server.createKey({ name: 'user', scopes: ['llm', 'images'] }).key;
    expect((await server.call('/api/system/backups', { key: user })).status).toBe(403);
    expect((await server.call('/api/system/backup/estimate', { key: user })).status).toBe(403);

    const estimate = (await server.call('/api/system/backup/estimate', { key: admin })).json;
    expect(estimate.favourites).toMatchObject({ results: 1, files: 1 });
    expect(estimate.database.bytes).toBeGreaterThan(0);
    expect(estimate.partial).toBe(false);

    const made = await server.call('/api/system/backups', { method: 'POST', key: admin, body: { include_favourites: true } });
    expect(made.status).toBe(201);
    expect(made.json.name).toMatch(STORED_BACKUP_NAME);
    expect(made.json).toMatchObject({ scheduled: false, manifest: { includes_favourites: true, favourites: 1, includes_secrets: false } });
    const dir = join(server.home, 'backups');
    expect(statSync(join(dir, made.json.name)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).some((name) => name.endsWith('.partial'))).toBe(false);

    const list = (await server.call('/api/system/backups', { key: admin })).json;
    expect(list.dir).toBe(dir);
    expect(list.backups.map((b: { name: string }) => b.name)).toEqual([made.json.name]);
    expect(list.schedule).toMatchObject({ frequency: 'off', next_at: null, running: false, last: { ok: true, name: made.json.name, scheduled: false } });

    const download = await server.call(`/api/system/backups/${made.json.name}`, { key: admin });
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toContain(made.json.name);
    expect(download.raw.equals(readFileSync(join(dir, made.json.name)))).toBe(true);

    // Names are checked: nothing outside the folder, nothing that is not a backup.
    writeFileSync(join(dir, 'notes.txt'), 'not a backup');
    for (const bad of ['notes.txt', '..%2Fconfig.json', '%2E%2E', 'moonpie-backup-x.tar.gz']) {
      expect((await server.call(`/api/system/backups/${bad}`, { key: admin })).status, bad).toBe(404);
      expect((await server.call(`/api/system/backups/${bad}`, { method: 'DELETE', key: admin })).status, bad).toBe(404);
    }
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true);

    const staged = await server.call(`/api/system/backups/${made.json.name}/restore?favourites=1`, { method: 'POST', session: await owner() });
    expect(staged.json).toMatchObject({ restored: ['db/moonpie.sqlite', 'outputs/ starred results (missing files only)'], restart_required: true });
    expect((await server.call('/api/system/restore', { method: 'DELETE', key: admin })).json.cancelled).toBe(true);

    expect((await server.call(`/api/system/backups/${made.json.name}`, { method: 'DELETE', key: admin })).json).toEqual({ deleted: true });
    expect(existsSync(join(dir, made.json.name))).toBe(false);
    const actions = server.app.ctx.audit.list({ action: 'system.backup_' }).entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['system.backup_stored', 'system.backup_download', 'system.backup_delete']));
  });

  it('encrypts stored and downloaded archives to backups.encrypt_to; refuses to restore them; plain by default', async () => {
    const a = generateIdentity();
    const b = generateIdentity();
    // A key with a broken checksum is refused at save time.
    const typo = `${a.recipient.slice(0, -1)}${a.recipient.endsWith('q') ? 'p' : 'q'}`;
    const refused = await setBackups({ encrypt_to: [typo] });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toMatch(/encrypt_to/);
    expect((await setBackups({ encrypt_to: [a.recipient, b.recipient] })).status).toBe(200);

    const made = await server.call('/api/system/backups', { method: 'POST', key: admin, body: {} });
    expect(made.status).toBe(201);
    expect(made.json.name).toMatch(/\.tar\.gz\.age$/);
    expect(made.json.name).toMatch(STORED_BACKUP_NAME);
    // The manifest is still known (from the sidecar), and the list marks the archive as encrypted.
    expect(made.json).toMatchObject({ encrypted: true, manifest: { includes_secrets: false } });
    const dir = join(server.home, 'backups');
    const stored = readFileSync(join(dir, made.json.name));
    expect(stored.subarray(0, 22).toString()).toBe('age-encryption.org/v1\n');
    expect(statSync(join(dir, `${made.json.name}.manifest.json`)).mode & 0o777).toBe(0o600);
    // Either key opens it; what is inside is an ordinary archive.
    expect(await names(await ageDecryptBuffer(stored, [parseIdentity(b.identity)]))).toContain('manifest.json');
    const listed = (await server.call('/api/system/backups', { key: admin })).json.backups;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ encrypted: true, manifest: { includes_secrets: false } });

    const restore = await server.call(`/api/system/backups/${made.json.name}/restore`, { method: 'POST', session: await owner() });
    expect(restore.status).toBe(400);
    expect(restore.json.error.message).toMatch(/encrypted/);
    const upload = await server.call('/api/system/restore', { method: 'POST', session: await owner(), body: stored, headers: GZIP });
    expect(upload.status).toBe(400);
    expect(upload.json.error.message).toMatch(/encrypted/);

    const download = await server.call('/api/system/backup', { method: 'POST', key: admin });
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/\.tar\.gz\.age"/);
    expect(await names(await ageDecryptBuffer(download.raw, [parseIdentity(a.identity)]))).toContain('db/moonpie.sqlite');

    expect((await server.call(`/api/system/backups/${made.json.name}`, { method: 'DELETE', key: admin })).json).toEqual({ deleted: true });
    expect(readdirSync(dir)).toEqual([]);

    // Back to plain once the list is emptied.
    expect((await setBackups({ encrypt_to: [] })).status).toBe(200);
    const plain = await server.call('/api/system/backups', { method: 'POST', key: admin, body: {} });
    expect(plain.json.name).toMatch(/\.tar\.gz$/);
    expect(plain.json.encrypted).toBe(false);
  });

  it('refuses a backup folder inside a folder that is backed up', async () => {
    const response = await setBackups({ dir: join(server.home, 'projects', 'backups') });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.json)).toMatch(/backups\.dir.*may not be inside/);
    expect((await server.call('/api/system/backups', { key: admin })).status).toBe(200);
    // A stale partial file of a backup cut short is removed when the service starts; it is never listed.
    const dir = join(server.home, 'backups');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'moonpie-backup-2026-11-01-03-00-00-scheduled.tar.gz.partial'), 'half');
    writeFileSync(join(dir, 'notes.partial'), 'not ours');
    ext.service()!.cleanPartials();
    expect(readdirSync(dir).sort()).toEqual(['notes.partial']);
    const outside = join(server.home, 'elsewhere');
    await setBackups({ dir: outside });
    expect((await server.call('/api/system/backups', { method: 'POST', key: admin, body: {} })).status).toBe(201);
    expect(readdirSync(outside)).toHaveLength(1);
  });

  it('a schedule never fires when it is turned on, fires at its hour, and keeps the newest N scheduled backups', async () => {
    const service = ext.service()!;
    await setBackups({ schedule: 'daily', hour: 3, keep: 2 });
    // Monday noon: today's 3 am is before the schedule existed.
    expect(await service.tick()).toBeNull(); // arms
    expect(await service.tick()).toBeNull();
    expect((await server.call('/api/system/backups', { key: admin })).json.schedule.next_at).toBe(Math.floor(new Date(2026, 10, 3, 3).getTime() / 1000));
    const manual = (await server.call('/api/system/backups', { method: 'POST', key: admin, body: {} })).json.name as string;

    const written: string[] = [];
    for (let day = 3; day <= 6; day++) {
      now = new Date(2026, 10, day, 3, 0, 30).getTime();
      const backup = await service.tick();
      expect(backup?.scheduled).toBe(true);
      written.push(backup!.name);
      expect(await service.tick()).toBeNull(); // once per slot
    }
    const names = (await server.call('/api/system/backups', { key: admin })).json.backups.map((b: { name: string }) => b.name);
    // The two newest scheduled ones and the one made by hand.
    expect(names.sort()).toEqual([manual, ...written.slice(-2)].sort());
    const audit = server.app.ctx.audit.list({ action: 'system.backup_scheduled' }).entries;
    expect(audit).toHaveLength(4);
    expect(audit[0]!.actor).toBe('system');

    // Down over a slot: the missed backup is made at the next step.
    now = new Date(2026, 10, 8, 9, 0, 0).getTime();
    expect((await service.tick())?.scheduled).toBe(true);

    // Changing the timing re-arms without firing.
    await setBackups({ schedule: 'weekly', weekday: 0, hour: 1 });
    expect(await service.tick()).toBeNull();
    expect((await server.call('/api/system/backups', { key: admin })).json.schedule).toMatchObject({ frequency: 'weekly', last: { ok: true, scheduled: true } });
  });

  it('a failed scheduled backup is recorded and audited, and the schedule goes on', async () => {
    const service = ext.service()!;
    // A regular file where the folder should be: the folder cannot be made.
    const blocked = join(server.home, 'not-a-folder');
    writeFileSync(blocked, 'x');
    await setBackups({ schedule: 'daily', hour: 3, dir: blocked });
    await service.tick();
    now = new Date(2026, 10, 3, 3, 1).getTime();
    expect(await service.tick()).toBeNull();
    await setBackups({ dir: null });
    const state = (await server.call('/api/system/backups', { key: admin })).json.schedule.last;
    expect(state).toMatchObject({ ok: false, scheduled: true });
    expect(state.error).toMatch(/EEXIST|ENOTDIR|exists|not a directory/);
  });
});
