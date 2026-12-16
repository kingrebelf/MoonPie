import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyJobUpdate, jobFileStem, mainExt, mediaDirOf, referenceText } from '../src/shared/media';
import { MediaService, genFetch, setModelLoadingReporter, stopModelLoadingWaits } from '../src/main/media';
import { CREATE_ROUTE, StudioService, fileRoute, jobRefs, jobStreamUpdate, mainWhich, replaceJobRefs } from '../src/main/studio';

describe('studio helpers', () => {
  it('finds and replaces gallery references in a create body', () => {
    const body = { prompt: 'x', image_base64: 'moonpie-job:img_a', keyframes: [{ image: 'moonpie-job:img_b', position: 0.5 }, { image: 'data:image/png;base64,AAAA' }], name: 'moonpie-job:not a job' };
    expect([...jobRefs(body)]).toEqual(['img_a', 'img_b']);
    // A video's last frame is its own reference (the start of the next clip).
    expect([...jobRefs({ image: 'moonpie-job:vid_a#last', ref: 'moonpie-job:vid_a', bad: 'moonpie-job:vid_a#first' })]).toEqual(['vid_a#last', 'vid_a']);
    expect(replaceJobRefs({ image: 'moonpie-job:vid_a#last' }, new Map([['vid_a#last', 'data:L'], ['vid_a', 'data:F']]))).toEqual({ image: 'data:L' });
    const out = replaceJobRefs(body, new Map([['img_a', 'data:A'], ['img_b', 'data:B']])) as typeof body;
    expect(out.image_base64).toBe('data:A');
    expect(out.keyframes[0]!.image).toBe('data:B');
    expect(out.keyframes[1]!.image).toBe('data:image/png;base64,AAAA');
    expect(out.name).toBe('moonpie-job:not a job');
    expect(body.image_base64).toBe('moonpie-job:img_a');
  });
  it('maps files and kinds to routes, names and folders', () => {
    expect(fileRoute('a3d_1', 'glb')).toBe('/v1/jobs/a3d_1/glb');
    expect(fileRoute('vid_1', 'last')).toBe('/v1/jobs/vid_1/last-frame');
    expect(fileRoute('img_1', 'file', 'image.png')).toBe('/v1/jobs/img_1/files/image.png');
    expect(() => fileRoute('img_1', 'file')).toThrow();
    expect(mainWhich({ kind: '3d' })).toBe('glb');
    expect(mainWhich({ kind: 'sound' })).toBe('result');
    expect(CREATE_ROUTE.cutout).toBe('/v1/images/cutout');
    expect(mainExt({ kind: 'sound', files: [{ name: 'audio.wav', kind: 'wav', bytes: 1, mime: 'audio/wav' }], outputs: [] })).toBe('wav');
    expect(mainExt({ kind: '3d', files: [{ name: 'mesh.npz', kind: 'npz', bytes: 1, mime: '' }], outputs: [] })).toBe('glb');
    expect(jobFileStem({ id: 'img_1', name: null, params: { prompt: 'A Moon Pie, on a plate!' } })).toBe('a-moon-pie-on-a-plate');
    expect(jobFileStem({ id: 'snd_1', name: '', params: {} })).toBe('snd_1');
    expect(mediaDirOf('voice')).toBe('speech');
    expect(referenceText('media/3d/x.glb', '3d')).toBe('Use the 3D model at media/3d/x.glb ');
  });
});

