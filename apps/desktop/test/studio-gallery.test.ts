import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_SELECTION, OWNER_VIEW_STORAGE, ownerAccountKey, readOwnerView, writeOwnerView, bulkSummary, clickSelect, detailRows, eachLimited, filterShown, presetSelect, pruneSelection, rerunRequest, sortJobs, mergeJobPages, stateQueriesOf } from '../src/shared/gallery';
import { mediaApi } from '../src/shared/media';
import { GenHttpError, MediaService } from '../src/main/media';
import { BULK_DELETE_ROUTE, cleanIds, downloadMany, favoriteMany, forgetBulkSupport, musicVoice, removeMany, rename, writeUnique, type GalleryIo } from '../src/main/studio-gallery';
import { StudioService } from '../src/main/studio';

const job = (id: string, over: Record<string, unknown> = {}) => ({ id, name: null as string | null, params: {} as Record<string, unknown>, created_at: 0, state: 'succeeded', favorite: false, kind: 'image', ...over }) as never as { id: string; name: string | null; params: Record<string, unknown>; created_at: number; state: string; favorite: boolean; kind: string };

describe('"Only mine" / "Everyone" in the Studio gallery', () => {
  const memory = (): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
  };

  it('starts on "Only mine" and remembers each tab per server and key', () => {
    const store = memory();
    const owner = ownerAccountKey({ id: 'srv1', keyTail: 'ab12' });
    const other = ownerAccountKey({ id: 'srv1', keyTail: 'cd34' });
    expect(owner).toBe('srv1:ab12');
    expect(ownerAccountKey(null)).toBe('none');
    for (const tab of ['images', '3d', 'sound', 'music', 'video', 'voice', 'avatar']) expect(readOwnerView(store, owner, tab)).toBe('me');
    writeOwnerView(store, owner, 'images', 'all');
    writeOwnerView(store, owner, 'music', 'all');
    writeOwnerView(store, owner, 'music', 'me');
    expect(readOwnerView(store, owner, 'images')).toBe('all');
    expect(readOwnerView(store, owner, 'music')).toBe('me');
    expect(readOwnerView(store, owner, 'video')).toBe('me');
    // Another key (another account) on the same server keeps its own choices.
    expect(readOwnerView(store, other, 'images')).toBe('me');
    expect(JSON.parse(store.data.get(`${OWNER_VIEW_STORAGE}.srv1:ab12`) ?? '{}')).toEqual({ images: 'all', music: 'me' });
  });

  it('survives junk and a missing storage', () => {
    const store = memory();
    store.data.set(`${OWNER_VIEW_STORAGE}.x`, '{not json');
    expect(readOwnerView(store, 'x', 'images')).toBe('me');
    store.data.set(`${OWNER_VIEW_STORAGE}.y`, '{"images":"everyone","video":"all"}');
    expect(readOwnerView(store, 'y', 'images')).toBe('me');
    expect(readOwnerView(store, 'y', 'video')).toBe('all');
    expect(readOwnerView(null, 'x', 'images')).toBe('me');
    expect(() => writeOwnerView(null, 'x', 'images', 'all')).not.toThrow();
  });

  it('the job list channel takes the choice', () => {
    const schema = mediaApi['studio.jobs'].schema;
    expect(schema.parse({ kind: 'image', owner: 'all' })).toMatchObject({ owner: 'all' });
    expect(() => schema.parse({ owner: 'everyone' })).toThrow();
  });
});

