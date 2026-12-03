import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { trimRequest, initialTrim } from '@moonpie/ui/media';
import { api, isChannel } from '../src/shared/api';
import { MediaService } from '../src/main/media';
import { StudioService } from '../src/main/studio';
import { canTrimJob, clipCall } from '../src/renderer/screens/studio/trim';

/** The trim and fade editor in the desktop Studio: the `studio.clip` channel and its call to the server. */

describe('studio.clip in the desktop contract', () => {
  it('declares the channel and checks the request like the server does', () => {
    expect(isChannel('studio.clip')).toBe(true);
    const schema = api['studio.clip'].schema;
    expect(schema.safeParse({ jobId: 'mus_1', start: 0.5, end: 2, fade_in: 0.2, fade_out: 0.3, gain_db: -6, mode: 'keep', name: 'Intro' }).success).toBe(true);
    for (const bad of [
      { jobId: 'mus_1', start: 0, end: 1, gain_db: 31 },
      { jobId: 'mus_1', start: 0, end: 1, fade_in: 11 },
      { jobId: 'mus_1', start: -1, end: 1 },
      { jobId: 'mus_1', start: 0, end: 0 },
      { jobId: 'mus_1', start: 0, end: 1, mode: 'reverse' },
      { jobId: '../x', start: 0, end: 1 },
      { jobId: 'mus_1', start: 0, end: 1, name: 'n'.repeat(81) },
      { jobId: 'mus_1', start: 0, end: 1, extra: true },
    ]) expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('the editor\'s request passes the channel', () => {
    const req = trimRequest({ ...initialTrim(10), start: 1, end: 4, fadeIn: 0.5, gainDb: 3 }, 10, 'Hit');
    expect(api['studio.clip'].schema.safeParse(clipCall({ id: 'snd_1' }, req)).success).toBe(true);
  });

  it('offers the editor on finished sounds and songs only', () => {
    expect(canTrimJob({ kind: 'sound', state: 'succeeded' })).toBe(true);
    expect(canTrimJob({ kind: 'music', state: 'succeeded' })).toBe(true);
    expect(canTrimJob({ kind: 'music', state: 'running' })).toBe(false);
    expect(canTrimJob({ kind: 'voice', state: 'succeeded' })).toBe(false);
    expect(canTrimJob(null)).toBe(false);
  });
});

let server: Server;
let base = '';
const seen: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];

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
    if (req.url === '/v1/jobs/mus_1/clip' && req.method === 'POST') return json(201, { id: 'mus_9', kind: 'music', state: 'succeeded', name: 'Intro', parent_id: 'mus_1' });
    json(404, { error: { code: 'not_found', message: 'Unknown job id' } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => undefined, emit: () => undefined } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('StudioService.clip', () => {
  it('posts the edit with the key from main and returns the new job', async () => {
    seen.length = 0;
    const handlers = studio().handlers();
    const clip = await handlers['studio.clip']({ jobId: 'mus_1', start: 0.5, end: 2, fade_in: 0.2, gain_db: -6, name: 'Intro' }, {} as never);
    expect(clip).toMatchObject({ id: 'mus_9', parent_id: 'mus_1', kind: 'music' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/jobs/mus_1/clip', auth: 'Bearer mp_test_secret', body: { start: 0.5, end: 2, fade_in: 0.2, gain_db: -6, name: 'Intro' } });
    expect(seen[0]?.body).not.toHaveProperty('jobId');
  });

  it('passes the server\'s refusal on', async () => {
    await expect(studio().clip('mus_404', { start: 0, end: 1 })).rejects.toThrow(/Unknown job id/);
  });
});
