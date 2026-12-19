import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import type { BrainItem, BrainSearchResponse, BrainStatus, BrainSuggestions, JobKind } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { heardOf } from '../../src/generators/brain.js';
import { pictureHash, reelTune } from '../../src/generators/brain-media.js';
import { KIND_DIR } from '../../src/generators/jobs.js';
import { waitFor } from '../helpers.js';
import { startGenServer, type GenServer } from './helpers.js';

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;

/** A PNG whose left part is one grey and right part another: `split` moves the edge, so pictures differ or match. */
function picture(split: number, left = 230, right = 20, size = 72): Buffer {
  const row = 1 + size * 3;
  const raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const edge = split + (y > size / 2 ? 9 : 0);
      const value = x < edge ? left : right;
      raw.set([value, value, value], y * row + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('library brain: pure parts', () => {
  it('gathers the words a result already has', () => {
    expect(heardOf({ kind: 'music', params: { public: { lyrics: 'Rust and roses\nin the rain' }, result: {} } as never })).toBe('Rust and roses in the rain');
    expect(heardOf({ kind: 'voice', params: { public: { input: 'Water the tin flowers' }, result: { text: 'Water the tin flowers' } } as never })).toBe('Water the tin flowers');
    expect(heardOf({ kind: 'image', params: { public: { prompt: 'a robot' }, result: {} } as never })).toBe('');
  });

  it('makes a tune of the length asked', () => {
    const tune = reelTune(2);
    expect(tune.length).toBe(2 * 44100 * 4);
    expect(tune.some((byte) => byte !== 0)).toBe(true);
  });
});

describe.skipIf(!HAS_FFMPEG)('library brain: index, look, search and suggestions', () => {
  let server: GenServer;
  let llm: Server;
  let alice: { key: string; id: string };
  let bob: { key: string; id: string };
  let seq = 0;
  /** What the stand-in vision model says about a picture, by a word of the hint it is given (the result's name). */
  const SEEN: Record<string, { description: string; tags: string[] }> = {
    gardener: { description: 'A small blue tin robot with a riveted body holds a copper watering can over a row of seedlings in soft morning light.', tags: ['Robot', 'watering can', 'blue', 'garden', 'seedlings', 'image'] },
    sideview: { description: 'A blue robot seen from the side, standing in a garden at night.', tags: ['robot', 'night', 'garden', 'side view'] },
    cutout: { description: 'A cut-out of a robot gardener on a plain background.', tags: ['robots', 'cut-out'] },
    lighthouse: { description: 'A white lighthouse on a cliff in a storm.', tags: ['lighthouse', 'storm', 'sea'] },
    hill: { description: 'Frames of a robot walking up a green hill and watering flowers.', tags: ['robot', 'hill', 'flowers'] },
  };
  const looks: { hint: string; hadImage: boolean; cls: string | undefined }[] = [];
  let failLooks = false;

  const call = (path: string, options: { method?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}) =>
    server.call(path, { key: options.key ?? alice.key, ...(options.method ? { method: options.method } : {}), ...(options.body !== undefined ? { body: options.body } : {}), ...(options.headers ? { headers: options.headers } : {}) });
  const search = async (q: string, as = alice.key): Promise<BrainSearchResponse> => {
    const response = await call(`/v1/library/brain/search?q=${encodeURIComponent(q)}`, { key: as });
    expect(response.status, response.text).toBe(200);
    return response.json as BrainSearchResponse;
  };
  const status = async (as = alice.key): Promise<BrainStatus> => (await call('/v1/library/brain/status', { key: as })).json as BrainStatus;

  const make = (owner: string, kind: JobKind, options: { name?: string; prompt?: string; favorite?: boolean; hidden?: boolean; state?: string; file?: Buffer; public?: Record<string, unknown>; result?: Record<string, unknown> } = {}): string => {
    seq += 1;
    const prefix = { image: 'img_', cutout: 'cut_', '3d': 'a3d_', sound: 'snd_', music: 'mus_', video: 'vid_', avatar: 'avt_', voice: 'tts_', train: 'tr_', render: 'rnd_' }[kind];
    const id = `${prefix}${String(seq).padStart(4, '0')}brainabc`;
    const file = { image: 'image.png', cutout: 'image.png', '3d': 'mesh.npz', sound: 'audio.wav', music: 'audio.wav', video: 'video.mp4', avatar: 'speak.mp4', voice: 'speech.mp3', train: 'run.json', render: 'image.png' }[kind];
    const state = options.state ?? 'succeeded';
    const bytes = options.file ?? Buffer.alloc(64, seq);
    const params = {
      op: 'generate', spec: {}, public: { prompt: options.prompt ?? '', ...options.public },
      meta: { ...(options.name ? { name: options.name } : {}), ...(options.favorite ? { favorite: true } : {}), ...(options.hidden ? { hidden: true } : {}) },
      lease: true, attempts: 1, files: [{ name: file, bytes: bytes.length }], result: options.result ?? {},
    };
    const created = 1_700_000_000 + seq;
    server.app.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, key_id, user_id, params, outputs, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, kind, kind, state, owner, null, JSON.stringify(params), JSON.stringify([file]), created, created + 1,
    );
    const dir = join(server.app.ctx.paths.outputs, KIND_DIR[kind], id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), bytes);
    return id;
  };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    llm = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { input?: string; messages?: { content: unknown }[] };
        const send = (status: number, json: unknown): void => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
        if (req.url?.includes('/embeddings')) {
          // A toy "meaning": machines, plants and the sea each have a direction, whatever the words.
          const text = String(body.input ?? '').toLowerCase();
          const has = (...words: string[]): number => (words.some((word) => text.includes(word)) ? 1 : 0);
          send(200, { data: [{ index: 0, embedding: [has('robot', 'android', 'automaton', 'machine'), has('garden', 'seedling', 'flower', 'plant', 'watering'), has('lighthouse', 'sea', 'storm', 'beacon', 'coast'), 0.05] }], usage: { prompt_tokens: 3, total_tokens: 3 } });
          return;
        }
        const content = body.messages?.[0]?.content;
        const parts = Array.isArray(content) ? (content as { type: string; text?: string }[]) : [];
        const text = typeof content === 'string' ? content : (parts.find((part) => part.type === 'text')?.text ?? '');
        looks.push({ hint: text, hadImage: parts.some((part) => part.type === 'image_url'), cls: req.headers['x-moonpie-priority'] as string | undefined });
        if (failLooks) return send(500, { error: { message: 'boom' } });
        const known = Object.entries(SEEN).find(([word]) => text.toLowerCase().includes(word));
        const answer = known
          ? `Here you go:\n\`\`\`json\n${JSON.stringify(known[1])}\n\`\`\``
          : text.includes('song') ? JSON.stringify({ description: 'A slow, sad piano ballad about rust, roses and rain.', tags: ['piano', 'sad', 'ballad', 'rain'] })
            : JSON.stringify({ description: 'A calm voice asks someone to water the tin flowers.', tags: ['speech', 'calm', 'flowers'] });
        send(200, { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: answer } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
      });
    });
    await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    server = await startGenServer({
      models: {},
      workerPortBase: 9680,
      llm: { llm: [{ id: 'eyes', label: 'Eyes 27B', type: 'external', url, slots: 2, upstream_model: 'fake-vision', vision: true }, { id: 'embed', type: 'external', url, slots: 2, upstream_model: 'fake-embed', embeddings: true }], default_llm: 'eyes' },
      // A long interval: the tests run the passes themselves.
      generators: { library_brain: { interval_s: 3600, collection_min: 3 } },
    });
    const a = server.createKey({ name: 'alice', scopes: ['images', '3d', 'sound', 'video', 'voice', 'llm'] });
    const b = server.createKey({ name: 'bob', scopes: ['images', 'sound', 'llm'] });
    alice = { key: a.key, id: a.api_key.id };
    bob = { key: b.key, id: b.api_key.id };
    ids.gardener = make(alice.id, 'image', { name: 'Tin robot gardener', prompt: 'product shot, toy, studio light', file: picture(20), favorite: true });
    ids.sideview = make(alice.id, 'image', { name: 'Garden bot sideview', prompt: 'same toy from the side', file: picture(50), favorite: true });
    ids.cutout = make(alice.id, 'cutout', { name: 'Toy cutout', prompt: '', file: picture(20) });
    ids.lighthouse = make(alice.id, 'image', { name: 'Lighthouse', prompt: 'a lighthouse on a cliff, oil painting', file: picture(36, 20, 230) });
    ids.video = make(alice.id, 'video', { name: 'Hill walk', prompt: 'robot waters the hill' });
    ids.song = make(alice.id, 'music', { name: 'Rust and Roses', prompt: 'slow piano', public: { lyrics: 'Rust and roses in the rain, the old machine remembers spring and waters every flower again' } });
    ids.speech = make(alice.id, 'voice', { public: { input: 'Water the tin flowers before the sun is up, little one.' } });
    ids.hidden = make(alice.id, 'image', { name: 'Hidden robot gardener thumb', hidden: true, file: picture(20) });
    ids.failed = make(alice.id, 'image', { name: 'Failed robot', state: 'failed' });
    ids.bobs = make(bob.id, 'image', { name: 'Bob lighthouse robot', prompt: 'a robot beside a lighthouse', file: picture(60) });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    llm?.close();
  });

  it('fingerprints pictures: the same picture in another file matches, another picture does not', async () => {
    const dir = (id: string): string => join(server.app.ctx.paths.outputs, 'images', id, 'image.png');
    const a = await pictureHash(dir(ids.gardener!));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await pictureHash(dir(ids.cutout!))).toBe(a);
    expect(await pictureHash(dir(ids.lighthouse!))).not.toBe(a);
    expect(await pictureHash(join(server.app.ctx.paths.outputs, 'music', ids.song!, 'audio.wav'))).toBeNull();
  });

  it('indexes words at once: prompts, lyrics and spoken text are found before anything is looked at', async () => {
    const brain = server.generators.brain!;
    expect(brain.available).toBe(true);
    expect(await brain.indexWords()).toBe(8); // alice's seven visible finished results and bob's one
    expect(await brain.indexWords()).toBe(0);
    const before = await status();
    expect(before).toMatchObject({ enabled: true, mine: true, total: 7, looked: 0, model: 'Eyes 27B', model_loaded: true, meaning: false, tags: [] });
    const painting = await search('oil painting');
    expect(painting.results.map((r) => r.job.id)).toEqual([ids.lighthouse]);
    expect(painting.results[0]!.why).toEqual({ kind: 'prompt', text: 'in its prompt' });
    expect(painting.results[0]!.item).toMatchObject({ state: 'waiting', description: '', auto_tags: [] });
    const lyric = await search('roses in the rain');
    expect(lyric.results[0]).toMatchObject({ job: { id: ids.song }, why: { kind: 'heard', text: 'lyrics mention it' } });
    expect((await search('tin flowers')).results.map((r) => r.job.id)).toContain(ids.speech);
    // Nothing has seen the pictures yet: only its name says "gardener", nothing says "watering can".
    expect((await search('watering can')).results).toEqual([]);
    expect((await search('')).results).toEqual([]);
  });

  it('looks at the results in the batch class and writes descriptions and tags of its own', async () => {
    const brain = server.generators.brain!;
    looks.length = 0;
    const looked = await brain.lookPass({ max: 20 });
    expect(looked).toBe(8);
    // Pictures went with a picture; the song and the speech as text. The video file is not a real video and has no poster: its name and prompt are all there is.
    expect(looks.filter((look) => look.hadImage)).toHaveLength(5);
    expect(looks.filter((look) => !look.hadImage)).toHaveLength(3);
    const after = await status();
    expect(after).toMatchObject({ total: 7, looked: 7, failed: 0, state: 'idle' });
    expect(after.tags.find((t) => t.tag === 'robot')).toEqual({ tag: 'robot', count: 3 });
    expect(after.tags.map((t) => t.tag)).toEqual(expect.arrayContaining(['watering can', 'garden', 'lighthouse', 'piano']));
    // "image" says nothing and "Robot" is stored lower case; "robots" is kept as written for the cut-out.
    expect(after.tags.map((t) => t.tag)).not.toContain('image');
    const item = (await call(`/v1/library/brain/items/${ids.gardener}`)).json as BrainItem;
    expect(item).toMatchObject({ state: 'looked', description_by: 'model', source: 'picture', model: 'eyes' });
    expect(item.description).toContain('copper watering can');
    expect(item.auto_tags).toEqual(['blue', 'garden', 'robot', 'seedlings', 'watering can']);
    // Every request was a batch request of the result's owner.
    const usage = server.app.ctx.db.all<{ class: string }>("SELECT class FROM requests WHERE route = '/v1/library/brain/items/:id/look'");
    expect(usage.length).toBe(8);
    expect(usage.every((row) => row.class === 'batch')).toBe(true);
    // The person's own tags were not touched: there are none.
    expect(server.app.ctx.db.all('SELECT * FROM media_tags')).toEqual([]);
  });

  it('finds results by what is in them, across kinds, and says why', async () => {
    const found = await search('blue robot with a watering can');
    expect(found.mode).toBe('words');
    expect(found.results[0]!.job.id).toBe(ids.gardener);
    expect(found.results[0]!.why.kind).toBe('seen');
    expect(found.results[0]!.why.text).toBe('seen in the picture');
    const got = found.results.map((r) => r.job.id);
    expect(got).toEqual(expect.arrayContaining([ids.gardener, ids.sideview]));
    expect(got).not.toContain(ids.lighthouse);
    expect(got).not.toContain(ids.hidden);
    expect(got).not.toContain(ids.bobs);
    const robots = await search('robots');
    expect(robots.results.map((r) => r.job.id)).toEqual(expect.arrayContaining([ids.gardener, ids.sideview, ids.cutout, ids.video]));
    expect(robots.kinds).toMatchObject({ image: 2, cutout: 1, video: 1 });
    expect(robots.total).toBe(robots.results.length);
    expect((await search('sad piano song')).results[0]).toMatchObject({ job: { id: ids.song, kind: 'music' } });
    expect((await search('storm')).results[0]).toMatchObject({ job: { id: ids.lighthouse }, why: { kind: 'tag', text: 'tag: storm' } });
    const onlyVideo = (await call('/v1/library/brain/search?q=robot&kind=video')).json as BrainSearchResponse;
    expect(onlyVideo.results.map((r) => r.job.id)).toEqual([ids.video]);
    // Bob searches his own Library only.
    expect((await search('robot', bob.key)).results.map((r) => r.job.id)).toEqual([ids.bobs]);
    expect((await call(`/v1/library/brain/items/${ids.gardener}`, { key: bob.key })).status).toBe(404);
  });

  it('offers more like this from shared tags, words and looks', async () => {
    const similar = (await call(`/v1/library/brain/items/${ids.gardener}/similar`)).json as { mode: string; results: { job: { id: string }; score: number }[] };
    expect(similar.mode).toBe('words');
    const got = similar.results.map((r) => r.job.id);
    expect(got.slice(0, 2).sort()).toEqual([ids.cutout, ids.sideview].sort());
    expect(got).not.toContain(ids.gardener);
    expect(got).not.toContain(ids.lighthouse);
    expect((await call(`/v1/library/brain/items/${ids.bobs}/similar`)).status).toBe(404);
  });

  it('keeps a person in charge: their tags stay, a removed tag stays removed, an edited description is not overwritten', async () => {
    const own = await call('/v1/jobs/bulk-update', { method: 'POST', body: { ids: [ids.gardener], add_tags: ['Favourite toys', 'garden'] } });
    expect(own.status).toBe(200);
    expect((await search('favourite toys')).results[0]).toMatchObject({ job: { id: ids.gardener }, why: { kind: 'your_tag', text: 'your tag: Favourite toys' } });
    const removed = (await call(`/v1/library/brain/items/${ids.gardener}/tags/${encodeURIComponent('seedlings')}`, { method: 'DELETE' })).json as BrainItem;
    expect(removed.auto_tags).not.toContain('seedlings');
    const kept = (await call(`/v1/library/brain/items/${ids.gardener}/tags/${encodeURIComponent('watering can')}/keep`, { method: 'POST' })).json as BrainItem;
    expect(kept.auto_tags).not.toContain('watering can');
    const tagsOf = (): string[] => server.app.ctx.db.all<{ tag: string }>('SELECT tag FROM media_tags WHERE job_id = ? ORDER BY tag', ids.gardener!).map((row) => row.tag);
    expect(tagsOf()).toEqual(['Favourite toys', 'garden', 'watering can']);
    expect((await call(`/v1/library/brain/items/${ids.gardener}/tags/nope/keep`, { method: 'POST' })).status).toBe(404);
    const edited = (await call(`/v1/library/brain/items/${ids.gardener}/description`, { method: 'PUT', body: { description: 'My tin gardener, the first of the set.' } })).json as BrainItem;
    expect(edited).toMatchObject({ description: 'My tin gardener, the first of the set.', description_by: 'you' });
    expect((await search('first of the set')).results[0]!.job.id).toBe(ids.gardener);
    // Looked at again: the model's tags come back, except the removed one, the kept one and the one that is the person's already.
    const again = await call(`/v1/library/brain/items/${ids.gardener}/look`, { method: 'POST' });
    expect(again.status, again.text).toBe(200);
    const item = again.json as BrainItem;
    expect(item.auto_tags).toEqual(['blue', 'robot']);
    expect(item).toMatchObject({ description: 'My tin gardener, the first of the set.', description_by: 'you' });
    expect(tagsOf()).toEqual(['Favourite toys', 'garden', 'watering can']);
    // Still found by the tag the person kept.
    expect((await search('watering can')).results[0]!.job.id).toBe(ids.gardener);
    const cleared = (await call(`/v1/library/brain/items/${ids.gardener}/description`, { method: 'DELETE' })).json as BrainItem;
    expect(cleared).toMatchObject({ description: '', description_by: 'you' });
  });

  it('suggests collections from tags and spots pictures that look the same', async () => {
    const first = (await call('/v1/library/brain/suggestions')).json as BrainSuggestions;
    // "robot" is on the gardener, the side view and the video; "robots" on the cut-out is its own tag.
    const robot = first.collections.find((c) => c.tag === 'robot')!;
    expect(robot).toMatchObject({ key: 'col:robot', name: 'Robots', count: 3 });
    expect(robot.sample.length).toBe(3);
    expect(first.collections.every((c) => c.count >= 3)).toBe(true);
    // The gardener and its cut-out are the same picture; the hidden copy is not counted.
    expect(first.duplicates).toHaveLength(1);
    expect(first.duplicates[0]!.ids).toEqual([ids.gardener, ids.cutout]);
    expect(first.duplicate_count).toBe(1);
    expect(first.duplicates[0]!.jobs.map((job) => job.id)).toEqual([ids.gardener, ids.cutout]);

    const made = await call('/v1/library/brain/suggestions/collection', { method: 'POST', body: { tag: 'robot' } });
    expect(made.status, made.text).toBe(201);
    expect(made.json).toMatchObject({ object: 'collection', name: 'Robots', count: 3 });
    const inside = (await call(`/v1/library?collection=${(made.json as { id: string }).id}`)).json as { jobs: { id: string }[] };
    expect(inside.jobs.map((job) => job.id).sort()).toEqual([ids.gardener, ids.sideview, ids.video].sort());
    expect((await call('/v1/library/brain/suggestions/dismiss', { method: 'POST', body: { key: first.duplicates[0]!.key } })).status).toBe(200);
    expect((await call('/v1/library/brain/suggestions/dismiss', { method: 'POST', body: { key: 'x' } })).status).toBe(422);
    const second = (await call('/v1/library/brain/suggestions')).json as BrainSuggestions;
    expect(second.collections.find((c) => c.tag === 'robot')).toBeUndefined();
    expect(second.duplicates).toEqual([]);
    expect((await call('/v1/library/brain/suggestions/collection', { method: 'POST', body: { tag: 'no such tag' } })).status).toBe(404);
  });

  it('never looks for an account that switched it off, forgets on request, and stays out of incognito', async () => {
    const brain = server.generators.brain!;
    const off = (await call('/v1/library/brain/prefs', { method: 'PATCH', body: { mine: false } })).json as BrainStatus;
    expect(off).toMatchObject({ mine: false, state: 'off' });
    const fresh = make(alice.id, 'image', { name: 'Second lighthouse', file: picture(30, 20, 230) });
    looks.length = 0;
    expect(await brain.indexWords()).toBe(1);
    expect(await brain.lookPass({ max: 20 })).toBe(0);
    expect(looks).toEqual([]);
    expect((await call(`/v1/library/brain/items/${fresh}/look`, { method: 'POST' })).status).toBe(409);
    // Still searchable by its name.
    expect((await search('second lighthouse')).results[0]).toMatchObject({ job: { id: fresh }, why: { kind: 'name' } });
    const forgotten = (await call('/v1/library/brain/forget', { method: 'POST' })).json as { forgotten: number };
    expect(forgotten.forgotten).toBeGreaterThanOrEqual(7);
    const after = await status();
    expect(after).toMatchObject({ looked: 0, tags: [] });
    expect((await search('copper')).results).toEqual([]);
    // Bob's results were not touched.
    expect((await status(bob.key)).looked).toBe(1);
    expect((await call('/v1/library/brain/prefs', { method: 'PATCH', body: {} })).status).toBe(422);
    const incognito = await call('/v1/library/brain/search?q=robot', { headers: { 'x-moonpie-incognito': 'sess-1234567890abcdef' } });
    expect(incognito.status).toBe(409);
    // On again: everything is looked at again.
    await call('/v1/library/brain/prefs', { method: 'PATCH', body: { mine: true } });
    expect(await brain.lookPass({ max: 20 })).toBe(8);
    expect((await status()).looked).toBe(8);
  });

  it('counts failed tries and gives up after the set number', async () => {
    const brain = server.generators.brain!;
    const id = make(alice.id, 'image', { name: 'Unlucky', file: picture(12) });
    await brain.indexWords();
    failLooks = true;
    try {
      expect(await brain.lookPass({ max: 5 })).toBe(0);
      expect((await status()).failed).toBe(0);
      expect(await brain.lookPass({ max: 5 })).toBe(0);
      expect((await status()).failed).toBe(1);
      const item = (await call(`/v1/library/brain/items/${id}`)).json as BrainItem;
      expect(item.state).toBe('failed');
      expect(item.error).toBeTruthy();
      looks.length = 0;
      await brain.lookPass({ max: 5 });
      expect(looks).toEqual([]);
    } finally {
      failLooks = false;
    }
    // Asked for by hand, it is tried again.
    expect(((await call(`/v1/library/brain/items/${id}/look`, { method: 'POST' })).json as BrainItem).state).toBe('looked');
    // A deleted result leaves the index.
    await call(`/v1/jobs/${id}`, { method: 'DELETE' });
    await brain.indexWords();
    expect(server.app.ctx.db.get('SELECT 1 AS x FROM brain_items WHERE job_id = ?', id)).toBeUndefined();
    expect(server.app.ctx.db.get('SELECT 1 AS x FROM brain_fts WHERE job_id = ?', id)).toBeUndefined();
  });

  it('waits for the model instead of loading it, and only indexes words when looking is off', async () => {
    const brain = server.generators.brain!;
    const id = make(alice.id, 'image', { name: 'Patient gardener', file: picture(44) });
    await brain.indexWords();
    // A model that is not set up at all: nothing is asked, the page says why.
    server.app.ctx.config.patch({ generators: { library_brain: { look: false } } });
    looks.length = 0;
    expect(await brain.lookPass({ max: 5 })).toBe(1);
    expect(looks).toEqual([]);
    expect(((await call(`/v1/library/brain/items/${id}`)).json as BrainItem)).toMatchObject({ state: 'looked', source: 'prompt', description: '' });
    expect((await status()).note).toContain('only indexes words');
    server.app.ctx.config.patch({ generators: { library_brain: { look: true, enabled: false } } });
    expect((await call('/v1/library/brain/search?q=robot')).status).toBe(503);
    expect((await status())).toMatchObject({ enabled: false, state: 'off' });
    expect(await brain.lookPass()).toBe(0);
    server.app.ctx.config.patch({ generators: { library_brain: { enabled: true } } });
  });

  it('with an embeddings model, also finds results that share a meaning but no word', async () => {
    const brain = server.generators.brain!;
    server.app.ctx.config.patch({ generators: { library_brain: { embeddings: 'embed' } } });
    expect((await status()).meaning).toBe(true);
    // Vectors are written when a result is looked at.
    for (const name of ['gardener', 'sideview', 'lighthouse']) expect((await call(`/v1/library/brain/items/${ids[name]}/look`, { method: 'POST' })).status).toBe(200);
    expect(server.app.ctx.db.all('SELECT job_id FROM brain_vectors')).toHaveLength(3);
    const found = await search('beacon on the coast');
    expect(found.mode).toBe('meaning');
    expect(found.results[0]).toMatchObject({ job: { id: ids.lighthouse }, why: { kind: 'meaning', text: 'close in meaning' } });
    expect(found.results.map((r) => r.job.id)).not.toContain(ids.gardener);
    const similar = (await call(`/v1/library/brain/items/${ids.sideview}/similar`)).json as { mode: string; results: { job: { id: string } }[] };
    expect(similar.mode).toBe('meaning');
    expect(similar.results[0]!.job.id).toBe(ids.gardener);
    server.app.ctx.config.patch({ generators: { library_brain: { embeddings: null } } });
    expect((await search('beacon on the coast')).results).toEqual([]);
    void brain;
  });

  it('cuts starred results into a reel with a tune', async () => {
    const before = (await call('/v1/library/brain/reel')).json as { state: string; available: number };
    expect(before).toMatchObject({ state: 'none', available: 2 });
    expect((await call('/v1/library/brain/reel', { method: 'POST', key: bob.key })).status).toBe(409);
    const started = await call('/v1/library/brain/reel', { method: 'POST' });
    expect(started.status, started.text).toBe(202);
    await waitFor(async () => ((await call('/v1/library/brain/reel')).json as { state: string }).state !== 'making', 60_000, 'the reel');
    const reel = (await call('/v1/library/brain/reel')).json as { state: string; items: number; seconds: number; error: string | null };
    expect(reel, JSON.stringify(reel)).toMatchObject({ state: 'ready', items: 2 });
    expect(reel.seconds).toBeGreaterThanOrEqual(4);
    const video = await call('/v1/library/brain/reel/video');
    expect(video.status).toBe(200);
    expect(video.headers['content-type']).toBe('video/mp4');
    expect(video.raw.subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect((await call('/v1/library/brain/reel/video', { key: bob.key })).status).toBe(404);
    const weekly = (await call('/v1/library/brain/prefs', { method: 'PATCH', body: { weekly_reel: true } })).json as BrainStatus;
    expect(weekly.weekly_reel).toBe(true);
  }, 90_000);
});
