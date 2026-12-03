import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ART_STYLES, artStyleFor, coverPromptMessages, lyricImages, modifyPrompt, moodOf, overlayFilters, overlayLines, parseCoverPrompt, templateCoverPrompt, upgradePrompt,
} from '../../src/generators/covers.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Song cover art (generators/covers.ts): the prompt builder, the draft every new song gets, upgrade / new / modify /
 * upload / select, albums with a title overlay, the artwork embedded in downloads, and shared covers surviving the
 * deletion of one take.
 */

const LYRICS = '[Verse]\nDust on the highway, engine humming low\nNeon motel sign, nowhere left to go\n\n[Chorus]\nRiding with the thunder, chasing the thunder\nMidnight thunder rolling over the plains';

describe('cover prompts (pure)', () => {
  it('pulls the lyrics\' own images, chorus first and most repeated', () => {
    const words = lyricImages(LYRICS);
    expect(words).toContain('thunder');
    expect(words[0]).toBe('riding');
    expect(words).not.toContain('with');
    expect(words.length).toBeLessThanOrEqual(6);
  });

  it('writes a template prompt from genre, mood, images and a seeded art direction, with no text in the picture', () => {
    const prompt = templateCoverPrompt({ title: 'Thunder Road', style: 'dark outlaw country rock, gritty male vocal', lyrics: LYRICS }, 3);
    expect(prompt).toMatch(/^Single cover for a dark outlaw country rock, gritty male vocal song: a scene evoking .*thunder/);
    expect(prompt).toContain(moodOf('outlaw'));
    expect(prompt).toContain(ART_STYLES[3]);
    expect(prompt).toMatch(/no text, no letters/);
    // Another seed, another look.
    expect(templateCoverPrompt({ title: 'x', style: 'pop', lyrics: '' }, 4)).toContain(artStyleFor(4));
    expect(templateCoverPrompt({ title: 'Quiet', style: '', lyrics: '' }, 1)).toContain('"Quiet"');
  });

  it('asks the language model for one visual sentence and reads its answer', () => {
    const [system, user] = coverPromptMessages({ title: 'Thunder Road', style: 'country', lyrics: LYRICS }, 0);
    expect(system?.content).toMatch(/Never put text/);
    expect(user?.content).toContain('Thunder Road');
    expect(user?.content).toContain(ART_STYLES[0]);
    expect(parseCoverPrompt('<think>hmm</think>"A lone pickup under a storm sky, lightning over wheat."\n\nExtra notes')).toMatch(/^A lone pickup under a storm sky, lightning over wheat, square album cover art/);
    expect(parseCoverPrompt('Prompt: tiny')).toBe('');
  });

  it('builds upgrade and modify prompts that keep the picture', () => {
    const base = templateCoverPrompt({ title: 'a', style: 'synthwave', lyrics: 'neon nights' }, 2);
    const up = upgradePrompt(base);
    expect(up).toMatch(/^The same album cover, same composition/);
    expect(up.match(/no watermark/g)).toHaveLength(1);
    expect(modifyPrompt('make it night time.')).toBe('Edit this album cover: make it night time. Keep the rest of the picture, its composition and style the same.');
    expect(overlayLines({ title: ' Night\nDrive ', artist: 'The  Owls' })).toEqual({ title: 'Night Drive', artist: 'The Owls' });
    // SEC-20: the words are drawn as written; `%{...}` in a title is never evaluated by ffmpeg.
    const filters = overlayFilters({ title: '%{localtime}', artist: '%{eif:1:d}' }, '/t/title.txt', '/t/artist.txt').filter((f) => f.startsWith('drawtext'));
    expect(filters).toHaveLength(2);
    for (const filter of filters) expect(filter).toContain(':expansion=none');
  });
});

