import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from '../helpers.js';
import { StubDatasetTools } from './dataset-tools-stub.js';
import { png, startGenServer, type GenServer } from './helpers.js';

/**
 * The Dataset Library's Hub browser and downloads against a local fake Hugging Face (docs/TRAINING.md#dataset-library):
 * `hub.test` plays huggingface.co (API, parquet file lists, READMEs), `preview.test` the dataset viewer (splits, sizes,
 * first rows, preview assets) and `cdn.test` the file host (Range + ETag). Downloads are throttled to 0.2 MB/s by the
 * test config, so one can be paused mid-transfer and resumed with a Range request. The dataset tool is stubbed.
 */

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Seen {
  host: string;
  path: string;
  range: string | null;
  ifRange: string | null;
  auth: boolean;
}

const RATE_MB_S = 0.2;
const SMALL = randomBytes(4_000);
const LARGE = randomBytes(600_000);
const PREVIEW_PNG = png(16, 16, 'opaque');

function startHub(port: number): Promise<{ server: Server; seen: Seen[] }> {
  const seen: Seen[] = [];
  const base = (name: string): string => `http://${name}.test:${port}`;
  const text = { _type: 'Value', dtype: 'string' };
  const repos: Record<string, { json: Any; rows: number; bytes: number; features: Any[]; rowsPreview?: Any[]; file?: string }> = {
    'o/n': {
      json: { id: 'o/n', author: 'o', sha: 'sha-n', downloads: 10, likes: 2, tags: ['task_categories:text-generation', 'license:mit'], cardData: { license: 'mit', pretty_name: 'Tiny notes' }, description: 'Notes to learn from.' },
      rows: 3, bytes: SMALL.length, features: [{ name: 'text', type: text }], file: 'n.parquet',
    },
    'o/slow': {
      json: { id: 'o/slow', sha: 'sha-slow', cardData: { license: 'apache-2.0' } },
      rows: 3, bytes: LARGE.length, features: [{ name: 'text', type: text }], file: 'slow.parquet',
    },
    'o/pics': {
      json: { id: 'o/pics', sha: 'sha-pics', tags: ['task_categories:image-to-text', 'modality:image'], gated: false },
      rows: 2, bytes: 1234, features: [{ name: 'image', type: { _type: 'Image' } }, { name: 'text', type: text }, { name: 'other', type: { a: text } }],
      rowsPreview: [
        { row_idx: 0, row: { image: { src: `${base('preview')}/cached-assets/o/pics/--/x/default/train/0/image/image.png`, height: 16, width: 16 }, text: 'a red square', other: { src: 'http://evil.test/assets/x.png' } } },
        { row_idx: 1, row: { image: { src: `${base('hub')}/assets/not-a-preview.png` }, text: 'x'.repeat(2500), other: null } },
      ],
    },
  };
  // SEC-12: a gated repo (public card, files and viewer need the token) and a private one (everything needs it).
  repos['o/gated'] = { json: { id: 'o/gated', sha: 'sha-gated', gated: 'auto' }, rows: 3, bytes: SMALL.length, features: [{ name: 'text', type: text }], file: 'n.parquet' };
  repos['o/private'] = { json: { id: 'o/private', sha: 'sha-private', private: true }, rows: 3, bytes: SMALL.length, features: [{ name: 'text', type: text }], file: 'n.parquet' };
  const needsToken = (repo: string | null, card: boolean): boolean => repo === 'o/private' || (repo === 'o/gated' && !card);
  const files: Record<string, Buffer> = { 'n.parquet': SMALL, 'slow.parquet': LARGE };
  const server = createServer((req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0] ?? '';
    const url = new URL(req.url ?? '/', `http://${host}`);
    seen.push({ host, path: url.pathname + url.search, range: (req.headers.range as string | undefined) ?? null, ifRange: (req.headers['if-range'] as string | undefined) ?? null, auth: req.headers.authorization !== undefined });
    const send = (status: number, body: unknown, type = 'application/json'): void => {
      const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      res.writeHead(status, { 'content-type': type, 'content-length': data.length });
      res.end(data);
    };
    const bearer = req.headers.authorization === 'Bearer hf_test_token';
    const repoOf = /^\/(?:api\/)?datasets\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1] ?? url.searchParams.get('dataset');
    if (host !== 'cdn.test' && repoOf && needsToken(decodeURIComponent(repoOf), /^\/api\/datasets\/[^/]+\/[^/]+$/.test(url.pathname)) && !bearer) return send(401, { error: 'Access to this dataset is restricted' });
    if (host === 'hub.test') {
      if (url.pathname === '/api/datasets') return send(200, [repos['o/n']!.json, repos['o/pics']!.json, { id: 'o/secret', private: true }]);
      const parquet = /^\/api\/datasets\/([^/]+\/[^/]+)\/parquet\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (parquet) {
        const repo = repos[decodeURIComponent(parquet[1]!)];
        return repo?.file ? send(200, [`${base('cdn')}/files/${repo.file}`]) : send(404, { error: 'not found' });
      }
      const one = /^\/api\/datasets\/([^/]+\/[^/]+)$/.exec(url.pathname);
      if (one && repos[decodeURIComponent(one[1]!)]) return send(200, repos[decodeURIComponent(one[1]!)]!.json);
      const readme = /^\/datasets\/([^/]+\/[^/]+)\/raw\/main\/README\.md$/.exec(url.pathname);
      if (readme && repos[decodeURIComponent(readme[1]!)]) return send(200, '---\nlicense: mit\n---\n# A card\n\nWhat it holds.', 'text/plain');
      return send(404, { error: 'Repository not found' });
    }
    if (host === 'preview.test') {
      const repo = repos[url.searchParams.get('dataset') ?? ''];
      if (url.pathname.startsWith('/cached-assets/')) return send(200, PREVIEW_PNG, 'image/png');
      if (!repo) return send(404, { error: 'not found' });
      if (url.pathname === '/splits') return send(200, { splits: [{ dataset: 'x', config: 'default', split: 'train' }] });
      if (url.pathname === '/size') return send(200, { size: { splits: [{ config: 'default', split: 'train', num_rows: repo.rows, num_bytes_parquet_files: repo.bytes }] } });
      if (url.pathname === '/first-rows') return send(200, { features: repo.features.map((feature, index) => ({ feature_idx: index, ...feature })), rows: repo.rowsPreview ?? [{ row_idx: 0, row: { text: 'a' } }], truncated: false });
      return send(404, { error: 'not found' });
    }
    if (host === 'cdn.test') {
      const name = url.pathname.replace(/^\/files\//, '');
      const body = files[name];
      if (!body) return send(404, 'no such file', 'text/plain');
      const etag = `"etag-${name}"`;
      const range = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''));
      const ifRange = req.headers['if-range'];
      if (range && (!ifRange || ifRange === etag)) {
        const start = Number(range[1]);
        if (start >= body.length) {
          res.writeHead(416, { 'content-range': `bytes */${body.length}` });
          return res.end();
        }
        res.writeHead(206, { etag, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', 'content-length': body.length - start, 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` });
        return res.end(body.subarray(start));
      }
      res.writeHead(200, { etag, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', 'content-length': body.length });
      return res.end(body);
    }
    return send(404, 'unknown host', 'text/plain');
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, seen })));
}

