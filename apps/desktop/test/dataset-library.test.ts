import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { api, CHANNELS, parseRequest } from '../src/shared/api';
import { hubAssetRoute, libraryChannels, DATASET_IMAGES_BATCH_MAX_BYTES } from '../src/shared/training-api';
import { trainingHandlers } from '../src/main/training';
import { GenHttpError } from '../src/main/media';
import { BlobUrlCache, uploadBatches } from '../src/renderer/screens/studio/library-cache';

const ev = {} as never;
const MB = 1024 * 1024;

function harness(answer: (method: string, route: string, json: unknown) => unknown = () => ({})) {
  const seen: string[] = [];
  const forms: { route: string; parts: [string, string, number][] }[] = [];
  let saveTo: string | null = null;
  const h = trainingHandlers({
    auth: () => ({ url: 'http://srv', apiKey: 'mp_k' }),
    request: async (_auth, route, init) => {
      seen.push(`${init.method ?? 'GET'} ${route}`);
      return answer(init.method ?? 'GET', route, init.json);
    },
    fetch: async (_auth, route, init) => {
      seen.push(`${init.method ?? 'GET'} ${route}`);
      if (init.body) {
        const parts: [string, string, number][] = [];
        for (const [name, value] of init.body.entries()) parts.push([name, (value as File).name, (value as File).size]);
        forms.push({ route, parts });
        return Response.json({ added: parts.length, corrupt: 0, captions: 0, skipped: [], dataset: { id: 'ds_abcdef' }, id: 'img1' });
      }
      if (route.startsWith('/v1/training/hub/avatar/nobody')) throw new GenHttpError(404, 'not_found', 'no');
      if (init.method === 'DELETE') return Response.json({ image: { id: 'img1', has_control: false } });
      if (route.includes('/exports/')) return new Response('export-bytes', { headers: { 'content-type': 'application/zip' } });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/webp' } });
    },
    saveTarget: async () => saveTo,
  });
  return { h, seen, forms, setSave: (p: string | null) => (saveTo = p) };
}

