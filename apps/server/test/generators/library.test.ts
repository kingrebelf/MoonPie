import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobKind } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readZip } from '../../src/agents/zip.js';
import { KIND_DIR } from '../../src/generators/jobs.js';
import { bulkIds, cleanTag } from '../../src/generators/library.js';
import { startGenServer, type GenServer } from './helpers.js';

/**
 * The media library (docs/LIBRARY.md): bulk delete, bulk favourite and tags, zip download, collections and the
 * cross-kind listing. No worker runs here: the jobs are written straight into the database with their files, as a
 * finished generation leaves them.
 */
describe('generators: media library and mass delete', () => {
  let server: GenServer;
  let alice: { key: string; id: string };
  let bob: { key: string; id: string };
  let admin: string;
  let imagesOnly: { key: string; id: string };
  let seq = 0;

  const make = (owner: string, kind: JobKind, options: { state?: string; name?: string; prompt?: string; favorite?: boolean; created?: number; hidden?: boolean; file?: string; bytes?: number } = {}): string => {
    seq += 1;
    const prefix = { image: 'img_', cutout: 'cut_', '3d': 'a3d_', sound: 'snd_', music: 'mus_', video: 'vid_', avatar: 'avt_', voice: 'tts_', train: 'tr_', render: 'rnd_' }[kind];
    const id = `${prefix}${String(seq).padStart(4, '0')}abcdefgh`;
    const state = options.state ?? 'succeeded';
    const file = options.file ?? { image: 'image.png', cutout: 'image.png', '3d': 'mesh.npz', sound: 'audio.wav', music: 'audio.wav', video: 'video.mp4', avatar: 'speak.mp4', voice: 'speech.mp3', train: 'run.json', render: 'image.png' }[kind];
    const bytes = options.bytes ?? 100;
    const params = {
      op: 'generate',
      spec: {},
      public: { prompt: options.prompt ?? `a ${kind} number ${seq}` },
      meta: { ...(options.name ? { name: options.name } : {}), ...(options.favorite ? { favorite: true } : {}), ...(options.hidden ? { hidden: true } : {}) },
      lease: true,
      attempts: 1,
      files: state === 'succeeded' ? [{ name: file, bytes }] : [],
      result: {},
    };
    const created = options.created ?? 1_700_000_000 + seq;
    server.app.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, key_id, user_id, params, outputs, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, kind, kind, state, owner, null, JSON.stringify(params), JSON.stringify(state === 'succeeded' ? [file] : []), created, created + 1,
    );
    if (state === 'succeeded') {
      const dir = join(server.app.ctx.paths.outputs, KIND_DIR[kind], id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), Buffer.alloc(bytes, seq % 250));
    }
    return id;
  };
  const dirOf = (kind: JobKind, id: string): string => join(server.app.ctx.paths.outputs, KIND_DIR[kind], id);
  const exists = (id: string): boolean => server.app.ctx.db.get('SELECT 1 AS x FROM jobs WHERE id = ?', id) !== undefined;

  beforeAll(async () => {
    server = await startGenServer({ models: {}, workerPortBase: 9640 });
    const a = server.createKey({ name: 'alice' });
    const b = server.createKey({ name: 'bob' });
    const i = server.createKey({ name: 'images only', scopes: ['images'] });
    alice = { key: a.key, id: a.api_key.id };
    bob = { key: b.key, id: b.api_key.id };
    imagesOnly = { key: i.key, id: i.api_key.id };
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it('validates ids and tags', () => {
    expect(bulkIds({ ids: ['img_abcdefgh1', 'img_abcdefgh1'] })).toEqual(['img_abcdefgh1']);
    expect(() => bulkIds({ ids: [] })).toThrow(/1 to/);
    expect(() => bulkIds({ ids: ['../etc'] })).toThrow(/job ids/);
    expect(() => bulkIds({ ids: 'img_abcdefgh1' })).toThrow();
    expect(cleanTag('  sunset   pics ')).toBe('sunset pics');
    expect(cleanTag('')).toBeNull();
    expect(cleanTag('x'.repeat(41))).toBeNull();
    expect(cleanTag(3)).toBeNull();
  });

  it('bulk delete removes the caller\'s jobs of every kind with their files, and never somebody else\'s', async () => {
    const mine = [make(alice.id, 'image'), make(alice.id, 'music'), make(alice.id, 'video'), make(alice.id, 'sound', { state: 'failed' })];
    const theirs = make(bob.id, 'image');
    const response = await server.call('/v1/jobs/bulk-delete', { key: alice.key, body: { ids: [...mine, theirs, 'img_doesnotexist1'] } });
    expect(response.status).toBe(200);
    expect(response.json.deleted.sort()).toEqual([...mine].sort());
    expect(response.json.not_found.sort()).toEqual([theirs, 'img_doesnotexist1'].sort());
    expect(response.json.busy).toEqual([]);
    expect(response.json.freed_bytes).toBe(300);
    for (const id of mine) expect(exists(id)).toBe(false);
    expect(existsSync(dirOf('image', mine[0] as string))).toBe(false);
    expect(exists(theirs)).toBe(true);
    expect(existsSync(dirOf('image', theirs))).toBe(true);
    // An admin may act on every job.
    const again = await server.call('/v1/jobs/bulk-delete', { key: admin, body: { ids: [theirs] } });
    expect(again.json.deleted).toEqual([theirs]);
  });

  it('bulk actions respect scopes, hidden jobs and input limits', async () => {
    const song = make(imagesOnly.id, 'music');
    const picture = make(imagesOnly.id, 'image');
    const derived = make(imagesOnly.id, 'image', { hidden: true });
    const response = await server.call('/v1/jobs/bulk-delete', { key: imagesOnly.key, body: { ids: [song, picture, derived] } });
    expect(response.json.deleted).toEqual([picture]);
    expect(response.json.not_found.sort()).toEqual([song, derived].sort());
    expect((await server.call('/v1/jobs/bulk-delete', { key: alice.key, body: { ids: Array.from({ length: 501 }, (_, n) => `img_${String(n).padStart(8, '0')}`) } })).status).toBe(422);
    expect((await server.call('/v1/jobs/bulk-delete', { body: { ids: [picture] } })).status).toBe(401);
  });

  it('the studio page copy only reaches that studio\'s kinds', async () => {
    const image = make(alice.id, 'image');
    const sound = make(alice.id, 'sound');
    const response = await server.call('/api/studio/v1/jobs/bulk-delete', { port: server.studio.images, key: alice.key, body: { ids: [image, sound] } });
    expect(response.status).toBe(200);
    expect(response.json.deleted).toEqual([image]);
    expect(response.json.not_found).toEqual([sound]);
    // Collections live on the main API only.
    expect((await server.call('/api/studio/v1/collections', { port: server.studio.images, key: alice.key })).status).toBe(404);
  });

  it('bulk favourite and tags, then the library filters by them', async () => {
    const a = make(alice.id, 'image', { name: 'Red barn' });
    const b = make(alice.id, 'music', { prompt: 'lofi rain' });
    const c = make(alice.id, '3d');
    const bobs = make(bob.id, 'image');
    const update = await server.call('/v1/jobs/bulk-update', { key: alice.key, body: { ids: [a, b, bobs], favorite: true, add_tags: ['Farm', 'keep'] } });
    expect(update.status).toBe(200);
    expect(update.json.updated.sort()).toEqual([a, b].sort());
    expect(update.json.not_found).toEqual([bobs]);
    expect(update.json.jobs.find((job: { id: string }) => job.id === a)).toMatchObject({ favorite: true, tags: ['Farm', 'keep'] });
    await server.call('/v1/jobs/bulk-update', { key: alice.key, body: { ids: [b], remove_tags: ['farm'] } });
    expect((await server.call('/v1/jobs/bulk-update', { key: alice.key, body: { ids: [a] } })).status).toBe(422);
    expect((await server.call('/v1/jobs/bulk-update', { key: alice.key, body: { ids: [a], add_tags: [''] } })).status).toBe(422);

    const ids = async (query: string, key = alice.key): Promise<string[]> => (await server.call(`/v1/library${query}`, { key })).json.jobs.map((job: { id: string }) => job.id);
    expect(await ids('?favorites=1')).toEqual([b, a]);
    expect(await ids('?tag=farm')).toEqual([a]);
    expect(await ids('?q=lofi')).toEqual([b]);
    expect(await ids('?q=barn')).toEqual([a]);
    expect(await ids('?q=keep')).toEqual([b, a]);
    expect(await ids('?kind=3d')).toContain(c);
    expect(await ids('?kind=3d')).not.toContain(a);
    expect(await ids('?sort=oldest&favorites=1')).toEqual([a, b]);
    expect(await ids(`?after=${1_700_000_000 + seq - 1}`)).toEqual([c]);
    // Bob does not see Alice's jobs; the admin sees everyone's unless it asks for its own.
    expect(await ids('', bob.key)).toEqual([bobs]);
    expect(await ids('?tag=farm', admin)).toEqual([a]);
    expect(await ids('?mine=1', admin)).toEqual([]);
    expect((await server.call('/v1/library?sort=random', { key: alice.key })).status).toBe(400);

    const summary = (await server.call('/v1/library/summary', { key: alice.key })).json;
    expect(summary.kinds).toMatchObject({ music: 1, '3d': 1 });
    expect(summary.favorites).toBe(2);
    expect(summary.tags).toEqual(expect.arrayContaining([{ tag: 'Farm', count: 1 }, { tag: 'keep', count: 2 }]));
    expect(summary.bytes).toBeGreaterThan(0);
  });

  it('collections: create, add, list, filter, remove and delete, owner only', async () => {
    const a = make(alice.id, 'image');
    const b = make(alice.id, 'video');
    const bobs = make(bob.id, 'image');
    const created = await server.call('/v1/collections', { key: alice.key, body: { name: 'Mood board', color: 'teal', icon: 'palette', ids: [a] } });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect(created.json).toMatchObject({ name: 'Mood board', color: 'teal', icon: 'palette', added: [a] });
    expect((await server.call('/v1/collections', { key: alice.key, body: { name: 'mood BOARD' } })).status).toBe(409);
    expect((await server.call('/v1/collections', { key: alice.key, body: { name: 'x', color: 'plaid' } })).status).toBe(422);

    const add = await server.call(`/v1/collections/${id}/items`, { key: alice.key, body: { ids: [b, bobs] } });
    expect(add.json).toMatchObject({ added: [b], not_found: [bobs] });
    const list = (await server.call('/v1/collections', { key: alice.key })).json.collections;
    expect(list).toEqual([expect.objectContaining({ id, name: 'Mood board', count: 2 })]);
    const inside = (await server.call(`/v1/library?collection=${id}`, { key: alice.key })).json;
    expect(inside.jobs.map((job: { id: string }) => job.id)).toEqual([b, a]);
    expect(inside.jobs[0].collections).toEqual([id]);

    // Somebody else's collection does not exist for Bob (nor for an admin: collections are personal).
    expect((await server.call(`/v1/library?collection=${id}`, { key: bob.key })).status).toBe(404);
    expect((await server.call(`/v1/collections/${id}/items`, { key: bob.key, body: { ids: [bobs] } })).status).toBe(404);
    expect((await server.call(`/v1/collections/${id}`, { key: admin, method: 'DELETE' })).status).toBe(404);

    const renamed = await server.call(`/v1/collections/${id}`, { key: alice.key, method: 'PATCH', body: { name: 'Mood', icon: 'heart' } });
    expect(renamed.json).toMatchObject({ name: 'Mood', icon: 'heart', color: 'teal' });
    expect((await server.call(`/v1/collections/${id}/items/remove`, { key: alice.key, body: { ids: [a] } })).json.removed).toBe(1);
    // Deleting a job takes it out of its collections too.
    await server.call('/v1/jobs/bulk-delete', { key: alice.key, body: { ids: [b] } });
    expect((await server.call('/v1/collections', { key: alice.key })).json.collections[0].count).toBe(0);
    expect((await server.call(`/v1/collections/${id}`, { key: alice.key, method: 'DELETE' })).json).toMatchObject({ deleted: true });
    expect(exists(a)).toBe(true);
  });

  it('downloads many results as one zip with a manifest', async () => {
    const a = make(alice.id, 'image', { name: 'Cat' });
    const b = make(alice.id, 'image', { name: 'Cat' });
    const c = make(alice.id, 'music', { name: 'Tune' });
    const failed = make(alice.id, 'video', { state: 'failed' });
    const bobs = make(bob.id, 'image');
    const response = await server.call('/v1/jobs/bulk-download', { key: alice.key, body: { ids: [a, b, c, failed, bobs] } });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['content-disposition']).toMatch(/attachment; filename="moonpie-3-results-/);
    const entries = readZip(response.raw, { maxEntries: 100, maxEntryBytes: 1_000_000 });
    expect(entries.map((entry) => entry.path).sort()).toEqual(['images/Cat-2.png', 'images/Cat.png', 'manifest.json', 'music/Tune.wav']);
    const manifest = JSON.parse(entries.find((entry) => entry.path === 'manifest.json')!.read().toString('utf8'));
    expect(manifest.results).toHaveLength(3);
    expect(manifest.skipped).toEqual([{ id: failed, reason: 'failed' }, { id: bobs, reason: 'not found' }]);
    expect((await server.call('/v1/jobs/bulk-download', { key: alice.key, body: { ids: [failed] } })).status).toBe(404);
  });
});
