import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mediaApi } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService } from '../src/main/studio';

/* Compare grids from the desktop Studio: main calls `/v1/sweeps*` with the key; the renderer never sees it. */

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const seen: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
let server: Server;
let base = '';

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : null;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    const url = req.url ?? '';
    seen.push({ method: req.method ?? '', url, auth: req.headers.authorization, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url === '/v1/jobs/img_ref') return json(200, { id: 'img_ref', kind: 'image', state: 'succeeded', params: {}, files: [], outputs: ['image.png'] });
    if (url === '/v1/jobs/img_ref/result') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (url === '/v1/sweeps' && req.method === 'POST') return json(202, { id: 'swp_abcdefgh12', kind: 'image', axes: [], created_at: 1, cells: [], planned: 2, finished: 0, ids: ['img_1', 'img_2'], jobs: [{ id: 'img_1' }, { id: 'img_2' }] });
    if (url.startsWith('/v1/sweeps?')) return json(200, { sweeps: [] });
    if (url === '/v1/sweeps/swp_abcdefgh12' && req.method === 'GET') return json(200, { id: 'swp_abcdefgh12', cells: [] });
    if (url === '/v1/sweeps/swp_abcdefgh12/keep') return json(200, { kept: ['img_1'], deleted: ['img_2'], cancelled: [] });
    if (url === '/v1/sweeps/swp_abcdefgh12' && req.method === 'DELETE') return json(200, { kept: [], deleted: ['img_1', 'img_2'], cancelled: [] });
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => {} } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('desktop compare grids', () => {
  it('sends the grid with gallery pictures resolved, the key in the header', async () => {
    seen.length = 0;
    const made = await studio().sweepCreate('image', { prompt: 'a cup', reference_images_base64: ['moonpie-job:img_ref'] }, [{ param: 'seed', values: [1, 2] }]);
    expect(made.ids).toEqual(['img_1', 'img_2']);
    const post = seen.find((s) => s.url === '/v1/sweeps')!;
    expect(post.auth).toBe('Bearer mp_test_secret');
    expect(post.body).toEqual({ kind: 'image', request: { prompt: 'a cup', reference_images_base64: [`data:image/png;base64,${PNG.toString('base64')}`] }, axes: [{ param: 'seed', values: [1, 2] }] });
  });

  it('reads, lists, keeps and deletes', async () => {
    const s = studio();
    seen.length = 0;
    await s.sweeps('sound');
    expect(seen[0]!.url).toBe('/v1/sweeps?limit=6&kind=sound');
    expect((await s.sweep('swp_abcdefgh12')).id).toBe('swp_abcdefgh12');
    expect(await s.sweepKeep('swp_abcdefgh12', ['img_1'])).toEqual({ kept: ['img_1'], deleted: ['img_2'], cancelled: [] });
    expect(seen.find((x) => x.url.endsWith('/keep'))!.body).toEqual({ keep: ['img_1'] });
    // Keeping nothing deletes the whole grid.
    expect((await s.sweepKeep('swp_abcdefgh12', [])).deleted).toEqual(['img_1', 'img_2']);
    expect(seen.at(-1)).toMatchObject({ method: 'DELETE', url: '/v1/sweeps/swp_abcdefgh12' });
  });

  it('checks the renderer input at the IPC boundary', () => {
    const create = mediaApi['studio.sweepCreate'].schema;
    expect(create.safeParse({ kind: 'image', request: {}, axes: [{ param: 'seed', values: [1] }] }).success).toBe(true);
    expect(create.safeParse({ kind: '3d', request: {}, axes: [{ param: 'seed', values: [1] }] }).success).toBe(false);
    expect(create.safeParse({ kind: 'image', request: {}, axes: [{ param: 'seed', values: [1] }, { param: 'steps', values: [1] }, { param: 'prompt', values: ['x'] }] }).success).toBe(false);
    expect(mediaApi['studio.sweep'].schema.safeParse({ id: '../etc' }).success).toBe(false);
    expect(mediaApi['studio.sweepKeep'].schema.safeParse({ id: 'swp_abcdefgh12', keep: ['img_1'] }).success).toBe(true);
  });
});