describe('gallery helpers', () => {
  it('sorts newest, oldest and by name', () => {
    const list = [job('a', { created_at: 2, name: 'banana' }), job('b', { created_at: 3, params: { prompt: 'Apple pie' } }), job('c', { created_at: 1, name: 'cherry 10' }), job('d', { created_at: 0, name: 'cherry 9' })];
    expect(sortJobs(list as never[], 'newest').map((j: { id: string }) => j.id)).toEqual(['b', 'a', 'c', 'd']);
    expect(sortJobs(list as never[], 'oldest').map((j: { id: string }) => j.id)).toEqual(['d', 'c', 'a', 'b']);
    expect(sortJobs(list as never[], 'name').map((j: { id: string }) => j.id)).toEqual(['b', 'a', 'd', 'c']);
    expect(list[0]!.id).toBe('a');
  });
  it('filters by what is shown and maps it to the server query', () => {
    const list = [job('a'), job('b', { state: 'failed' }), job('c', { state: 'cancelled' })];
    expect(filterShown(list as never[], 'ok').map((j: { id: string }) => j.id)).toEqual(['a']);
    expect(filterShown(list as never[], 'failed').map((j: { id: string }) => j.id)).toEqual(['b', 'c']);
    expect(filterShown(list as never[], 'all')).toHaveLength(3);
    // The server takes one state per request (a comma list is a 400), so "failed" is two requests.
    expect(stateQueriesOf('failed')).toEqual(['failed', 'cancelled']);
    expect(stateQueriesOf('ok')).toEqual(['succeeded']);
    expect(stateQueriesOf('all')).toEqual([]);
    const a = { id: 'a', created_at: 3 };
    const b = { id: 'b', created_at: 5 };
    const c = { id: 'c', created_at: 1 };
    expect(mergeJobPages([[a, c], [b, a]], 60).map((j) => j.id)).toEqual(['b', 'a', 'c']);
    expect(mergeJobPages([[a, c], [b]], 2).map((j) => j.id)).toEqual(['b', 'a']);
  });
  it('selects with clicks, shift ranges and presets', () => {
    const order = ['a', 'b', 'c', 'd', 'e'];
    let s = clickSelect(EMPTY_SELECTION, 'b', order);
    expect([...s.ids]).toEqual(['b']);
    s = clickSelect(s, 'd', order, true);
    expect([...s.ids].sort()).toEqual(['b', 'c', 'd']);
    s = clickSelect(s, 'c', order);
    expect([...s.ids].sort()).toEqual(['b', 'd']);
    expect(s.anchor).toBe('c');
    // Shift without an anchor in the list: an ordinary toggle.
    expect([...clickSelect({ ids: new Set(), anchor: 'zz' }, 'a', order, true).ids]).toEqual(['a']);
    const jobs = [job('a'), job('b', { state: 'failed' }), job('c', { favorite: true })];
    expect([...presetSelect(jobs as never[], 'all').ids]).toEqual(['a', 'b', 'c']);
    expect([...presetSelect(jobs as never[], 'failed').ids]).toEqual(['b']);
    expect([...presetSelect(jobs as never[], 'unstarred').ids]).toEqual(['a', 'b']);
    expect([...presetSelect(jobs as never[], 'invert', new Set(['a'])).ids]).toEqual(['b', 'c']);
    expect(presetSelect(jobs as never[], 'none').ids.size).toBe(0);
    const pruned = pruneSelection({ ids: new Set(['a', 'x']), anchor: 'x' }, ['a', 'b']);
    expect([...pruned.ids]).toEqual(['a']);
    expect(pruned.anchor).toBeNull();
    const same = { ids: new Set(['a']), anchor: 'a' };
    expect(pruneSelection(same, ['a'])).toBe(same);
  });
  it('rebuilds the request of a job for Run again', () => {
    const img = rerunRequest({ kind: 'image', name: 'Moon', parent_id: null, params: { prompt: 'a moon pie', width: 512, seed: 7, reference_ids: ['img_1'], references: 2, empty: '' } } as never);
    expect(img).toEqual({ kind: 'image', body: { prompt: 'a moon pie', width: 512, seed: 7, reference_image_ids: ['img_1'], name: 'Moon' }, uploads: '1 reference picture' });
    expect(rerunRequest({ kind: 'cutout', name: null, parent_id: 'img_9', params: {} } as never)).toEqual({ kind: 'cutout', body: { image_id: 'img_9' }, uploads: null });
    expect(rerunRequest({ kind: '3d', name: null, parent_id: 'img_9', params: { engine: 'trellis', inputs: 1 } } as never).body).toEqual({ engine: 'trellis', image_base64: 'moonpie-job:img_9' });
    expect(rerunRequest({ kind: '3d', name: null, parent_id: null, params: { inputs: 3 } } as never).uploads).toBe('3 pictures');
    expect(rerunRequest({ kind: 'music', name: null, parent_id: null, params: { prompt: 'pop', reference: 'mus_1', secret: 'x' } } as never).body).toEqual({ prompt: 'pop', reference_job_id: 'mus_1' });
    expect(rerunRequest({ kind: 'music', name: null, parent_id: null, params: { reference: 'upload' } } as never).uploads).toBe('the reference audio');
    expect(rerunRequest({ kind: 'video', name: null, parent_id: null, params: { prompt: 'x', inputs: [{}, {}] } } as never).uploads).toBe('2 input pictures');
    expect(rerunRequest({ kind: 'voice', name: null, parent_id: null, params: { input: 'hi' } } as never).kind).toBeNull();
  });
  it('summarises bulk results and lists details', () => {
    expect(bulkSummary('Deleted', { done: ['a', 'b'], failed: [] })).toBe('Deleted 2 items');
    expect(bulkSummary('Deleted', { done: ['a'], failed: [{ id: 'b', error: 'busy' }] })).toBe('Deleted 1 of 2 items; 1 failed: busy');
    expect(bulkSummary('Deleted', { done: [], failed: [{ id: 'b', error: 'busy' }] })).toBe('Nothing deleted: busy');
    const rows = detailRows({ id: 'img_1', kind: 'image', model: 'flux', state: 'succeeded', created_at: 1, started_at: 10, finished_at: 14.26, parent_id: null, files: [{ name: 'image.png' }], metadata: { width: 512, height: 768 }, params: { prompt: 'p', seed: 3, steps: 4, image: 'data:image/png;base64,AAAA', meta: { x: 1 } } } as never);
    expect(rows).toEqual([
      { label: 'Model', value: 'flux' },
      { label: 'State', value: 'succeeded' },
      { label: 'Took', value: '4.3 s' },
      { label: 'Seed', value: '3' },
      { label: 'Size', value: '512 × 768' },
      { label: 'Files', value: 'image.png' },
      { label: 'steps', value: '4' },
    ]);
  });
  it('runs at most N at a time and keeps the order of the results', async () => {
    let running = 0;
    let peak = 0;
    const r = await eachLimited(['a', 'b', 'c', 'd', 'e', 'f'], 2, async (id) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((res) => setTimeout(res, id === 'a' ? 20 : 2));
      running--;
      if (id === 'c') throw new Error('nope');
    });
    expect(peak).toBe(2);
    expect(r.done).toEqual(['a', 'b', 'd', 'e', 'f']);
    expect(r.failed).toEqual([{ id: 'c', error: 'nope' }]);
  });
  it('validates the new IPC channels', () => {
    expect(mediaApi['studio.removeMany'].schema.safeParse({ jobIds: ['img_1'] }).success).toBe(true);
    expect(mediaApi['studio.removeMany'].schema.safeParse({ jobIds: [] }).success).toBe(false);
    expect(mediaApi['studio.removeMany'].schema.safeParse({ jobIds: ['../etc'] }).success).toBe(false);
    expect(mediaApi['studio.removeMany'].schema.safeParse({ jobIds: Array.from({ length: 201 }, (_, i) => `j${i}`) }).success).toBe(false);
    expect(mediaApi['studio.musicVoice'].schema.safeParse({ job_id: 'mus_1', voice: 'v1234abcd', pitch: 'auto' }).success).toBe(true);
    expect(mediaApi['studio.musicVoice'].schema.safeParse({ job_id: 'mus_1', voice: 'v/1', pitch: 'auto' }).success).toBe(false);
    expect(mediaApi['studio.musicVoice'].schema.safeParse({ job_id: 'mus_1', voice: 'v1', pitch: 24 }).success).toBe(false);
    expect(mediaApi['studio.rename'].schema.safeParse({ jobId: 'img_1', name: '' }).success).toBe(true);
  });
});