/* ------------------------------------------------ against a fake server */

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}
let server: Server;
let base = '';
const seen: Seen[] = [];
let capsStatus = 200;
let coldTries = 0;
/** The fake server has the bulk routes of the media library (newer servers) or not (older ones). */
let bulkRoutes = true;

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : null;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const url = req.url ?? '';
    if (url === '/v1/capabilities') {
      if (capsStatus !== 200) return json(capsStatus, { error: { code: 'scope_denied', message: 'no generator scope' } });
      return json(200, { object: 'capabilities', scopes: ['images'], version: '1', generators: [{ kind: 'image', title: 'FLUX', scope: 'images', allowed: true, model: 'image', state: 'ready', wait_s: 0, detail: '', gpus: 1, run_s: 4, job_schema: {}, defaults: {}, limits: {} }] });
    }
    if (url === '/v1/jobs/img_src') return json(200, { id: 'img_src', kind: 'image', state: 'succeeded', params: {}, files: [], outputs: ['image.png'] });
    if (url === '/v1/jobs/img_src/result') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (url === '/v1/jobs/vid_src') return json(200, { id: 'vid_src', kind: 'video', state: 'succeeded', params: {}, files: [], outputs: ['video.mp4'] });
    if (url === '/v1/jobs/vid_src/last-frame') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('LAST'));
    if (url === '/v1/jobs/vid_src/poster') return res.writeHead(200, { 'content-type': 'image/jpeg' }).end(Buffer.from('FIRST'));
    if (url === '/v1/videos' && req.method === 'POST') return json(202, { id: 'vid_2', kind: 'video', state: 'queued', ids: ['vid_2'], jobs: [] });
    if (url === '/v1/jobs/img_src/rerun' && req.method === 'POST') return json(202, { id: 'img_again', kind: 'image', state: 'queued', ids: ['img_again'], jobs: [] });
    if (url === '/v1/jobs/spk_1/rerun') return json(409, { error: { code: 'conflict', message: 'Speech is made again from the form.' }, fallback: 'form' });
    if (url === '/v1/assets' && req.method === 'POST') return json(202, { id: 'a3d_1', kind: '3d', state: 'queued', ids: ['a3d_1'], jobs: [] });
    if (url === '/v1/jobs/a3d_1') return json(200, { id: 'a3d_1', kind: '3d', state: 'succeeded', name: 'Moon pie', params: {}, files: [], outputs: [] });
    if (url === '/v1/jobs/a3d_1/glb') return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(Buffer.from('glTF'));
    if (url.startsWith('/v1/jobs/a3d_1/export/obj')) return json(202, { id: 'exp_1', status: 'queued' });
    if (url === '/v1/exports/exp_1') return json(200, { id: 'exp_1', status: 'succeeded' });
    if (url === '/v1/exports/exp_1/download') return res.writeHead(200, { 'content-type': 'model/obj', 'content-disposition': 'attachment; filename="moon.obj"' }).end('o moon');
    if (url === '/v1/images/img_src/derive' && req.method === 'POST') return json(201, { id: 'img_ed', kind: 'image', state: 'succeeded', name: 'Pie (edited)', params: {}, metadata: { width: 32, height: 64 }, files: [], outputs: ['image.png'] });
    if (url === '/v1/images/img_x/derive') return json(404, { error: { code: 'not_found', message: 'Unknown image id' } });
    if (url === '/v1/images/img_src/ascii' && req.method === 'POST') return json(201, { id: 'img_asc', kind: 'image', op: 'ascii', state: 'succeeded', name: 'Pie (ASCII)', params: {}, metadata: { width: 1280, height: 1274 }, files: [], outputs: ['image.png', 'ascii.txt'] });
    if (url === '/v1/jobs/img_ed/result') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (url === '/v1/images/img_ed/file?format=webp&quality=80') return res.writeHead(200, { 'content-type': 'image/webp' }).end(Buffer.from('RIFF'));
    if (url === '/v1/jobs/img_x') return json(404, { error: { code: 'not_found', message: 'Unknown job' } });
    if (url.startsWith('/v1/jobs?')) return json(200, { total: 0, jobs: [] });
    if (url === '/v1/audio/speech' && req.method === 'POST') {
      coldTries++;
      if (coldTries <= 2) return res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ error: { code: 'model_loading', message: 'model loading, ~180 s' }, loading: { model: 'cosyvoice', eta_s: 180 } }));
      return res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-moonpie-job': 'spk_1' }).end(Buffer.from('ID3'));
    }
    if (url === '/v1/always-cold') return res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ error: { code: 'model_loading', message: 'model loading, ~600 s' } }));
    if (url === '/v1/jobs/run_1/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"state","state":"running","time":1}\n\n');
      res.write('data: {"type":"progress","progress":0.5,"message":"half","time":2}\n\n');
      return res.end('data: {"type":"done","job":{"id":"run_1","state":"succeeded"}}\n\n');
    }
    if (bulkRoutes && url === '/v1/jobs/bulk-delete' && req.method === 'POST') {
      const ids = (body as { ids: string[] }).ids;
      return json(200, { deleted: ids.filter((id) => id !== 'img_busy'), busy: ids.filter((id) => id === 'img_busy'), not_found: [], failed: [], freed_bytes: 42 });
    }
    if (bulkRoutes && url === '/v1/jobs/bulk-update' && req.method === 'POST') return json(200, { updated: (body as { ids: string[] }).ids, not_found: [], jobs: [] });
    if (req.method === 'DELETE' && url === '/v1/jobs/img_a') return json(200, { deleted: 'img_a' });
    if (req.method === 'DELETE' && url === '/v1/jobs/img_busy') return json(409, { error: { code: 'conflict', message: 'Wait for the job to finish' } });
    if (req.method === 'PATCH' && url === '/v1/jobs/img_a') return json(200, { id: 'img_a', favorite: true });
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function services(sessions: { id: string; env: { kind: 'local'; cwd: string } }[] = []) {
  const logs: string[] = [];
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: (_l: string, m: string) => logs.push(m) } as never;
  const servers = { auth: (id: string | null) => (id === 's1' || id === null ? { url: base, apiKey: 'mp_test_secret' } : (() => { throw new Error('no server'); })()) } as never;
  const envs = { acquire: async () => { throw new Error('local only in this test'); } } as never;
  const media = new MediaService({ ctx, servers, envs, sessions: () => sessions as never });
  const studio = new StudioService({ ctx, servers, media, window: () => null });
  return { media, studio };
}