describe('dataset library: Hub and downloads', () => {
  let server: GenServer;
  let hub: { server: Server; seen: Seen[] };
  let tools: StubDatasetTools;
  let port: number;
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    port = await freePort();
    hub = await startHub(port);
    server = await startGenServer({
      models: {},
      generators: { training: { download_max_mb_s: RATE_MB_S, download_connections: 2 } },
      settings: { models: { hub_requests_per_min: 100_000 } } as never,
      datasetHubHooks: {
        hubBase: `http://hub.test:${port}`,
        previewBase: `http://preview.test:${port}`,
        allowHttp: true,
        allowAddresses: ['127.0.0.1'],
        extraHosts: ['cdn.test'],
        resolver: async () => ['127.0.0.1'],
      },
    });
    tools = new StubDatasetTools();
    tools.convertRows = [{ text: 'first' }, { text: 'second' }, { text: 'third' }];
    server.generators.training!.library.tools = tools;
    alice = server.createKey({ name: 'alice', scopes: ['training'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['training'] }).key;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    await new Promise((resolve) => hub?.server.close(resolve));
  });

  const ok = async (path: string, options: Parameters<GenServer['call']>[1] = {}, status = 200): Promise<Any> => {
    const response = await server.call(path, { key: alice, ...options });
    expect(response.status, `${path}: ${response.text}`).toBe(status);
    return response.json as Any;
  };
  const until = async (path: string, done: (value: Any) => boolean, what: string, timeoutMs = 15_000): Promise<Any> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await ok(path);
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(value).slice(0, 800)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  describe('browser', () => {
    it('lists the curated collections even when the Hub knows none of them', async () => {
      const curated = await ok('/v1/training/hub/curated');
      expect(curated.collections.length).toBeGreaterThan(2);
      expect(curated.collections[0].items.length).toBeGreaterThan(0);
      expect(curated.collections[0].items[0]).toMatchObject({ id: expect.stringMatching(/\//), title: expect.any(String), in_library: [] });
      expect(curated.errors.length).toBeGreaterThan(0);
      expect(curated.errors[0]).toMatch(/not found on Hugging Face/);
      // Only the fake was asked.
      expect(hub.seen.some((request) => request.host === 'hub.test' && request.path.startsWith('/api/datasets/'))).toBe(true);
    });

    it('searches the Hub and leaves private datasets out', async () => {
      const result = await ok('/v1/training/hub/datasets?q=notes&sort=likes&limit=5');
      expect(result.results.map((card: Any) => card.id)).toEqual(['o/n', 'o/pics']);
      expect(result.results[0]).toMatchObject({ title: 'Tiny notes', license: 'mit', downloads: 10, task: 'instruction' });
      expect(result.results[1]).toMatchObject({ modality: 'image', task: 'caption' });
      const asked = hub.seen.filter((request) => request.path.startsWith('/api/datasets?')).at(-1)!;
      const params = new URL(asked.path, 'http://x').searchParams;
      expect(params.get('search')).toBe('notes');
      expect(params.get('sort')).toBe('likes');
      expect(params.get('limit')).toBe('5');
      expect((await server.call('/v1/training/hub/datasets?sort=nope', { key: alice })).status).toBe(400);
      expect((await server.call('/v1/training/hub/datasets?task=nope', { key: alice })).status).toBe(400);
    });

    it('shows one dataset with splits, features and a guess', async () => {
      const detail = await ok('/v1/training/hub/datasets/o/pics');
      expect(detail).toMatchObject({
        id: 'o/pics', sha: 'sha-pics', modality: 'image', format: 'image-caption', rows: 2, bytes: 1234,
        splits: [{ config: 'default', split: 'train', rows: 2, bytes: 1234 }],
        features: [{ name: 'image', type: 'Image' }, { name: 'text', type: 'string' }, { name: 'other', type: 'struct' }],
        image_columns: ['image'],
        guess: { modality: 'image', image_kind: 'caption', mapping: { image: 'image', caption: 'text' } },
        token: false,
      });
      expect(detail.readme).toBe('# A card\n\nWhat it holds.');
      expect((await server.call('/v1/training/hub/datasets/o/unknown', { key: alice })).status).toBe(404);
      expect((await server.call('/v1/training/hub/datasets/o/..', { key: alice })).status).toBeGreaterThanOrEqual(400);
    });

    it('previews the first rows; only preview-host images go through the asset proxy', async () => {
      const preview = await ok('/v1/training/hub/datasets/o/pics/preview');
      expect(preview).toMatchObject({ config: 'default', split: 'train', truncated: false });
      expect(preview.columns.map((column: Any) => column.name)).toEqual(['image', 'text', 'other']);
      const [first, second] = preview.rows as [Any, Any];
      const assetUrl = `http://preview.test:${port}/cached-assets/o/pics/--/x/default/train/0/image/image.png`;
      expect(first.image).toEqual({ image: `/v1/training/hub/asset?u=${encodeURIComponent(assetUrl)}`, width: 16, height: 16 });
      expect(first.other).toEqual({ src: 'http://evil.test/assets/x.png' });
      expect(second.image).toEqual({ src: `http://hub.test:${port}/assets/not-a-preview.png` });
      expect(second.text).toHaveLength(2001);

      const asset = await server.call(first.image.image, { key: alice });
      expect(asset.status, asset.text).toBe(200);
      expect(asset.headers['content-type']).toBe('image/png');
      expect(asset.raw.equals(PREVIEW_PNG)).toBe(true);
      for (const u of [`http://hub.test:${port}/assets/not-a-preview.png`, 'http://evil.test/assets/x.png', `http://preview.test:${port}/splits?dataset=o/n`, 'not a url']) {
        const refused = await server.call(`/v1/training/hub/asset?u=${encodeURIComponent(u)}`, { key: alice });
        expect(refused.status, u).toBe(400);
      }
      expect(hub.seen.some((request) => request.host === 'evil.test')).toBe(false);
    });
  });

  describe('the owner\'s Hugging Face token (SEC-12)', () => {
    it('opens private and gated datasets for admins only; others get 403 and no token is sent for them', async () => {
      const tokenFile = join(server.home, 'secrets', 'hf-token');
      mkdirSync(join(server.home, 'secrets'), { recursive: true });
      writeFileSync(tokenFile, 'hf_test_token\n', { mode: 0o600 });
      const admin = server.createKey({ name: 'admin', scopes: ['training', 'admin'] }).key;
      try {
        for (const repo of ['o/gated', 'o/private']) {
          const before = hub.seen.length;
          for (const path of [`/v1/training/hub/datasets/${repo}`, `/v1/training/hub/datasets/${repo}/preview?config=default&split=train`]) {
            const refused = await server.call(path, { key: alice });
            expect(refused.status, `${path}: ${refused.text}`).toBeGreaterThanOrEqual(403);
            expect(refused.status).toBeLessThan(405);
          }
          const download = await server.call('/v1/training/datasets/download', { key: alice, body: { repo, split: 'train' } });
          expect([403, 404]).toContain(download.status);
          expect(hub.seen.slice(before).some((request) => request.auth)).toBe(false);
          // An admin reads it with the token.
          const detail = await ok(`/v1/training/hub/datasets/${repo}`, { key: admin });
          expect(detail).toMatchObject({ id: repo, token: true });
          expect(hub.seen.slice(before).some((request) => request.auth && request.host === 'hub.test')).toBe(true);
        }
        // A public dataset stays open to everyone, read without the token for a non-admin.
        const before = hub.seen.length;
        expect((await ok('/v1/training/hub/datasets/o/n')).token).toBe(false);
        expect(hub.seen.slice(before).some((request) => request.auth)).toBe(false);
        // hub_token_for: all lends the token to every training caller.
        server.app.ctx.config.patch({ generators: { training: { hub_token_for: 'all' } } });
        expect((await ok('/v1/training/hub/datasets/o/gated')).token).toBe(true);
      } finally {
        server.app.ctx.config.patch({ generators: { training: { hub_token_for: 'admin' } } });
        rmSync(tokenFile, { force: true });
      }
    });
  });

  describe('downloads', () => {
    it('downloads a split into a ready dataset', async () => {
      const started = await ok('/v1/training/datasets/download', { body: { repo: 'o/n', tags: ['Hub'] } }, 202);
      expect(started).toMatchObject({ state: 'downloading', source: 'huggingface', origin: 'o/n:train', name: 'Tiny notes', library: { tags: ['hub'], hub: { repo: 'o/n', split: 'train', license: 'mit', revision: 'sha-n' } } });
      const ready = await until(`/v1/training/datasets/${started.id}`, (value) => value.state !== 'downloading', 'download o/n');
      expect(ready).toMatchObject({ state: 'ready', rows: 3, format: 'text', library: { download: null } });
      const convert = tools.calls.find((call) => call.command === 'convert')!;
      expect(convert.spec).toMatchObject({ kind: 'parquet', max_rows: 0 });
      expect((convert.spec.files as string[]).map((file) => file.split('/').pop())).toEqual(['0000.parquet']);
      expect(existsSync(join(server.home, 'outputs', 'train-data', started.id, 'download'))).toBe(false);
      const rows = await ok(`/v1/training/datasets/${started.id}/rows`);
      expect(rows.rows.map((row: Any) => row.text)).toEqual(['first', 'second', 'third']);
      // The Hub knows it is in the library now; Bob does not see it there.
      expect((await ok('/v1/training/hub/datasets/o/n')).in_library).toEqual([started.id]);
      expect((await ok('/v1/training/hub/datasets/o/n', { key: bob })).in_library).toEqual([]);
      expect((await server.call(`/v1/training/datasets/${started.id}`, { key: bob })).status).toBe(404);
      expect((await server.call('/v1/training/datasets/download', { key: alice, body: { repo: 'not a repo' } })).status).toBe(422);
      expect((await server.call('/v1/training/datasets/download', { key: alice, body: { repo: 'o/n', split: 'test' } })).status).toBe(422);
    });

    it('shows progress under the throttle, pauses and resumes with a Range request', async () => {
      tools.calls.length = 0;
      let converted: Buffer | null = null;
      const run = tools.run.bind(tools);
      tools.run = async (command, spec, options) => {
        if (command === 'convert') converted = readFileSync((spec.files as string[])[0]!);
        return run(command, spec, options);
      };
      const started = await ok('/v1/training/datasets/download', { body: { repo: 'o/slow', name: 'Slow one' } }, 202);
      expect(started.state).toBe('downloading');
      const progress = await until('/v1/training/downloads', (value) => value.downloads.some((d: Any) => d.dataset_id === started.id && d.bytes > 100_000), 'progress');
      expect(progress.limits).toEqual({ connections: 2, max_bytes_per_s: RATE_MB_S * 1_000_000 });
      const entry = progress.downloads.find((d: Any) => d.dataset_id === started.id);
      expect(entry).toMatchObject({ name: 'Slow one', repo: 'o/slow', state: 'downloading', total: LARGE.length, files_done: 0, files_total: 1, error: null });
      expect(entry.bytes).toBeLessThan(LARGE.length);
      expect((await ok('/v1/training/downloads', { key: bob })).downloads).toEqual([]);

      const paused = await ok(`/v1/training/datasets/${started.id}/cancel`, { body: {} });
      expect(paused.state).toBe('paused');
      const view = await until(`/v1/training/datasets/${started.id}`, (value) => value.library.download?.state === 'paused', 'paused');
      expect(view.library.download).toMatchObject({ state: 'paused', files_done: 0 });
      const part = join(server.home, 'outputs', 'train-data', started.id, 'download', '0000.parquet.part');
      const have = statSync(part).size;
      expect(have).toBeGreaterThan(0);
      expect(have).toBeLessThan(LARGE.length);
      expect(readFileSync(part).equals(LARGE.subarray(0, have))).toBe(true);
      expect(tools.calls.some((call) => call.command === 'convert')).toBe(false);
      // Still listed while paused.
      expect((await ok('/v1/training/downloads')).downloads.find((d: Any) => d.dataset_id === started.id)).toMatchObject({ state: 'paused' });

      const resumed = await ok(`/v1/training/datasets/${started.id}/resume`, { body: {} });
      expect(resumed.state).toBe('downloading');
      const ready = await until(`/v1/training/datasets/${started.id}`, (value) => value.state !== 'downloading', 'resumed download', 20_000);
      expect(ready).toMatchObject({ state: 'ready', rows: 3, library: { download: null } });
      const fileRequests = hub.seen.filter((request) => request.host === 'cdn.test' && request.path === '/files/slow.parquet');
      expect(fileRequests).toHaveLength(2);
      expect(fileRequests[0]!.range).toBeNull();
      expect(fileRequests[1]).toMatchObject({ range: `bytes=${have}-`, ifRange: '"etag-slow.parquet"' });
      expect(converted).not.toBeNull();
      expect((converted as unknown as Buffer).equals(LARGE)).toBe(true);
      expect((await ok('/v1/training/downloads')).downloads.find((d: Any) => d.dataset_id === started.id)).toBeUndefined();
      expect((await server.call(`/v1/training/datasets/${started.id}/resume`, { key: alice, body: {} })).status).toBe(409);
    }, 30_000);
  });
});