/* ------------------------------------------------ main, with a fake io */

interface Call {
  path: string;
  method: string;
  json: unknown;
}
function fakeIo(handler: (c: Call) => unknown, baseUrl = 'http://fake'): GalleryIo & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    baseUrl,
    calls,
    json: async <T,>(path: string, init: { method?: string; json?: unknown } = {}) => {
      const c = { path, method: init.method ?? 'GET', json: init.json };
      calls.push(c);
      return (await handler(c)) as T;
    },
  };
}

describe('bulk actions', () => {
  beforeEach(() => forgetBulkSupport());
  it('uses the bulk route when the server has it', async () => {
    const io = fakeIo((c) => (c.path === BULK_DELETE_ROUTE ? { deleted: ['a'], failed: [{ id: 'b', error: { message: 'still running' } }] } : null));
    const r = await removeMany(io, ['a', 'b', 'a']);
    expect(r).toEqual({ done: ['a'], failed: [{ id: 'b', error: 'still running' }], bulk: true });
    expect(io.calls).toEqual([{ path: BULK_DELETE_ROUTE, method: 'POST', json: { ids: ['a', 'b'] } }]);
  });
  it('reads the library answer: not_found counts as deleted, busy as failed', async () => {
    const io = fakeIo((c) => (c.path === BULK_DELETE_ROUTE ? { deleted: ['a'], not_found: ['gone'], busy: ['run'], failed: [], freed_bytes: 10 } : null));
    expect(BULK_DELETE_ROUTE).toBe('/v1/jobs/bulk-delete');
    const r = await removeMany(io, ['a', 'gone', 'run']);
    expect(r).toEqual({ done: ['a', 'gone'], failed: [{ id: 'run', error: 'Still running: cancel it first' }], bulk: true });
  });
  it('falls back to one delete per job when the bulk route is missing, and remembers that', async () => {
    const io = fakeIo((c) => {
      if (c.path === BULK_DELETE_ROUTE) throw new GenHttpError(404, 'not_found', 'Not found');
      if (c.path === '/v1/jobs/b') throw new GenHttpError(409, 'conflict', 'The job is still running');
      if (c.path === '/v1/jobs/gone') throw new GenHttpError(404, 'not_found', 'Unknown job');
      return null;
    });
    const r = await removeMany(io, ['a', 'b', 'gone']);
    expect(r).toEqual({ done: ['a', 'gone'], failed: [{ id: 'b', error: 'The job is still running' }], bulk: false });
    expect(io.calls.filter((c) => c.method === 'DELETE').map((c) => c.path).sort()).toEqual(['/v1/jobs/a', '/v1/jobs/b', '/v1/jobs/gone']);
    io.calls.length = 0;
    await removeMany(io, ['c']);
    expect(io.calls.map((c) => c.path)).toEqual(['/v1/jobs/c']);
  });
  it('passes other errors of the bulk route on (no silent fallback on 403)', async () => {
    const io = fakeIo(() => {
      throw new GenHttpError(403, 'scope_denied', 'no');
    });
    await expect(removeMany(io, ['a'])).rejects.toMatchObject({ status: 403 });
  });
  it('refuses more than 200 ids', () => {
    expect(() => cleanIds(Array.from({ length: 201 }, (_, i) => `j${i}`))).toThrow(/At most 200/);
  });
  it('stars many, renames and sings in a library voice', async () => {
    const io = fakeIo((c) => (c.path === '/v1/music/voice' ? { id: 'mus_2', jobs: [{ id: 'mus_2' }] } : { id: 'x', name: (c.json as { name?: string } | undefined)?.name ?? null }));
    const r = await favoriteMany(io, ['a', 'b'], true);
    expect(r.done).toEqual(['a', 'b']);
    expect(io.calls.every((c) => c.method === 'PATCH' && (c.json as { favorite: boolean }).favorite === true)).toBe(true);
    io.calls.length = 0;
    await rename(io, 'img_1', '  Moon\npie  ');
    expect(io.calls[0]).toEqual({ path: '/v1/jobs/img_1', method: 'PATCH', json: { name: 'Moon pie' } });
    await expect(rename(io, 'img_1', 'x'.repeat(81))).rejects.toThrow(/80/);
    io.calls.length = 0;
    const made = await musicVoice(io, { job_id: 'mus_1', voice: 'v12345678', pitch: -12, quality: 'fast', similarity: undefined });
    expect(made.id).toBe('mus_2');
    expect(io.calls[0]).toEqual({ path: '/v1/music/voice', method: 'POST', json: { job_id: 'mus_1', voice: 'v12345678', pitch: -12, quality: 'fast' } });
  });
  it('saves many files into one folder without overwriting', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-bulk-'));
    const r = await downloadMany(['a', 'b', 'c'], dir, async (id) => {
      if (id === 'c') throw new Error('It has no result.');
      return { name: '../moon pie.png', data: new Uint8Array([id.charCodeAt(0)]) };
    });
    expect(r.folder).toBe(dir);
    expect(r.done).toEqual(['a', 'b']);
    expect(r.failed).toEqual([{ id: 'c', error: 'It has no result.' }]);
    expect(readdirSync(dir).sort()).toEqual(['moon_pie-2.png', 'moon_pie.png']);
    expect(await downloadMany(['a'], null, async () => ({ name: 'x', data: new Uint8Array() }))).toEqual({ folder: null, done: [], failed: [] });
    const p = await writeUnique(dir, '.hidden', new Uint8Array([1]));
    expect(nodePath.dirname(p)).toBe(dir);
    expect(nodePath.basename(p).startsWith('.')).toBe(false);
  });
});