describe('MediaService', () => {
  it('reads and caches capabilities with the key in the header', async () => {
    const { media } = services();
    seen.length = 0;
    const a = await media.capabilities();
    const b = await media.capabilities('s1');
    expect(a.caps?.generators[0]?.kind).toBe('image');
    expect(b).toBe(a);
    expect(seen.filter((s) => s.url === '/v1/capabilities')).toHaveLength(1);
    expect(seen[0]!.auth).toBe('Bearer mp_test_secret');
    await media.capabilities(null, true);
    expect(seen.filter((s) => s.url === '/v1/capabilities')).toHaveLength(2);
  });
  it('explains a key without generator scopes, and a missing server', async () => {
    capsStatus = 403;
    try {
      const { media } = services();
      const v = await media.capabilities();
      expect(v).toMatchObject({ connected: true, caps: null, reason: 'no_scope' });
      expect(await media.capabilities('other')).toMatchObject({ connected: false, reason: 'no_server' });
    } finally {
      capsStatus = 200;
    }
  });
  it('reads workspace files of a local session and refuses anything outside it', async () => {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'mp-media-'));
    const cwd = nodePath.join(root, 'work');
    mkdirSync(nodePath.join(cwd, 'media/image'), { recursive: true });
    writeFileSync(nodePath.join(cwd, 'media/image/a.png'), PNG);
    writeFileSync(nodePath.join(root, 'secret.txt'), 'secret');
    symlinkSync(nodePath.join(root, 'secret.txt'), nodePath.join(cwd, 'media/image/link.png'));
    const { media } = services([{ id: 'sess', env: { kind: 'local', cwd } }]);
    const f = await media.readFile({ sessionId: 'sess', path: 'media/image/a.png' });
    expect(f.mime).toBe('image/png');
    expect(Buffer.from(f.data).equals(PNG)).toBe(true);
    await expect(media.readFile({ sessionId: 'sess', path: 'media/image/link.png' })).rejects.toThrow(/outside/);
    await expect(media.readFile({ sessionId: 'sess', path: 'media/image/none.png' })).rejects.toThrow(/not in the workspace/);
    await expect(media.readFile({ sessionId: 'gone', path: 'media/image/a.png' })).rejects.toThrow(/no longer exists/);
    // A fleet task's folder: only under media/.
    expect((await media.readFile({ cwd, path: 'media/image/a.png' })).name).toBe('a.png');
    await expect(media.readFile({ cwd, path: 'other.png' })).rejects.toThrow(/No workspace/);
  });
  it('writes a file into a session without overwriting', async () => {
    const cwd = mkdtempSync(nodePath.join(tmpdir(), 'mp-media-w-'));
    const sessions = [{ id: 'sess', env: { kind: 'local' as const, cwd } }];
    const { LocalEnvironment } = await import('@moonpie/harness');
    const envs = { acquire: async () => ({ env: new LocalEnvironment({ cwd }), label: '', release: async () => {} }) };
    const media = new MediaService({ ctx: { settings: { value: { activeServerId: null } }, log: () => {} } as never, servers: {} as never, envs: envs as never, sessions: () => sessions as never });
    const a = await media.writeToSession('sess', 'media/3d', 'moon-pie', 'glb', new Uint8Array([1, 2]));
    const b = await media.writeToSession('sess', 'media/3d', 'moon-pie', 'glb', new Uint8Array([3]));
    expect(a.path).toBe('media/3d/moon-pie.glb');
    expect(b.path).toBe('media/3d/moon-pie-2.glb');
    expect([...readFileSync(nodePath.join(cwd, 'media/3d/moon-pie.glb'))]).toEqual([1, 2]);
  });
});