describe('the Dataset Library over IPC', () => {
  it('has every library channel in the contract', () => {
    for (const name of Object.keys(libraryChannels)) expect(CHANNELS).toContain(name);
  });

  it('checks ids, image ids, repos, export names and asset URLs', () => {
    expect(() => parseRequest('training.libImagePatch', { id: 'ds_abcdef', image: 'img_01-a', patch: {} })).not.toThrow();
    expect(() => parseRequest('training.libImagePatch', { id: 'ds_abcdef', image: '../x', patch: {} })).toThrow();
    expect(() => parseRequest('training.libImagePatch', { id: 'ds_abcdef', image: 'A'.repeat(41), patch: {} })).toThrow();
    expect(() => parseRequest('training.libImageBytes', { id: 'tr_abcdef', image: 'a', kind: 'thumb' })).toThrow();
    expect(() => parseRequest('training.libImageBytes', { id: 'ds_abcdef', image: 'a', kind: 'secret' })).toThrow();
    expect(() => parseRequest('training.hubDataset', { repo: 'owner/name' })).not.toThrow();
    expect(() => parseRequest('training.hubDataset', { repo: 'owner/name/../x' })).toThrow();
    expect(() => parseRequest('training.hubDataset', { repo: 'https://evil' })).toThrow();
    expect(() => parseRequest('training.hubAvatar', { name: 'unsloth' })).not.toThrow();
    expect(() => parseRequest('training.hubAvatar', { name: '../etc' })).toThrow();
    expect(() => parseRequest('training.libExportSave', { id: 'ds_abcdef', file: 'export-1.zip' })).not.toThrow();
    for (const file of ['..', '.', 'a/b.zip', 'a\\b', '']) expect(() => parseRequest('training.libExportRemove', { id: 'ds_abcdef', file })).toThrow();
    expect(() => parseRequest('training.libRestore', { id: 'ds_abcdef', version: 0 })).toThrow();
    expect(() => parseRequest('training.libExportStart', { id: 'ds_abcdef', req: { format: 'exe' } })).toThrow();
    expect(() => parseRequest('training.libTags', { x: 1 })).toThrow();

    expect(hubAssetRoute('/v1/training/hub/asset?u=https%3A%2F%2Fdatasets-server.huggingface.co%2Fa.jpg')).toBe('/v1/training/hub/asset?u=https%3A%2F%2Fdatasets-server.huggingface.co%2Fa.jpg');
    for (const bad of ['https://evil.example/v1/training/hub/asset?u=x', '//evil.example/v1/training/hub/asset?u=x', '/v1/training/hub/asset', '/v1/training/hub/asset/../../../v1/admin?x', '/v1/training/hub/assetx?u=1', '/v1/training/hub/asset?u=1#f', '/v1/admin?x'])
      expect(hubAssetRoute(bad)).toBeNull();
    expect(() => parseRequest('training.hubAsset', { url: 'https://evil.example/x.png' })).toThrow();
  });

  it('caps image upload batches at 64 MB (a single big file goes alone) and keeps names relative', () => {
    const f = (n: number) => ({ path: 'a.png', data: new Uint8Array(n) });
    expect(() => parseRequest('training.libImagesAdd', { id: 'ds_abcdef', files: [f(10), f(10)] })).not.toThrow();
    expect(() => parseRequest('training.libImagesAdd', { id: 'ds_abcdef', files: [f(40 * MB), f(30 * MB)] })).toThrow(/64 MB/);
    expect(() => parseRequest('training.libImagesAdd', { id: 'ds_abcdef', files: [f(70 * MB)] })).not.toThrow();
    for (const path of ['/etc/passwd', '../a.png', 'a/../../b.png', 'a\\b.png', 'a//b.png'])
      expect(() => parseRequest('training.libImagesAdd', { id: 'ds_abcdef', files: [{ path, data: new Uint8Array(1) }] })).toThrow();
    expect(() => parseRequest('training.libImageFilePut', { id: 'ds_abcdef', image: 'a', kind: 'mask', data: new Uint8Array(65 * MB) })).toThrow();

    const sizes = [30, 30, 30, 100, 1, 1].map((m) => ({ size: m * MB }));
    expect(uploadBatches(sizes).map((b) => b.length)).toEqual([2, 1, 1, 2]);
    expect(uploadBatches(sizes).every((b) => b.length === 1 || b.reduce((n, x) => n + x.size, 0) <= DATASET_IMAGES_BATCH_MAX_BYTES)).toBe(true);
    expect(uploadBatches([])).toEqual([]);
  });

  it('builds every route from validated parts and unwraps list answers', async () => {
    const { h, seen, forms } = harness((method, route) => {
      if (route === '/v1/training/datasets/tags') return { tags: [{ tag: 'a', count: 2 }] };
      if (route === '/v1/training/datasets/templates') return { templates: [{ id: 't' }] };
      if (route === '/v1/training/caption-models') return { models: [{ id: 'm', label: 'M', loaded: true }] };
      if (route.endsWith('/versions') && method === 'GET') return { versions: [{ version: 2 }] };
      if (route.endsWith('/exports') && method === 'GET') return { exports: [{ file: 'e.zip' }] };
      if (route.includes('/rows?')) return { rows: [{ text: 'mapped', _raw: { q: 'raw' } }], total: 7, offset: 5 };
      if (route.endsWith('/split')) return { datasets: [{ id: 'ds_a' }, { id: 'ds_b' }] };
      return { dataset: { id: 'ds_abcdef' } };
    });
    expect(await h['training.libTags'](undefined, ev)).toEqual([{ tag: 'a', count: 2 }]);
    expect(await h['training.libTemplates'](undefined, ev)).toEqual([{ id: 't' }]);
    expect(await h['training.libCaptionModels'](undefined, ev)).toEqual([{ id: 'm', label: 'M', loaded: true }]);
    expect(await h['training.libVersions']({ id: 'ds_abcdef' }, ev)).toEqual([{ version: 2 }]);
    expect(await h['training.libExports']({ id: 'ds_abcdef' }, ev)).toEqual([{ file: 'e.zip' }]);
    expect(await h['training.libRawRows']({ id: 'ds_abcdef', offset: 5, limit: 10 }, ev)).toEqual({ rows: [{ q: 'raw' }], total: 7, offset: 5 });
    expect(await h['training.libSplit']({ id: 'ds_abcdef', req: { train: 0.8, val: 0.2, test: 0, seed: 1, in_place: false } }, ev)).toEqual({ datasets: [{ id: 'ds_a' }, { id: 'ds_b' }] });
    expect(await h['training.libResume']({ id: 'ds_abcdef' }, ev)).toEqual({ id: 'ds_abcdef' });

    await h['training.hubCurated'](undefined, ev);
    await h['training.hubSearch']({ q: 'cats & dogs', sort: 'downloads', task: 'caption', limit: 20 }, ev);
    await h['training.hubDataset']({ repo: 'some-org/data.set' }, ev);
    await h['training.hubPreview']({ repo: 'some-org/data.set', config: 'default', split: 'train' }, ev);
    expect(await h['training.hubAvatar']({ name: 'unsloth' }, ev)).toEqual({ type: 'image/webp', data: new Uint8Array([1, 2, 3]) });
    expect(await h['training.hubAvatar']({ name: 'nobody' }, ev)).toBeNull();
    await h['training.hubAsset']({ url: '/v1/training/hub/asset?u=x' }, ev);
    await h['training.libDownload']({ repo: 'a/b', split: 'train', max_rows: 0, tags: [] }, ev);
    await h['training.libDownloads'](undefined, ev);
    await h['training.libCancel']({ id: 'ds_abcdef' }, ev);
    await h['training.libCreate']({ name: 'n', modality: 'image', format: 'chat', image_kind: 'caption', description: '', tags: [], rows: [] }, ev);
    await h['training.libPatch']({ id: 'ds_abcdef', patch: { tags: ['x'] } }, ev);
    await h['training.libParse']({ text: 'a', kind: 'auto', format: 'chat', header: true }, ev);
    await h['training.libRowsEdit']({ id: 'ds_abcdef', edit: { set: [], delete: [1], append: [], snapshot: true } }, ev);
    await h['training.libFromChats']({ id: 'ds_abcdef', req: { conversations: ['c1'], include_system: true, last_turns: 0 } }, ev);
    await h['training.libSnapshot']({ id: 'ds_abcdef', note: 'n' }, ev);
    await h['training.libRestore']({ id: 'ds_abcdef', version: 3 }, ev);
    await h['training.libDropVersion']({ id: 'ds_abcdef', version: 3 }, ev);
    await h['training.libDedupe']({ id: 'ds_abcdef', req: { mode: 'exact', distance: 4, dry_run: true } }, ev);
    await h['training.libFilter']({ id: 'ds_abcdef', req: { drop_unusable: true, drop_flags: [], dry_run: true } }, ev);
    await h['training.libExportStart']({ id: 'ds_abcdef', req: api['training.libExportStart'].schema.parse({ id: 'ds_abcdef', req: { format: 'jsonl' } }).req }, ev);
    await h['training.libExportRemove']({ id: 'ds_abcdef', file: 'e.zip' }, ev);
    await h['training.libImages']({ id: 'ds_abcdef', offset: 0, limit: 50, q: 'a b', flag: 'blurry' }, ev);
    await h['training.libImagesAdd']({ id: 'ds_abcdef', files: [{ path: 'cats/01.png', data: new Uint8Array(3) }, { path: '01.txt', data: new Uint8Array(2) }] }, ev);
    await h['training.libImagePatch']({ id: 'ds_abcdef', image: 'img1', patch: { caption: 'c' } }, ev);
    await h['training.libImagesBulk']({ id: 'ds_abcdef', bulk: api['training.libImagesBulk'].schema.parse({ id: 'ds_abcdef', bulk: { all: true } }).bulk }, ev);
    await h['training.libImageRemove']({ id: 'ds_abcdef', image: 'img1' }, ev);
    await h['training.libImageBytes']({ id: 'ds_abcdef', image: 'img1', kind: 'thumb', v: 4 }, ev);
    await h['training.libImageFilePut']({ id: 'ds_abcdef', image: 'img1', kind: 'mask', data: new Uint8Array(4) }, ev);
    await h['training.libImageFileRemove']({ id: 'ds_abcdef', image: 'img1', kind: 'control' }, ev);
    await h['training.libCaption']({ id: 'ds_abcdef', req: api['training.libCaption'].schema.parse({ id: 'ds_abcdef', req: {} }).req }, ev);
    await h['training.libCheck']({ id: 'ds_abcdef', req: api['training.libCheck'].schema.parse({ id: 'ds_abcdef', req: {} }).req }, ev);
    await h['training.libBuckets']({ id: 'ds_abcdef', req: api['training.libBuckets'].schema.parse({ id: 'ds_abcdef', req: {} }).req }, ev);

    expect(seen.slice(8)).toEqual([
      'GET /v1/training/hub/curated',
      'GET /v1/training/hub/datasets?q=cats%20%26%20dogs&sort=downloads&task=caption&limit=20',
      'GET /v1/training/hub/datasets/some-org/data.set',
      'GET /v1/training/hub/datasets/some-org/data.set/preview?config=default&split=train',
      'GET /v1/training/hub/avatar/unsloth',
      'GET /v1/training/hub/avatar/nobody',
      'GET /v1/training/hub/asset?u=x',
      'POST /v1/training/datasets/download',
      'GET /v1/training/downloads',
      'POST /v1/training/datasets/ds_abcdef/cancel',
      'POST /v1/training/datasets/new',
      'PATCH /v1/training/datasets/ds_abcdef',
      'POST /v1/training/datasets/parse',
      'PATCH /v1/training/datasets/ds_abcdef/rows',
      'POST /v1/training/datasets/ds_abcdef/from-chats',
      'POST /v1/training/datasets/ds_abcdef/versions',
      'POST /v1/training/datasets/ds_abcdef/versions/3/restore',
      'DELETE /v1/training/datasets/ds_abcdef/versions/3',
      'POST /v1/training/datasets/ds_abcdef/dedupe',
      'POST /v1/training/datasets/ds_abcdef/filter',
      'POST /v1/training/datasets/ds_abcdef/exports',
      'DELETE /v1/training/datasets/ds_abcdef/exports/e.zip',
      'GET /v1/training/datasets/ds_abcdef/images?offset=0&limit=50&q=a%20b&flag=blurry',
      'POST /v1/training/datasets/ds_abcdef/images',
      'PATCH /v1/training/datasets/ds_abcdef/images/img1',
      'PATCH /v1/training/datasets/ds_abcdef/images/bulk',
      'DELETE /v1/training/datasets/ds_abcdef/images/img1',
      'GET /v1/training/datasets/ds_abcdef/images/img1/thumb?v=4',
      'PUT /v1/training/datasets/ds_abcdef/images/img1/mask',
      'DELETE /v1/training/datasets/ds_abcdef/images/img1/control',
      'POST /v1/training/datasets/ds_abcdef/caption',
      'POST /v1/training/datasets/ds_abcdef/check',
      'POST /v1/training/datasets/ds_abcdef/buckets',
    ]);
    expect(seen).toContain('GET /v1/training/datasets/ds_abcdef/rows?offset=5&limit=10&raw=1');
    expect(forms[0]).toEqual({ route: '/v1/training/datasets/ds_abcdef/images', parts: [['file', 'cats/01.png', 3], ['file', '01.txt', 2]] });
    expect(forms[1]!.parts[0]![0]).toBe('file');
  });

  it('streams an export to the file chosen in the save dialog', async () => {
    const { h, seen, setSave } = harness();
    expect(await h['training.libExportSave']({ id: 'ds_abcdef', file: 'e.zip' }, ev)).toBeNull();
    expect(seen).toEqual([]);
    const target = nodePath.join(mkdtempSync(nodePath.join(os.tmpdir(), 'mp-export-')), 'out', 'e.zip');
    setSave(target);
    expect(await h['training.libExportSave']({ id: 'ds_abcdef', file: 'e.zip' }, ev)).toEqual({ path: target });
    expect(readFileSync(target, 'utf8')).toBe('export-bytes');
    expect(existsSync(`${target}.part`)).toBe(false);
    expect(seen).toEqual(['GET /v1/training/datasets/ds_abcdef/exports/e.zip']);
  });

  it('caches blob URLs by key, shares in-flight loads and revokes evicted ones', async () => {
    const revoked: string[] = [];
    let n = 0;
    let loads = 0;
    const cache = new BlobUrlCache(2, 100, () => `blob:${++n}`, (u) => revoked.push(u));
    const load = (size: number) => async () => (loads++, { type: 'image/png', data: new Uint8Array(size) });
    const [a, a2] = await Promise.all([cache.get('a', load(10)), cache.get('a', load(10))]);
    expect(a).toBe('blob:1');
    expect(a2).toBe('blob:1');
    expect(loads).toBe(1);
    await cache.get('b', load(10));
    await cache.get('a', load(10)); // a is now the most recent
    await cache.get('c', load(10));
    expect(revoked).toEqual(['blob:2']);
    expect(cache.size).toBe(2);
    await cache.get('big', load(500));
    expect(cache.size).toBe(1);
    expect(await cache.get('none', async () => null)).toBeNull();
    await expect(cache.get('err', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await cache.get('err', load(1))).toBe(`blob:${n}`);
  });
});
