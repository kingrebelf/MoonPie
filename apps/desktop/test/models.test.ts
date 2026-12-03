import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api, parseRequest } from '../src/shared/api';
import {
  downloadName,
  downloadSummary,
  filenameFromUrl,
  librarySummary,
  nextChunk,
  readyToAdd,
  safeGgufName,
  selectDownloads,
  variantDownloads,
  type ModelDownload,
} from '../src/shared/models-api';
import { ModelService, bulk, isGgufFile } from '../src/main/models';

const dl = (over: Partial<ModelDownload>): ModelDownload => ({
  id: 'dl_1',
  state: 'done',
  url: 'https://huggingface.co/a/b/resolve/main/m.gguf',
  filename: 'm.gguf',
  path: '/models/llm/m.gguf',
  bytes: 100,
  total: 100,
  speed_bps: 0,
  eta_s: null,
  resumed_from: 0,
  queue_position: null,
  expected_sha256: null,
  sha256: null,
  registered: null,
  error: null,
  created_at: 1,
  started_at: 1,
  finished_at: 2,
  created_by: 'k',
  resumable: false,
  partial_bytes: 0,
  ...over,
});

describe('model helpers', () => {
  it('names downloads like the web library', () => {
    expect(downloadName('unsloth/Qwen3-8B-GGUF', 'Q4_K_M/Qwen3-8B-Q4_K_M.gguf', 'model')).toBe('Qwen3-8B-Q4_K_M.gguf');
    expect(downloadName('unsloth/Qwen3-8B-GGUF', 'mmproj-F16.gguf', 'mmproj')).toBe('Qwen3-8B-GGUF-mmproj-F16.gguf');
    expect(downloadName('o/R', 'drafter/Small-Q8_0.gguf', 'draft')).toBe('R-draft-Small-Q8_0.gguf');
    expect(safeGgufName('my model (1).GGUF')).toBe('my-model-1-.gguf');
    expect(filenameFromUrl('https://huggingface.co/o/r/resolve/main/sub/x%20y.gguf?download=1')).toBe('x-y.gguf');
    expect(filenameFromUrl('https://example.com/file.bin')).toBeNull();
    expect(nextChunk(0, 10, 4)).toEqual([0, 4]);
    expect(nextChunk(8, 10, 4)).toEqual([8, 10]);
    expect(nextChunk(10, 10, 4)).toBeNull();
  });

  it('queues a variant with its parts, projector and drafter', () => {
    const repo = {
      id: 'o/Model-GGUF',
      mmproj: [{ path: 'mmproj-F16.gguf', size: 1, url: 'https://h/mm', quant: 'F16' }],
      drafts: [{ path: 'Model-MTP.gguf', size: 1, url: 'https://h/dr', quant: null }],
    };
    const variant = { files: [{ path: 'Q8/M-00001-of-00002.gguf', size: 1, url: 'https://h/1' }, { path: 'Q8/M-00002-of-00002.gguf', size: 1, url: 'https://h/2' }] };
    const items = variantDownloads(repo, variant, { mmproj: 'mmproj-F16.gguf', draft: 'Model-MTP.gguf' });
    expect(items.map((i) => i.role)).toEqual(['model', 'model', 'mmproj', 'draft']);
    expect(items[2]!.filename).toBe('Model-GGUF-mmproj-F16.gguf');
    expect(variantDownloads(repo, variant, { mmproj: null, draft: null })).toHaveLength(2);
  });

  it('sums and selects downloads for the mass actions', () => {
    const list = [dl({ id: 'a', state: 'downloading', bytes: 50, total: 200, speed_bps: 10 }), dl({ id: 'b', state: 'done' }), dl({ id: 'c', state: 'failed' }), dl({ id: 'd', state: 'interrupted' }), dl({ id: 'e', state: 'queued', bytes: 0, total: null })];
    expect(downloadSummary(list)).toEqual({ active: 2, done: 1, stopped: 2, bytes: 50, total: 200, speed: 10 });
    expect(selectDownloads(list, 'finished')).toEqual(['b']);
    expect(selectDownloads(list, 'failed')).toEqual(['c', 'd']);
    expect(selectDownloads(list, 'active')).toEqual(['a', 'e']);
    expect(selectDownloads(list, 'all')).toHaveLength(5);
  });

  it('offers to add finished models, not projectors, later parts or registered files', () => {
    const list = [
      dl({ id: '1', filename: 'A-Q4.gguf', path: '/m/A-Q4.gguf' }),
      dl({ id: '2', filename: 'mmproj-F16.gguf', path: '/m/mmproj-F16.gguf' }),
      dl({ id: '3', filename: 'B-00002-of-00002.gguf', path: '/m/B-00002-of-00002.gguf' }),
      dl({ id: '4', filename: 'B-00001-of-00002.gguf', path: '/m/B-00001-of-00002.gguf' }),
      dl({ id: '5', filename: 'C.gguf', path: '/m/C.gguf', registered: 'c' }),
      dl({ id: '6', filename: 'D.gguf', path: '/m/D.gguf' }),
      dl({ id: '7', filename: 'E.gguf', path: '/m/E.gguf', state: 'downloading' }),
    ];
    expect(readyToAdd(list, new Set(['/m/D.gguf'])).map((d) => d.id)).toEqual(['1', '4']);
  });

  it('sums the library', () => {
    const m = (id: string, size: number, verdict: string, state: string | null, enabled = true) =>
      ({ model: { id, enabled }, file: { size, exists: true, inside_models_dir: true }, fit: { verdict }, replicas: state ? [{ state }] : [] }) as never;
    expect(librarySummary({ llm: [m('a', 10, 'fits_one_gpu', 'ready'), m('b', 5, 'too_big', null, false)] })).toEqual({ count: 2, bytes: 15, running: 1, fitsOne: 1, enabled: 1 });
  });

  it('validates the channels', () => {
    expect(() => parseRequest('models.downloads.start', { serverId: 's', items: [{ url: 'http://huggingface.co/x.gguf' }] })).toThrow();
    expect(() => parseRequest('models.downloads.start', { serverId: 's', items: [{ url: 'https://u:p@huggingface.co/x.gguf' }] })).toThrow();
    expect(() => parseRequest('models.downloads.start', { serverId: 's', items: [{ url: 'https://huggingface.co/x.gguf', filename: '../evil.gguf' }] })).toThrow();
    expect(() => parseRequest('models.hub.repo', { serverId: 's', repo: '../../etc' })).toThrow();
    expect(parseRequest('models.hub.repo', { serverId: 's', repo: 'unsloth/Qwen3-8B-GGUF' })).toBeTruthy();
    expect((parseRequest('models.downloads.cancel', { serverId: 's', ids: ['a', 'a', 'b'] }) as { ids: string[] }).ids).toEqual(['a', 'b']);
    expect(() => parseRequest('models.remove', { serverId: 's', modelIds: [] })).toThrow();
    expect(() => parseRequest('models.remove', { serverId: 's', modelIds: ['ok', 'no spaces'] })).toThrow();
    expect(() => parseRequest('models.register', { serverId: 's', body: { source: { kind: 'path', path: '/m/x.gguf' }, bogus: 1 } })).toThrow();
    expect(Object.keys(api).filter((k) => k.startsWith('models.')).length).toBeGreaterThanOrEqual(20);
  });

  it('runs a mass action one by one and reports failures', async () => {
    const res = await bulk(['a', 'b', 'c'], async (id) => {
      if (id === 'b') throw new Error('nope');
    });
    expect(res).toEqual({ done: ['a', 'c'], failed: [{ id: 'b', error: 'nope' }] });
  });
});