describe('song covers over the API', () => {
  let server: GenServer;
  let key: string;
  let soundOnly: string;
  beforeAll(async () => {
    const song = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 3, args: ['--valid-media'] });
    server = await startGenServer({
      models: machineModels({
        image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png', bytes: 4096 }], duration_s: 0.1, args: ['--valid-media'] }),
        'music-ace': song,
        sound: fakeModel({ kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vram_mb: 15500, files: [{ name: 'audio.wav', bytes: 9600 }], args: ['--valid-media'] }),
      }),
    });
    key = server.createKey({ name: 'covers', scopes: ['sound', 'images'] }).key;
    soundOnly = server.createKey({ name: 'sound only', scopes: ['sound'] }).key;
  }, 60_000);
  afterAll(async () => server?.close());

  const make = async (body: Record<string, unknown>, as = key): Promise<Record<string, any>[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = await server.call('/v1/music', { key: as, method: 'POST', body: { prompt: 'dark outlaw country rock', lyrics: LYRICS, name: 'Thunder Road', ...body } });
    expect(r.status).toBe(202);
    return (r.json as { jobs: Record<string, any>[] }).jobs; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const versions = async (id: string): Promise<Record<string, any>> => (await server.call(`/v1/music/${id}/cover/versions`, { key })).json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const coverDone = async (id: string): Promise<Record<string, any>> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const deadline = Date.now() + 15_000;
    for (;;) {
      const v = await versions(id);
      if (v.current && !v.pending) return v;
      if (Date.now() > deadline) throw new Error(`no cover for ${id}: ${JSON.stringify(v)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  it('gives both takes one draft cover, at batch priority and draft size, before the song is done', async () => {
    const takes = await make({});
    expect(takes).toHaveLength(2);
    expect(takes[0]!.cover).toMatchObject({ current: null, versions_count: 1 });
    const pending = takes[0]!.cover.pending as string;
    expect(takes[1]!.cover.pending).toBe(pending);
    const job = server.generators.jobs!.get(pending)!;
    expect(job).toMatchObject({ kind: 'image', cls: 'batch' });
    expect(job.params.meta).toMatchObject({ hidden: true, keep: true, cover_of: [takes[0]!.id, takes[1]!.id], cover_role: 'draft', parent_id: takes[0]!.id });
    expect(job.params.public).toMatchObject({ width: 512, height: 512, steps: 2, quality: 'fast', prompt_by: 'template' });
    // The cover is on the card while the song is still being made.
    const cover = await coverDone(takes[0]!.id);
    const song = (await server.call(`/v1/jobs/${takes[0]!.id}`, { key })).json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(song.state).not.toBe('succeeded');
    expect(cover.versions).toHaveLength(1);
    expect(cover.versions[0]).toMatchObject({ role: 'draft', state: 'succeeded', id: pending });
    const picture = await server.call(cover.versions[0].url, { key });
    expect(picture.status).toBe(200);
    expect(picture.headers['content-type']).toBe('image/png');
    const thumb = await server.call(`/v1/music/${takes[0]!.id}/cover?size=64`, { key });
    expect(thumb.status).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/jpeg');
    // Hidden from the image library.
    const images = (await server.call('/v1/jobs?kind=image', { key })).json as { jobs: { id: string }[] };
    expect(images.jobs.map((j) => j.id)).not.toContain(pending);
    await waitJob(server, key, takes[0]!.id);
    await waitJob(server, key, takes[1]!.id);
  }, 30_000);

  it('skips the draft on cover: false, and for a key without the images scope', async () => {
    const off = await make({ cover: false, variations: 1 });
    expect(off[0]!.cover).toBeUndefined();
    const plain = await make({ variations: 1 }, soundOnly);
    expect(plain[0]!.cover).toBeUndefined();
    // Reading still works with sound only; painting needs images.
    expect((await server.call(`/v1/music/${plain[0]!.id}/cover/versions`, { key: soundOnly })).status).toBe(200);
    expect((await server.call(`/v1/music/${plain[0]!.id}/cover`, { key: soundOnly, method: 'POST', body: { action: 'new' } })).status).toBe(403);
    await waitJob(server, key, off[0]!.id);
    await waitJob(server, soundOnly, plain[0]!.id);
  }, 30_000);

  it('upgrades from the current picture, paints a new one, modifies by instruction, uploads and selects; edits split the takes', async () => {
    const [a, b] = await make({});
    const draft = await coverDone(a!.id);
    // Upgrade: the draft is the reference, at upgrade quality, same seed.
    const up = await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'upgrade' } });
    expect(up.status).toBe(200);
    const upJob = (up.json as { job: Record<string, any> }).job; // eslint-disable-line @typescript-eslint/no-explicit-any
    const record = server.generators.jobs!.get(upJob.id)!;
    expect(record.params.public).toMatchObject({ role: 'upgrade', quality: 'high', width: 1536, steps: 6, seed: server.generators.jobs!.get(draft.current)!.params.public.seed });
    expect(String(record.params.public.prompt)).toMatch(/^The same album cover/);
    expect(record.cls).not.toBe('batch');
    // One at a time per song.
    expect((await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'new' } })).status).toBe(409);
    const afterUp = await coverDone(a!.id);
    expect(afterUp.current).toBe(upJob.id);
    expect(afterUp.versions.map((v: { role: string }) => v.role)).toEqual(['draft', 'upgrade']);
    expect(afterUp.versions[1].from).toBe(draft.current);
    // The other take keeps the shared draft.
    expect((await coverDone(b!.id)).current).toBe(draft.current);

    const mod = await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'modify', instruction: 'make it night time' } });
    expect(mod.status).toBe(200);
    const modded = await coverDone(a!.id);
    expect(modded.versions[2]).toMatchObject({ role: 'modify', prompt: 'make it night time', from: upJob.id });
    expect((await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'modify' } })).status).toBe(422);

    const fresh = await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'new', prompt: 'a red fox in snow' } });
    expect(fresh.status).toBe(200);
    expect(server.generators.jobs!.get((fresh.json as { job: { id: string } }).job.id)!.params.public.prompt).toMatch(/^a red fox in snow, square album cover art/);
    await coverDone(a!.id);

    const upload = await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'upload', image: png(200, 200, 'opaque').toString('base64') } });
    expect(upload.status).toBe(200);
    const uploaded = (upload.json as { cover: Record<string, any> }).cover; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(uploaded.current).toMatch(/^cup_/);
    expect(uploaded.versions.at(-1)).toMatchObject({ role: 'upload', state: 'succeeded', width: 200 });
    expect((await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'upload', image: Buffer.from('not a picture').toString('base64') } })).status).toBe(422);

    const back = await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'select', version: draft.current } });
    expect((back.json as { cover: { current: string } }).cover.current).toBe(draft.current);
    expect((await server.call(`/v1/music/${a!.id}/cover`, { key, method: 'POST', body: { action: 'select', version: 'img_nope' } })).status).toBe(404);
    await waitJob(server, key, a!.id);
    await waitJob(server, key, b!.id);
  }, 60_000);

  it('limits the covers one account paints at once', async () => {
    const { COVERS_IN_FLIGHT } = await import('../../src/generators/covers.js');
    const slow = server.createKey({ name: 'busy', scopes: ['sound', 'images'] }).key;
    // Hold the image model with a long job of someone else's, so the drafts stay queued.
    const hold = await server.call('/v1/images/generations', { key, method: 'POST', body: { prompt: 'hold', _dev: { duration_s: 3 } } });
    expect(hold.status).toBe(202);
    const codes: number[] = [];
    for (let i = 0; i <= COVERS_IN_FLIGHT; i += 1) codes.push((await server.call('/v1/music/covers', { key: slow, method: 'POST', body: { title: `t${i}` } })).status);
    expect(codes.slice(0, COVERS_IN_FLIGHT).every((c) => c === 202)).toBe(true);
    expect(codes[COVERS_IN_FLIGHT]).toBe(429);
    await waitJob(server, key, (hold.json as { id: string }).id);
  }, 30_000);

  it('a form draft (before the song) is adopted by the song request', async () => {
    const draft = await server.call('/v1/music/covers', { key, method: 'POST', body: { title: 'Night Drive', style: 'synthwave', lyrics: 'neon on the dash' } });
    expect(draft.status).toBe(202);
    const id = (draft.json as { cover_job_id: string }).cover_job_id;
    const deadline = Date.now() + 10_000;
    let state = '';
    while (state !== 'succeeded' && Date.now() < deadline) {
      state = ((await server.call(`/v1/music/covers/${id}`, { key })).json as { state: string }).state;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect((await server.call(`/v1/music/covers/${id}/image`, { key })).status).toBe(200);
    expect(server.generators.jobs!.get(id)!.params.meta.keep).toBe(false);
    const takes = await make({ cover_job_id: id });
    expect(takes[0]!.cover.current).toBe(id);
    expect(takes[1]!.cover.current).toBe(id);
    expect(server.generators.jobs!.get(id)!.params.meta).toMatchObject({ keep: true, cover_of: takes.map((t) => t.id) });
    // Somebody else's draft cannot be read.
    expect((await server.call(`/v1/music/covers/${id}`, { key: soundOnly })).status).toBe(404);
    await waitJob(server, key, takes[0]!.id);
    await waitJob(server, key, takes[1]!.id);
  }, 30_000);

  it('groups songs into an album with one cover and the title drawn on it', async () => {
    const [a, b] = await make({});
    await coverDone(a!.id);
    const created = await server.call('/v1/music/albums', { key, method: 'POST', body: { title: 'Highway Hymns', artist: 'The Drifters', song_ids: [a!.id, b!.id], cover_from: a!.id, overlay: true } });
    expect(created.status).toBe(200);
    const album = created.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(album).toMatchObject({ title: 'Highway Hymns', artist: 'The Drifters', overlay: true });
    expect(album.id).toMatch(/^alb_/);
    const list = (await server.call('/v1/music/albums', { key })).json as { albums: { id: string }[] };
    expect(list.albums.map((x) => x.id)).toContain(album.id);
    const song = (await server.call(`/v1/jobs/${a!.id}`, { key })).json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(song.cover.album).toMatchObject({ id: album.id, overlay: true });
    const overlaid = await server.call(song.cover.url, { key });
    expect(overlaid.status).toBe(200);
    // Album-wide repaint, then ungroup.
    const repaint = await server.call(`/v1/music/albums/${album.id}/cover`, { key, method: 'POST', body: { action: 'new' } });
    expect(repaint.status).toBe(200);
    expect(server.generators.jobs!.get((repaint.json as { job: { id: string } }).job.id)!.params.meta.cover_of).toEqual([a!.id, b!.id]);
    expect(((await server.call(`/v1/music/albums/${album.id}`, { key, method: 'PATCH', body: { title: 'Hymns' } })).json as { title: string }).title).toBe('Hymns');
    await coverDone(a!.id);
    expect((await server.call(`/v1/music/albums/${album.id}`, { key, method: 'DELETE' })).status).toBe(200);
    expect((await server.call(`/v1/music/albums/${album.id}`, { key })).status).toBe(404);
    await waitJob(server, key, a!.id);
    await waitJob(server, key, b!.id);
  }, 40_000);

  it('embeds the cover in an M4A download, and keeps a shared cover when one take is deleted', async () => {
    const [a, b] = await make({});
    await waitJob(server, key, a!.id);
    await waitJob(server, key, b!.id);
    const cover = await coverDone(a!.id);
    const m4a = await server.call(`/v1/jobs/${a!.id}/audio?format=m4a`, { key });
    expect(m4a.status).toBe(200);
    expect(m4a.headers['content-type']).toBe('audio/mp4');
    const file = join(server.home, 'song.m4a');
    writeFileSync(file, m4a.raw);
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:stream_disposition=attached_pic:format_tags=title', '-of', 'json', file]).toString();
    const streams = JSON.parse(probe) as { streams: { codec_type: string; disposition: { attached_pic: number } }[]; format: { tags: { title: string } } };
    expect(streams.streams.find((s) => s.codec_type === 'video')?.disposition.attached_pic).toBe(1);
    expect(streams.format.tags.title).toBe('Thunder Road');
    // MP3 and FLAC exports (made by the sound worker in production; real files made with ffmpeg here) get the picture too.
    const song = server.generators.jobs!.get(a!.id)!;
    for (const format of ['mp3', 'flac']) {
      const plain = join(server.home, `plain.${format}`);
      execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', plain]);
      const tagged = await server.generators.api!.covers!.embed(song, plain, format);
      expect(tagged).not.toBe(plain);
      const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:stream_disposition=attached_pic:format_tags=title', '-of', 'json', tagged]).toString()) as typeof streams;
      expect(info.streams.find((s) => s.codec_type === 'video')?.disposition.attached_pic, format).toBe(1);
      expect(Object.values(info.format.tags ?? {})).toContain('Thunder Road');
    }
    // Sounds have no M4A.
    expect((await server.call(`/v1/jobs/${a!.id}/audio?format=aac`, { key })).status).toBe(422);
    // Delete the first take: the second keeps the shared draft.
    expect((await server.call(`/v1/jobs/${a!.id}`, { key, method: 'DELETE' })).status).toBeLessThan(300);
    const left = await versions(b!.id);
    expect(left.current).toBe(cover.current);
    expect((await server.call(`/v1/music/${b!.id}/cover`, { key })).status).toBe(200);
    expect(server.generators.jobs!.get(cover.current)!.params.meta.parent_id).toBe(b!.id);
  }, 40_000);
});

describe('cover prompts from the language model', () => {
  let server: GenServer;
  let llm: Server;
  let key: string;
  let asked: string[] = [];
  let answer = 'A lone pickup truck under a violet storm sky, lightning over wheat fields, grainy film.';
  beforeAll(async () => {
    // A stand-in language model that answers every chat with one picture description.
    llm = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { messages?: { content: string }[] };
        asked.push(body.messages?.[1]?.content ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: answer } }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }));
      });
    });
    await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    server = await startGenServer({
      models: machineModels({ image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png', bytes: 4096 }], duration_s: 0.1, args: ['--valid-media'] }), 'music-ace': fakeModel({ kind: 'music', eligible: [1], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.5, args: ['--valid-media'] }) }),
      llm: { llm: [{ id: 'brain', type: 'external', url, slots: 2, upstream_model: 'fake-model' }], default_llm: 'brain' },
    });
    key = server.createKey({ name: 'llm', scopes: ['sound', 'images', 'llm'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    llm?.close();
  });

  it('turns the title, style and lyrics into the picture prompt; a key without llm gets the template', async () => {
    asked = [];
    const r = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'outlaw country', lyrics: LYRICS, name: 'Thunder Road', variations: 1 } });
    expect(r.status).toBe(202);
    const song = (r.json as { jobs: { id: string; cover: { pending: string } }[] }).jobs[0]!;
    await waitJob(server, key, song.cover.pending);
    const job = server.generators.jobs!.get(song.cover.pending)!;
    expect(job.state).toBe('succeeded');
    expect(job.params.public.prompt_by).toBe('llm');
    // A template draft went first (on the card at once); the model's draft, same seed, replaced it.
    const quick = server.generators.jobs!.get(job.params.meta.cover_refines as string)!;
    expect(quick.params.public).toMatchObject({ prompt_by: 'template', seed: job.params.public.seed });
    const shown = (await server.call(`/v1/music/${song.id}/cover/versions`, { key })).json as { current: string; versions: { id: string }[] };
    expect(shown.current).toBe(job.id);
    expect(shown.versions.map((v) => v.id)).toEqual([quick.id, job.id]);
    expect(String(job.params.public.prompt)).toMatch(/^A lone pickup truck under a violet storm sky.*no text/);
    expect(asked[0]).toContain('Thunder Road');
    expect(asked[0]).toContain('Riding with the thunder');
    // No usable answer: the second draft is dropped and the template's stays.
    answer = 'ok';
    const r3 = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'pop', lyrics: LYRICS, name: 'Quiet', variations: 1 } });
    const s3 = (r3.json as { jobs: { id: string; cover: { pending: string } }[] }).jobs[0]!;
    await waitJob(server, key, s3.cover.pending);
    const quick3 = server.generators.jobs!.get(s3.cover.pending)!.params.meta.cover_refines as string;
    await waitJob(server, key, quick3);
    const left = (await server.call(`/v1/music/${s3.id}/cover/versions`, { key })).json as { current: string; versions: { id: string; prompt_by: string }[] };
    expect(left.versions).toHaveLength(1);
    expect(left.versions[0]!.prompt_by).toBe('template');
    expect(left.current).toBe(left.versions[0]!.id);
    const plain = server.createKey({ name: 'no llm', scopes: ['sound', 'images'] }).key;
    const r2 = await server.call('/v1/music', { key: plain, method: 'POST', body: { prompt: 'pop', name: 'x', variations: 1 } });
    const id2 = (r2.json as { jobs: { cover: { pending: string } }[] }).jobs[0]!.cover.pending;
    expect(server.generators.jobs!.get(id2)!.params.meta.prepare).toBeUndefined();
  }, 30_000);
});