describe('StudioService', () => {
  it('turns gallery references into the pictures before creating', async () => {
    const { studio } = services();
    seen.length = 0;
    const made = await studio.create('3d', { image_base64: 'moonpie-job:img_src', seed: 1 });
    expect(made.id).toBe('a3d_1');
    const post = seen.find((s) => s.url === '/v1/assets')!;
    expect((post.body as { image_base64: string }).image_base64).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
  });
  it("starts the next clip from a video's last frame", async () => {
    const { studio } = services();
    seen.length = 0;
    await studio.create('video', { prompt: 'on and on', image: 'moonpie-job:vid_src#last' });
    const post = seen.find((s) => s.url === '/v1/videos')!;
    expect((post.body as { image: string }).image).toBe(`data:image/png;base64,${Buffer.from('LAST').toString('base64')}`);
  });
  it('runs a job again on the server, and says when the form has to be used', async () => {
    const { studio } = services();
    seen.length = 0;
    expect(await studio.rerun('img_src', 'random')).toMatchObject({ id: 'img_again' });
    expect(seen.find((s) => s.url === '/v1/jobs/img_src/rerun')?.body).toEqual({ seed: 'random' });
    expect(await studio.rerun('spk_1')).toEqual({ fallback: 'form', message: 'Speech is made again from the form.' });
    await expect(studio.rerun('img_x')).resolves.toMatchObject({ fallback: 'form' });
  });
  it('downloads a GLB and polls a 3D export into the save folder', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-save-'));
    process.env.MOONPIE_E2E_SAVE_DIR = dir;
    try {
      const { studio } = services();
      const glb = await studio.download('a3d_1');
      expect(glb.path).toBe(nodePath.join(dir, 'moon-pie.glb'));
      expect(readFileSync(glb.path!, 'utf8')).toBe('glTF');
      const obj = await studio.download('a3d_1', undefined, 'obj');
      expect(readFileSync(obj.path!, 'utf8')).toBe('o moon');
    } finally {
      delete process.env.MOONPIE_E2E_SAVE_DIR;
    }
  }, 15_000);
  it('saves an image edit as a new image, and downloads it in the chosen format', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-derive-'));
    process.env.MOONPIE_E2E_SAVE_DIR = dir;
    try {
      const { studio } = services();
      seen.length = 0;
      const plain = await studio.derive({ jobId: 'img_src', crop: [0, 0, 64, 32], rotate: 90, flip_x: true, name: 'Pie (edited)' });
      expect(plain).toMatchObject({ job: { id: 'img_ed' }, path: null });
      // The download choice stays in the app: the server gets only the edit.
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/images/img_src/derive', auth: 'Bearer mp_test_secret', body: { crop: [0, 0, 64, 32], rotate: 90, flip_x: true, name: 'Pie (edited)' } });
      const webp = await studio.derive({ jobId: 'img_src', width: 32, download: { format: 'webp', quality: 80 } });
      expect(webp.path).toBe(nodePath.join(dir, 'pie-edited.webp'));
      expect(readFileSync(webp.path!, 'utf8')).toBe('RIFF');
      expect(seen.find((s) => s.url.includes('/derive') && (s.body as Record<string, unknown>).width === 32)?.body).toEqual({ width: 32 });
      const png = await studio.derive({ jobId: 'img_src', rotate: 180, download: { format: 'png', quality: 92 } });
      expect(png.path).toBe(nodePath.join(dir, 'pie-edited.png'));
      await expect(studio.derive({ jobId: 'img_x', rotate: 90 })).rejects.toMatchObject({ status: 404, message: 'Unknown image id' });
    } finally {
      delete process.env.MOONPIE_E2E_SAVE_DIR;
    }
  });
  it('checks an image edit before it leaves the app', async () => {
    const { mediaApi } = await import('../src/shared/media');
    const schema = mediaApi['studio.derive'].schema;
    expect(schema.safeParse({ jobId: 'img_1', rotate: 90, crop: [0, 0, 8, 8], width: 16 }).success).toBe(true);
    expect(schema.safeParse({ jobId: 'img_1', rotate: 45 }).success).toBe(false);
    expect(schema.safeParse({ jobId: '../x' }).success).toBe(false);
    expect(schema.safeParse({ jobId: 'img_1', width: 9000 }).success).toBe(false);
    expect(schema.safeParse({ jobId: 'img_1', crop: [0, 0, 4, 4] }).success).toBe(false);
    expect(schema.safeParse({ jobId: 'img_1', download: { format: 'gif', quality: 90 } }).success).toBe(false);
  });
  it('redraws a picture as ASCII art on the server, and checks the options first', async () => {
    const { studio } = services();
    seen.length = 0;
    expect(await studio.ascii({ jobId: 'img_src', columns: 120, palette: 'green', contrast: 2, name: null })).toMatchObject({ id: 'img_asc', op: 'ascii' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/images/img_src/ascii', body: { columns: 120, palette: 'green', contrast: 2, name: null } });
    const { mediaApi } = await import('../src/shared/media');
    const schema = mediaApi['studio.ascii'].schema;
    expect(schema.safeParse({ jobId: 'img_1' }).success).toBe(true);
    expect(schema.safeParse({ jobId: 'img_1', columns: 10 }).success).toBe(false);
    expect(schema.safeParse({ jobId: 'img_1', palette: 'pink' }).success).toBe(false);
    expect(schema.safeParse({ jobId: 'img_1', contrast: 4 }).success).toBe(false);
  });
  it('passes the server error on in one sentence', async () => {
    const { studio } = services();
    await expect(studio.job('img_x')).rejects.toMatchObject({ code: 'not_found', message: 'Unknown job', status: 404 });
  });
  it('deletes and stars many jobs at once, and falls back to one call each on an older server', async () => {
    const { studio } = services();
    seen.length = 0;
    expect(await studio.bulkRemove(['img_a', 'img_busy'], true)).toEqual({ deleted: ['img_a'], busy: ['img_busy'], notFound: [], freedBytes: 42 });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/jobs/bulk-delete', body: { ids: ['img_a', 'img_busy'], cancel_active: true } });
    expect(await studio.bulkFavorite(['img_a'], true)).toEqual({ updated: ['img_a'] });
    bulkRoutes = false;
    try {
      seen.length = 0;
      expect(await studio.bulkRemove(['img_a', 'img_busy', 'img_x'])).toEqual({ deleted: ['img_a'], busy: ['img_busy'], notFound: ['img_x'], freedBytes: 0 });
      expect(seen.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual(['/v1/jobs/img_a', '/v1/jobs/img_busy', '/v1/jobs/img_x']);
      expect(await studio.bulkFavorite(['img_a'], true)).toEqual({ updated: ['img_a'] });
    } finally {
      bulkRoutes = true;
    }
  });
  it('lists jobs with the filters as query parameters', async () => {
    const { studio } = services();
    seen.length = 0;
    await studio.jobs({ kind: 'image,cutout', q: 'moon pie', favorites: true, limit: 10 });
    expect(seen[0]!.url).toBe('/v1/jobs?kind=image%2Ccutout&q=moon+pie&favorites=1&limit=10');
  });

  it('says whose jobs to list ("Only mine" / "Everyone", docs/API.md)', async () => {
    const { studio } = services();
    seen.length = 0;
    await studio.jobs({ kind: 'video', owner: 'me' });
    await studio.jobs({ kind: 'video', owner: 'all' });
    expect(seen[0]!.url).toBe('/v1/jobs?owner=me&kind=video&limit=60');
    expect(seen[1]!.url).toBe('/v1/jobs?owner=all&kind=video&limit=60');
  });
});

describe('Studio queue follows job event streams (no 1.2 s polling)', () => {
  it('parses stream frames and applies them to a queued job', () => {
    expect(jobStreamUpdate('j', '{"type":"state","state":"running","time":1}')).toEqual({ jobId: 'j', state: 'running' });
    expect(jobStreamUpdate('j', '{"type":"progress","progress":0.4,"time":1}')).toEqual({ jobId: 'j', progress: 0.4 });
    expect(jobStreamUpdate('j', 'nope')).toBeNull();
    const job = { id: 'j', state: 'queued', progress: 0.6, message: null } as never;
    const next = applyJobUpdate(job, { state: 'running', progress: 0.3, message: 'loading' });
    expect(next).toMatchObject({ state: 'running', progress: 0.6, message: 'loading' });
  });

  it('follows /v1/jobs/{id}/events with the key and emits each update', async () => {
    const events: { type: string; jobId?: string; job?: unknown }[] = [];
    const done = new Promise<void>((resolve) => {
      const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => undefined, emit: (e: { type: string; job?: unknown }) => { events.push(e); if (e.job) resolve(); } } as never;
      const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
      const studio = new StudioService({ ctx, servers, media: {} as never, window: () => null });
      expect(studio.follow(['run_1']).following).toEqual(['run_1']);
    });
    await done;
    expect(seen.find((x) => x.url === '/v1/jobs/run_1/events')?.auth).toBe('Bearer mp_test_secret');
    expect(events.map((e) => e.type)).toEqual(['studio.job', 'studio.job', 'studio.job']);
    expect(events[2]?.job).toMatchObject({ id: 'run_1', state: 'succeeded' });
  });
});

describe('cold model starts (503 model_loading + Retry-After)', () => {
  it('speech waits for the model, reports the wait, and gets the audio', async () => {
    coldTries = 0;
    const reports: number[] = [];
    setModelLoadingReporter((waits) => reports.push(waits.length));
    const { studio } = services();
    const out = await studio.speech({ input: 'hello', response_format: 'mp3' } as never);
    setModelLoadingReporter(null);
    expect(coldTries).toBe(3);
    expect(out.jobId).toBe('spk_1');
    expect(reports[0]).toBe(1);
    expect(reports.at(-1)).toBe(0);
  }, 15_000);

  it('gives up after the cap, and "Stop waiting" ends a wait with the loading error', async () => {
    const auth = { url: base, apiKey: 'k' };
    await expect(genFetch(auth, '/v1/always-cold', { maxLoadingWaitMs: 1500 })).rejects.toMatchObject({ code: 'model_loading', status: 503 });
    const p = genFetch(auth, '/v1/always-cold');
    await new Promise((r) => setTimeout(r, 300));
    expect(stopModelLoadingWaits()).toBe(1);
    await expect(p).rejects.toMatchObject({ code: 'model_loading' });
  }, 15_000);
});
