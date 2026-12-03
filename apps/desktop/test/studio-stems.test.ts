import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobView } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { canSplitSong } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService } from '../src/main/studio';
import { musicBody, type MusicFormState } from '../src/renderer/screens/studio/music-model';

/** "Split vocals / backing" in the desktop Studio: the channel, when it is offered, the body and the server call. */

const song = (patch: Partial<JobView> = {}): JobView => ({ id: 'mus_1', kind: 'music', state: 'succeeded', name: null, params: { engine: 'ace' }, files: [{ name: 'audio.wav' }], outputs: [], ...patch }) as unknown as JobView;

describe('split vocals / backing: contract', () => {
  it('declares studio.musicStems with exactly one of job_id and audio', () => {
    expect(isChannel('studio.musicStems')).toBe(true);
    const schema = api['studio.musicStems'].schema;
    expect(schema.safeParse({ job_id: 'mus_1' }).success).toBe(true);
    expect(schema.safeParse({ job_id: 'mus_1', quality: 'fast' }).success).toBe(true);
    expect(schema.safeParse({ audio: 'data:audio/wav;base64,AA', filename: 'take.wav' }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ job_id: 'mus_1', audio: 'data:audio/wav;base64,AA' }).success).toBe(false);
    expect(schema.safeParse({ job_id: '../etc' }).success).toBe(false);
    expect(schema.safeParse({ job_id: 'mus_1', quality: 'ultra' }).success).toBe(false);
    expect(schema.safeParse({ job_id: 'mus_1', voice: 'x' }).success).toBe(false);
  });

  it('is offered for finished songs with vocals and no stems yet', () => {
    expect(canSplitSong(song())).toBe(true);
    expect(canSplitSong(song({ state: 'running' } as Partial<JobView>))).toBe(false);
    expect(canSplitSong(song({ params: { instrumental: true } } as Partial<JobView>))).toBe(false);
    expect(canSplitSong(song({ kind: 'sound' } as Partial<JobView>))).toBe(false);
    expect(canSplitSong(song({ files: [{ name: 'audio.wav' }, { name: 'vocals.wav' }, { name: 'instrumental.wav' }] } as Partial<JobView>))).toBe(false);
  });

  it('asks an ACE song for stems when the server can split', () => {
    const form = { engine: 'ace', style: 'pop', lyrics: '[Verse]\nla', instrumental: false, vocal: 'auto', range: 'auto', tones: [], delivery: 'auto', harmony: 'auto', seconds: null, variations: 1, quality: 'high', weirdness: 0.5, influence: 0.5, exclude: '', bpm: '', key: '', meter: '', seed: '', stems: true, normalize: true, name: '', referenceJobId: null, referenceAudio: null } as unknown as MusicFormState;
    expect(musicBody(form)).not.toHaveProperty('stems');
    expect(musicBody({ ...form, canSplit: true })).toMatchObject({ stems: true });
    expect(musicBody({ ...form, canSplit: true, instrumental: true })).not.toHaveProperty('stems');
  });
});

let server: Server;
let base = '';
const seen: { url: string; auth: string | undefined; body: unknown }[] = [];

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : null;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ url: req.url ?? '', auth: req.headers.authorization, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/v1/music/stems' && req.method === 'POST') {
      const b = body as { job_id?: string };
      if (b.job_id === 'mus_inst') return json(422, { error: { code: 'invalid_request', message: 'This song is an instrumental: there are no vocals to separate' } });
      return json(202, { id: 'mus_9', kind: 'music', state: 'queued', ids: ['mus_9'], jobs: [{ id: 'mus_9', kind: 'music', state: 'queued' }] });
    }
    json(404, { error: { code: 'not_found', message: req.url } });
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

describe('StudioService.musicStems', () => {
  it('posts to /v1/music/stems with the key and returns the new job', async () => {
    const made = await studio().musicStems({ job_id: 'mus_1', quality: 'fast' });
    expect(made.jobs?.map((j) => j.id)).toEqual(['mus_9']);
    expect(seen.at(-1)).toMatchObject({ url: '/v1/music/stems', auth: 'Bearer mp_test_secret', body: { job_id: 'mus_1', quality: 'fast' } });
  });

  it('passes the refusal on in one sentence', async () => {
    await expect(studio().musicStems({ job_id: 'mus_inst' })).rejects.toMatchObject({ status: 422, message: 'This song is an instrumental: there are no vocals to separate' });
  });
});
