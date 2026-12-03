import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobView } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { MediaService } from '../src/main/media';
import { StudioService } from '../src/main/studio';
import { canTranslate } from '../src/renderer/screens/studio/translate';

/** "Translate…" in the desktop Studio (docs/TRANSLATE.md): the channels, when it is offered and the server calls. */

const job = (patch: Partial<JobView> = {}): JobView => ({ id: 'mus_1', kind: 'music', state: 'succeeded', name: 'Moon', params: { engine: 'ace' }, files: [], outputs: [], ...patch }) as unknown as JobView;

describe('translate: contract', () => {
  it('declares the three channels with checked bodies', () => {
    for (const name of ['studio.translateOptions', 'studio.translatePreview', 'studio.translate'] as const) expect(isChannel(name)).toBe(true);
    const preview = api['studio.translatePreview'].schema;
    expect(preview.safeParse({ jobId: 'mus_1', language: 'es' }).success).toBe(true);
    expect(preview.safeParse({ jobId: 'mus_1', language: 'es', mode: 'fresh', engine: 'ace' }).success).toBe(true);
    expect(preview.safeParse({ jobId: 'mus_1', language: 'Spanish' }).success).toBe(false);
    expect(preview.safeParse({ jobId: '../x', language: 'es' }).success).toBe(false);
    expect(preview.safeParse({ jobId: 'mus_1', language: 'es', mode: 'karaoke' }).success).toBe(false);
    const make = api['studio.translate'].schema;
    expect(make.safeParse({ jobId: 'mus_1', language: 'es', text: '[Verse]\nHola', strength: 0.4, name: 'Luna' }).success).toBe(true);
    expect(make.safeParse({ jobId: 'mus_1', language: 'es', text: '' }).success).toBe(false);
    expect(make.safeParse({ jobId: 'mus_1', language: 'es', strength: 2 }).success).toBe(false);
    expect(make.safeParse({ jobId: 'mus_1', language: 'es', voice: 'x' }).success).toBe(false);
  });

  it('is offered for finished clips and songs with words', () => {
    expect(canTranslate(job())).toBe(true);
    expect(canTranslate(job({ kind: 'voice' } as Partial<JobView>))).toBe(true);
    expect(canTranslate(job({ state: 'running' } as Partial<JobView>))).toBe(false);
    expect(canTranslate(job({ params: { instrumental: true } } as Partial<JobView>))).toBe(false);
    expect(canTranslate(job({ kind: 'image' } as Partial<JobView>))).toBe(false);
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
    if (req.url === '/v1/jobs/mus_1/translate' && req.method === 'GET') return json(200, { job_id: 'mus_1', kind: 'song', translatable: true, targets: [{ language: 'es', name: 'Spanish', engine: 'ace', mode: 'cover', go_between: false }] });
    if (req.url === '/v1/jobs/mus_1/translate/preview') return json(200, { job_id: 'mus_1', kind: 'song', language: 'es', text: '[Verse]\nHola', model: 'qwen' });
    if (req.url === '/v1/jobs/mus_1/translate') return json(202, { id: 'mus_9', ids: ['mus_9'], jobs: [{ id: 'mus_9', kind: 'music', state: 'queued', name: 'Moon (Spanish)' }] });
    if (req.url === '/v1/jobs/mus_inst/translate') return json(422, { error: { code: 'invalid_request', message: 'This song is an instrumental: it has no words to translate' } });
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

describe('StudioService translate', () => {
  it('asks the options, the preview and the new job of the active server, with the key', async () => {
    const s = studio();
    expect((await s.translateOptions('mus_1')).targets[0]).toMatchObject({ language: 'es', mode: 'cover' });
    expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/v1/jobs/mus_1/translate', auth: 'Bearer mp_test_secret' });
    expect((await s.translatePreview({ jobId: 'mus_1', language: 'es' })).text).toBe('[Verse]\nHola');
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/jobs/mus_1/translate/preview', body: { language: 'es' } });
    const made = await s.translate({ jobId: 'mus_1', language: 'es', text: '[Verse]\nHola' });
    expect(made.jobs?.map((j) => j.id)).toEqual(['mus_9']);
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/jobs/mus_1/translate', body: { language: 'es', text: '[Verse]\nHola' } });
  });

  it('passes the refusal on in one sentence', async () => {
    await expect(studio().translate({ jobId: 'mus_inst', language: 'es' })).rejects.toMatchObject({ status: 422, message: 'This song is an instrumental: it has no words to translate' });
  });
});