/* ------------------------------------ StudioService against a fake server */

let server: Server;
let base = '';
const deleted: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? '';
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url === BULK_DELETE_ROUTE) return json(404, { error: { code: 'not_found', message: 'No route' } });
    const m = /^\/v1\/jobs\/([\w-]+)$/.exec(url);
    if (m && req.method === 'DELETE') {
      deleted.push(m[1]!);
      return res.writeHead(204).end();
    }
    if (m && req.method === 'GET') return json(200, { id: m[1], kind: 'image', state: m[1] === 'bad' ? 'failed' : 'succeeded', name: 'Moon', params: {}, files: [], outputs: ['image.png'] });
    if (/^\/v1\/jobs\/[\w-]+\/result$/.test(url)) return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('PNG'));
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => {}, emit: () => {} } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('StudioService gallery actions', () => {
  beforeEach(() => forgetBulkSupport());
  it('deletes many over an old server (no bulk route, 204 answers)', async () => {
    deleted.length = 0;
    const r = await studio().removeMany(['img_1', 'img_2']);
    expect(r).toEqual({ done: ['img_1', 'img_2'], failed: [], bulk: false });
    expect(deleted.sort()).toEqual(['img_1', 'img_2']);
  });
  it('saves the selected results into the save folder', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-bulk-save-'));
    process.env.MOONPIE_E2E_SAVE_DIR = dir;
    try {
      const r = await studio().downloadMany(['img_1', 'img_2', 'bad']);
      expect(r.done).toEqual(['img_1', 'img_2']);
      expect(r.failed.map((f) => f.id)).toEqual(['bad']);
      expect(readdirSync(dir).sort()).toEqual(['moon-2.png', 'moon.png']);
      expect(readFileSync(nodePath.join(dir, 'moon.png'), 'utf8')).toBe('PNG');
    } finally {
      delete process.env.MOONPIE_E2E_SAVE_DIR;
    }
  });
});
