/**
 * "Extend this clip" and "join clips" in the desktop Studio: the main-process calls against a fake server, and the
 * renderer's helper that finds the run of clips to join.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StudioService } from '../src/main/studio';
import { MediaService } from '../src/main/media';
import { chainOf, partOf } from '../src/renderer/screens/studio/videoExtend';
import type { JobView } from '../src/shared/media';

let server: Server;
let base = '';
const seen: { method: string; url: string; body: unknown }[] = [];

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : null;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ method: req.method ?? '', url: req.url ?? '', body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/v1/jobs/vid_a/extend' && req.method === 'POST') return json(202, { id: 'vid_b', kind: 'video', state: 'queued', ids: ['vid_b'], jobs: [] });
    if (req.url === '/v1/videos/join' && req.method === 'POST') return json(201, { id: 'vid_j', kind: 'video', state: 'succeeded', op: 'join', params: {} });
    json(404, { error: { code: 'not_found', message: req.url } });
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

describe('StudioService video extend and join', () => {
  it('sends only the choices that were made to the extend route', async () => {
    seen.length = 0;
    const made = await studio().videoExtend({ jobId: 'vid_a', mode: 'smooth', overlap: 3, prompt: 'it turns', seconds: undefined, quality: 'fast' });
    expect(made.id).toBe('vid_b');
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/jobs/vid_a/extend', body: { mode: 'smooth', overlap: 3, prompt: 'it turns', quality: 'fast' } });
    expect(Object.keys(seen[0]!.body as object)).not.toContain('seconds');
  });
  it('joins clips in order, with the seam setting', async () => {
    seen.length = 0;
    const joined = await studio().videoJoin({ jobIds: ['vid_a', 'vid_b'], trimOverlap: false });
    expect(joined.op).toBe('join');
    expect(seen[0]).toMatchObject({ url: '/v1/videos/join', body: { ids: ['vid_a', 'vid_b'], trim_overlap: false } });
  });
  it('refuses to join while the Studio is incognito', async () => {
    const s = studio();
    (s as unknown as { incognito: unknown }).incognito = { session: 'inc_x', dir: 'x' };
    expect(() => s.videoJoin({ jobIds: ['vid_a', 'vid_b'] })).toThrow(/incognito/);
  });
});

describe('chainOf', () => {
  const clip = (id: string, of?: string, index = 1, state = 'succeeded'): JobView =>
    ({ id, kind: 'video', state, params: of ? { extend: { of, mode: 'last_frame', overlap: 1, sequence_id: 'vid_1', index } } : {} }) as unknown as JobView;
  it('follows a continuation back to the first clip of its run', () => {
    const jobs = [clip('vid_3', 'vid_2', 2), clip('vid_2', 'vid_1', 1), clip('vid_1'), clip('vid_x')];
    expect(chainOf(jobs[0]!, jobs).map((j) => j.id)).toEqual(['vid_1', 'vid_2', 'vid_3']);
    expect(chainOf(jobs[3]!, jobs).map((j) => j.id)).toEqual(['vid_x']);
    expect(partOf(jobs[0]!)).toBe(3);
    expect(partOf(jobs[2]!)).toBeNull();
  });
  it('stops at a clip that is missing or not finished', () => {
    const jobs = [clip('vid_3', 'vid_2', 2), clip('vid_2', 'vid_1', 1, 'failed'), clip('vid_1')];
    expect(chainOf(jobs[0]!, jobs).map((j) => j.id)).toEqual(['vid_3']);
    expect(chainOf(clip('vid_9', 'vid_gone'), jobs).map((j) => j.id)).toEqual(['vid_9']);
  });
});