/* ------------------------------------------------ against a fake server */

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
  bytes: number;
}
let server: Server;
let base = '';
const seen: Seen[] = [];
let scopes = ['admin'];
let uploads: { id: string; filename: string; size: number; received: number; state: string; chunk_bytes: number; registered: null }[] = [];
let failOnce409 = false;
let putDelayMs = 0;
const received: Buffer[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const isJson = (req.headers['content-type'] ?? '').includes('json');
    const body = isJson && raw.length ? JSON.parse(raw.toString('utf8')) : null;
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({ method: req.method ?? '', url: `${url.pathname}${url.search}`, auth: req.headers.authorization, body, bytes: raw.length });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const p = url.pathname;
    const m = req.method;
    if (p === '/v1/models') return json(200, { data: [{ id: 'qwen', label: 'Qwen' }, { id: 'gemma' }] });
    if (p === '/v1/active-model') return json(200, { id: 'qwen' });
    if (p === '/api/auth/whoami') return json(200, { id: 'abcd1234', name: 'k', scopes, policy: {} });
    if (p === '/api/models/llm/bad' && m === 'DELETE') return json(409, { error: { code: 'in_use', message: 'still default' } });
    if (p.startsWith('/api/models/llm/') && m === 'DELETE') return json(200, { removed: p.split('/').pop(), file_deleted: url.searchParams.get('delete_file') === '1', notes: [] });
    if (p.endsWith('/default') && m === 'POST') return json(200, { default_llm: p.split('/')[4] });
    if (p === '/api/models/downloads' && m === 'POST') {
      if (String(body?.url).includes('blocked')) return json(400, { error: { code: 'host_not_allowed', message: 'host not allowed' } });
      return json(202, { id: `dl_${body.filename}`, filename: body.filename, state: 'queued' });
    }
    if (p.startsWith('/api/models/downloads/') && m === 'DELETE') return json(200, { id: p.split('/').pop(), state: 'cancelled' });
    if (p === '/api/models/makers/Qwen/logo' || p === '/api/models/hub/avatars/solo-quanter') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    if (p.startsWith('/api/models/makers/')) return json(404, { error: { code: 'not_found', message: 'no logo' } });
    if (p === '/api/models/hub/avatars/sneaky') return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg/>');
    if (p.startsWith('/api/models/hub/avatars/')) return json(404, { error: { code: 'not_found', message: 'no logo' } });
    if (p === '/api/models/hub/search') return json(200, { results: [], query: { q: url.searchParams.get('q'), sort: url.searchParams.get('sort'), author: null, limit: 40 }, cached_s: 0 });
    if (p === '/api/models/uploads' && m === 'GET') return json(200, { uploads, max_bytes: 1_000_000, chunk_bytes: 4 });
    if (p === '/api/models/uploads' && m === 'POST') {
      const up = { id: 'up_1', filename: body.filename, size: body.size, received: 0, state: 'receiving', chunk_bytes: 4, registered: null };
      uploads = [up];
      return json(201, up);
    }
    if (p === '/api/models/uploads/up_1' && m === 'GET') return json(200, uploads[0]);
    if (p === '/api/models/uploads/up_1' && m === 'PUT') {
      if (putDelayMs) await new Promise((r) => setTimeout(r, putDelayMs));
      const up = uploads[0]!;
      const offset = Number(url.searchParams.get('offset'));
      if (failOnce409) {
        failOnce409 = false;
        // The chunk landed but the answer was "lost": the server is further than the client thinks.
        received.push(raw);
        up.received += raw.length;
        return json(409, { error: { code: 'offset_mismatch', message: 'wrong offset' } });
      }
      if (offset !== up.received) return json(409, { error: { code: 'offset_mismatch', message: 'wrong offset' } });
      received.push(raw);
      up.received += raw.length;
      if (up.received >= up.size) up.state = 'complete';
      return json(200, up);
    }
    if (p === '/api/models/uploads/up_1' && m === 'DELETE') {
      uploads[0]!.state = 'cancelled';
      return json(200, uploads[0]);
    }
    if (p === '/api/models/hardware') return scopes.includes('admin') ? json(200, { gpus: [] }) : json(403, { error: { code: 'forbidden', message: 'admin' } });
    json(404, { error: { code: 'not_found', message: p } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
  scopes = ['admin'];
  uploads = [];
  received.length = 0;
  failOnce409 = false;
  putDelayMs = 0;
});

const service = () => new ModelService({ auth: () => ({ url: base, apiKey: 'mp_abcd1234_secret' }), retryDelayMs: 5, pickFiles: async () => null });
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
function tempFile(name: string, content: string | Buffer): string {
  const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-models-'));
  const file = nodePath.join(dir, name);
  writeFileSync(file, content);
  return file;
}

describe('ModelService', () => {
  it('tells an admin key from another, with the models it may use', async () => {
    const s = service();
    const a = await s.access('s1');
    expect(a).toMatchObject({ admin: true, defaultModel: 'qwen', error: null });
    expect(a.models.map((m) => m.id)).toEqual(['qwen', 'gemma']);
    expect(seen.every((r) => r.auth === 'Bearer mp_abcd1234_secret')).toBe(true);
    scopes = ['llm'];
    expect((await s.access('s1')).admin).toBe(false);
  });

  it("gets a maker's logo from the server as a data URL, and null for anything else", async () => {
    const s = service();
    expect(await s.hubAvatar('s1', 'Qwen')).toBe(`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64')}`);
    expect(await s.hubAvatar('s1', 'nobody')).toBeNull();
    expect(await s.hubAvatar('s1', 'sneaky')).toBeNull();
    // A known maker comes from the route every signed-in user may call; any other account (an uploader) from the admin route.
    expect(seen.some((r) => r.url === '/api/models/makers/Qwen/logo' && r.auth === 'Bearer mp_abcd1234_secret')).toBe(true);
    expect(await s.hubAvatar('s1', 'solo-quanter')).not.toBeNull();
    expect(seen.some((r) => r.url === '/api/models/hub/avatars/solo-quanter')).toBe(true);
    expect(await s.hubAvatar('s1', 'black-forest-labs')).toBeNull();
    expect(seen.some((r) => r.url === '/api/models/makers/black-forest-labs/logo')).toBe(true);
    expect(() => parseRequest('models.hub.avatar', { serverId: 's1', name: '../etc' })).toThrow();
  });

  it('removes many models and says which failed; deletes files only when asked', async () => {
    const s = service();
    const res = await s.remove('s1', ['a', 'bad', 'b'], true);
    expect(res.done).toEqual(['a', 'b']);
    expect(res.failed[0]).toMatchObject({ id: 'bad' });
    expect(seen.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual(['/api/models/llm/a?delete_file=1', '/api/models/llm/bad?delete_file=1', '/api/models/llm/b?delete_file=1']);
    seen.length = 0;
    await s.remove('s1', ['a'], false);
    expect(seen[0]!.url).toBe('/api/models/llm/a');
    expect((await s.setDefault('s1', 'qwen')).default_llm).toBe('qwen');
  });

  it('queues downloads in order and cancels many, keeping partial files when asked', async () => {
    const s = service();
    const out = await s.startDownloads('s1', [{ url: 'https://huggingface.co/o/r/resolve/main/A.gguf' }, { url: 'https://blocked.example/B.gguf', filename: 'B.gguf' }, { url: 'https://huggingface.co/o/r/resolve/main/C.gguf', filename: 'C.gguf' }]);
    expect(out.started.map((d) => d.filename)).toEqual(['A.gguf', 'C.gguf']);
    expect(out.failed).toEqual([{ filename: 'B.gguf', error: 'host not allowed (HTTP 400)' }]);
    seen.length = 0;
    const res = await s.cancelDownloads('s1', ['dl_1', 'dl_2'], true);
    expect(res.done).toEqual(['dl_1', 'dl_2']);
    expect(seen.map((r) => r.url)).toEqual(['/api/models/downloads/dl_1?keep_part=1', '/api/models/downloads/dl_2?keep_part=1']);
  });

  it('asks Hugging Face for GGUF models only', async () => {
    await service().hubSearch('s1', 'qwen coder', 'trending', 40);
    expect(seen[0]!.url).toBe('/api/models/hub/search?filter=gguf&q=qwen+coder&sort=trending&limit=40');
  });

  it('uploads a GGUF file in the chunks the server asks for, and recovers from a wrong offset', async () => {
    const file = tempFile('Tiny Model.gguf', 'GGUF0123456789');
    expect(await isGgufFile(file)).toBe(true);
    const s = service();
    failOnce409 = true;
    const views = await s.startUploads('s1', [file]);
    expect(views?.[0]).toMatchObject({ name: 'Tiny Model.gguf', size: 14 });
    await until(() => s.localUploads('s1')[0]?.state === 'complete');
    expect(Buffer.concat(received).toString('latin1')).toBe('GGUF0123456789');
    const create = seen.find((r) => r.method === 'POST' && r.url === '/api/models/uploads');
    expect(create?.body).toMatchObject({ filename: 'Tiny-Model.gguf', size: 14 });
    expect(seen.filter((r) => r.method === 'PUT').every((r) => r.bytes <= 4)).toBe(true);
  });

  it('goes on with an unfinished upload of the same file instead of starting again', async () => {
    const file = tempFile('again.gguf', 'GGUFabcdef');
    uploads = [{ id: 'up_1', filename: 'again.gguf', size: 10, received: 4, state: 'receiving', chunk_bytes: 4, registered: null }];
    const s = service();
    await s.startUploads('s1', [file]);
    await until(() => s.localUploads()[0]?.state === 'complete');
    expect(seen.some((r) => r.method === 'POST' && r.url === '/api/models/uploads')).toBe(false);
    expect(seen.find((r) => r.method === 'PUT')?.url).toBe('/api/models/uploads/up_1?offset=4');
    expect(s.localUploads()[0]!.resumed).toBe(true);
  });

  it('refuses what is not a GGUF file and returns null when the dialog is closed', async () => {
    const s = service();
    await expect(s.startUploads('s1', [tempFile('fake.gguf', 'PK\u0003\u0004zip')])).rejects.toThrow(/not a GGUF file/);
    await expect(s.startUploads('s1', [tempFile('notes.txt', 'GGUF')])).rejects.toThrow(/only .gguf/);
    await expect(s.startUploads('s1', ['relative/x.gguf'])).rejects.toThrow(/only .gguf/);
    expect(await s.startUploads('s1')).toBeNull();
    expect(seen.length).toBe(0);
  });

  it('cancels an upload and deletes it on the server', async () => {
    const file = tempFile('big.gguf', `GGUF${'x'.repeat(400)}`);
    const s = service();
    const [view] = (await s.startUploads('s1', [file]))!;
    await until(() => (s.localUploads()[0]?.sent ?? 0) > 0);
    await s.controlUpload(view!.key, 'cancel');
    expect(s.localUploads()[0]!.state).toBe('cancelled');
    expect(seen.some((r) => r.method === 'DELETE' && r.url === '/api/models/uploads/up_1')).toBe(true);
    await s.controlUpload(view!.key, 'dismiss');
    expect(s.localUploads()).toHaveLength(0);
  });

  it('cancelled before the server answered: deletes what the server made and stays cancelled', async () => {
    const file = tempFile('early.gguf', `GGUF${'x'.repeat(40)}`);
    const s = service();
    const [view] = (await s.startUploads('s1', [file]))!;
    await s.controlUpload(view!.key, 'cancel');
    await until(() => seen.some((r) => r.method === 'DELETE' && r.url === '/api/models/uploads/up_1'));
    await new Promise((r) => setTimeout(r, 30));
    expect(s.localUploads()[0]!.state).toBe('cancelled');
    expect(seen.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('resumed while the paused chunk is still in flight: keeps going to the end', async () => {
    const file = tempFile('resume.gguf', `GGUF${'y'.repeat(12)}`);
    putDelayMs = 60;
    const s = service();
    const [view] = (await s.startUploads('s1', [file]))!;
    await until(() => seen.some((r) => r.method === 'PUT'));
    await s.controlUpload(view!.key, 'pause');
    await s.controlUpload(view!.key, 'resume');
    await until(() => s.localUploads()[0]?.state === 'complete');
    expect(Buffer.concat(received).toString('latin1')).toBe(`GGUF${'y'.repeat(12)}`);
  });
});
