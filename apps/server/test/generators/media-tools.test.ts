/**
 * `GET /v1/capabilities` and the in-process media provider the server's own agent sessions use: scopes, quotas,
 * ownership and accounting, and the harness media tools end to end against the GPU-free fake workers.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaTools, LocalEnvironment, MediaError, type CapabilitiesResponse, type MediaResultMeta, type Tool, type ToolContext } from '@moonpie/harness';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../src/auth/principal.js';
import { InProcessMediaProvider, serverMediaTools } from '../../src/agents/media.js';
import { fakeModel, machineModels, pictureModels, startGenServer, waitJob, type GenServer } from './helpers.js';

describe('media tools on the server', () => {
  let server: GenServer;
  const principalOf = (keyId: string): Principal => ({ kind: 'key', key: server.app.ctx.keys.get(keyId)! });

  beforeAll(async () => {
    const models = pictureModels() as Record<string, unknown>;
    delete models.avatar;
    server = await startGenServer({ workerPortBase: 9660, models });
  });
  afterAll(async () => {
    await server?.close();
  });

  describe('GET /v1/capabilities', () => {
    it('lists the installed generators with schemas, limits and state, marking what the key may not use', async () => {
      const { key } = server.createKey({ name: 'img-only', scopes: ['images'] });
      const res = await server.call('/v1/capabilities', { key });
      expect(res.status, res.text).toBe(200);
      const caps = res.json as CapabilitiesResponse;
      expect(caps.object).toBe('capabilities');
      expect(caps.scopes).toEqual(['images']);
      // `decisions` (OpenJev, settings.decisions) is listed while enabled, which it is by default.
      expect(caps.generators.map((g) => g.kind)).toEqual(['image', 'cutout', '3d', 'sound', 'video', 'voice', 'decisions']);
      const byKind = Object.fromEntries(caps.generators.map((g) => [g.kind, g]));
      expect(byKind.image).toMatchObject({ allowed: true, scope: 'images', state: 'cold', defaults: { width: 1024, steps: 4 }, limits: { max_references: 4 } });
      expect(byKind['3d']).toMatchObject({ allowed: false, scope: '3d' });
      expect(byKind['3d']!.limits.export_formats).toContain('obj');
      expect(byKind.sound!.engines!.map((e) => e.id)).toEqual(['moss', 'sa3']);
      // Each sound engine reports its own length cap; the request limit is the longest of them.
      expect(byKind.sound!.engines!.map((e) => e.limits?.['max_seconds'])).toEqual([30, 47]);
      expect(byKind.sound!.limits.seconds).toEqual([0.5, 47]);
      expect(byKind.video).toMatchObject({ gpus: 2, state: 'cold' });
      expect(byKind.video!.detail).toMatch(/loads on first use on 2 GPUs, ~4 min/);
      expect(byKind.image!.wait_s).toBeGreaterThan(0);
      // Also on the public API listener.
      expect((await server.call('/v1/capabilities', { key, port: server.publicPort })).status).toBe(200);
    });

    it('needs a credential with a generator scope', async () => {
      const { key } = server.createKey({ name: 'llm-only', scopes: ['llm'] });
      expect((await server.call('/v1/capabilities', { key })).status).toBe(403);
      expect((await server.call('/v1/capabilities')).status).toBe(401);
    });

    it('reports a model as ready once it is loaded', async () => {
      const { key } = server.createKey({ name: 'warm', scopes: ['images'] });
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'warm up' } });
      expect(await waitJob(server, key, created.json.id as string, { timeoutMs: 40000 })).toMatchObject({ state: 'succeeded' });
      const caps = (await server.call('/v1/capabilities', { key })).json as CapabilitiesResponse;
      expect(caps.generators.find((g) => g.kind === 'image')).toMatchObject({ state: 'ready', wait_s: 0 });
    });
  });

  describe('in-process provider', () => {
    it('creates jobs as the owner: scopes, ownership and accounting', async () => {
      const mine = server.createKey({ name: 'owner', scopes: ['images', 'agents'] });
      const other = server.createKey({ name: 'other', scopes: ['images'] });
      const provider = new InProcessMediaProvider(server.generators, () => principalOf(mine.api_key.id));
      const [job] = await provider.create('image', { prompt: 'a moon pie' });
      expect(job!.id).toMatch(/^img_/);
      const done = await provider.follow(job!.id, () => undefined, new AbortController().signal);
      expect(done.state).toBe('succeeded');
      expect(server.generators.jobs!.get(job!.id)!.keyId).toBe(mine.api_key.id);
      // Another key cannot see it, over HTTP or in process.
      expect((await server.call(`/v1/jobs/${job!.id}`, { key: other.key })).status).toBe(404);
      await expect(new InProcessMediaProvider(server.generators, () => principalOf(other.api_key.id)).job(job!.id)).rejects.toMatchObject({ status: 404 });
      // No 3d / sound scope: refused before anything is queued.
      await expect(provider.create('3d', { image_base64: 'x' })).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
      await expect(provider.create('sound', { prompt: 'boom' })).rejects.toBeInstanceOf(MediaError);
      expect((await provider.file(job!.id, 'result')).mime).toBe('image/png');
    });

    it('applies the daily job quota of the owner key', async () => {
      const limited = server.createKey({ name: 'quota', scopes: ['images'], daily_job_quota: 1 });
      const provider = new InProcessMediaProvider(server.generators, () => principalOf(limited.api_key.id));
      await provider.create('image', { prompt: 'one' });
      await expect(provider.create('image', { prompt: 'two' })).rejects.toMatchObject({ status: 429, code: 'quota_exceeded' });
    });

    it('cancels the job when the follower aborts', async () => {
      const k = server.createKey({ name: 'cancel', scopes: ['video'] });
      const provider = new InProcessMediaProvider(server.generators, () => principalOf(k.api_key.id));
      const [job] = await provider.create('video', { prompt: 'a long clip' });
      const ac = new AbortController();
      const following = provider.follow(job!.id, () => undefined, ac.signal);
      ac.abort();
      await expect(following).rejects.toMatchObject({ name: 'AbortError' });
      await provider.cancel(job!.id);
      expect(['cancelled', 'succeeded']).toContain((await waitJob(server, k.key, job!.id, { timeoutMs: 40000 })).state);
    });

    it('offers no tools to a key without generator scopes', () => {
      const k = server.createKey({ name: 'agents-only', scopes: ['agents', 'projects'] });
      expect(serverMediaTools(server.generators, () => principalOf(k.api_key.id))).toEqual([]);
    });
  });

  describe('harness media tools through the in-process provider', () => {
    let dir: string;
    let env: LocalEnvironment;
    let tools: Tool[];
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'mp-media-ws-'));
      env = new LocalEnvironment({ cwd: dir });
      const k = server.createKey({ name: 'studio', scopes: ['images', '3d', 'sound', 'voice', 'agents'] });
      tools = serverMediaTools(server.generators, () => principalOf(k.api_key.id));
    });
    afterAll(async () => {
      await env.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    const ctx = (): ToolContext => ({ env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() });
    const run = async (name: string, args: Record<string, unknown>): Promise<MediaResultMeta> => {
      const tool = tools.find((t) => t.name === name)!;
      const result = await tool.execute(tool.schema!.parse(args), ctx());
      expect(result.isError, result.content).toBeFalsy();
      return result.meta!.media as MediaResultMeta;
    };

    it('only the scoped kinds are offered', () => {
      expect(tools.map((t) => t.name)).toEqual(['list_media_capabilities', 'generate_image', 'edit_image', 'remove_background', 'image_to_3d', 'generate_sound', 'generate_speech', 'list_voices']);
    });

    it('image -> cut-out -> 3D -> sound lands in the project workspace', async () => {
      const image = await run('generate_image', { prompt: 'a moon pie, centred', name: 'moon pie' });
      expect(image.files[0]!.path).toBe('media/image/moon-pie.png');
      const cut = await run('remove_background', { image: image.files[0]!.path });
      expect(cut.files[0]!.path).toBe('media/cutout/moon-pie-cutout.png');
      const model = await run('image_to_3d', { image: cut.files[0]!.path, quality: 'fast' });
      expect(model.files[0]).toMatchObject({ path: 'media/3d/moon-pie.glb', role: 'glb' });
      const sound = await run('generate_sound', { prompt: 'crunchy bite', seconds: 1, name: 'crunchy bite' });
      expect(sound.files[0]!.path).toBe('media/sound/crunchy-bite.wav');
      for (const meta of [image, cut, model, sound]) expect(existsSync(join(dir, meta.files[0]!.path))).toBe(true);
      expect(readFileSync(join(dir, 'media/image/moon-pie.png')).subarray(1, 4).toString()).toBe('PNG');
    }, 120_000);
  });

  describe('generate_music (songs) through the in-process provider', () => {
    let songs: GenServer;
    let dir: string;
    let env: LocalEnvironment;
    let tools: Tool[];
    let principal: () => Principal;
    beforeAll(async () => {
      const song = (eligible: number[]) => fakeModel({ kind: 'music', eligible, vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
      songs = await startGenServer({ workerPortBase: 9740, models: machineModels({ 'music-ace': song([1, 2]), 'music-levo': song([2, 1]), sound: fakeModel({ kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vram_mb: 15500, files: [{ name: 'audio.wav', bytes: 9600 }], args: ['--valid-media'] }) }) });
      const k = songs.createKey({ name: 'songwriter', scopes: ['sound', 'agents'] });
      principal = () => ({ kind: 'key', key: songs.app.ctx.keys.get(k.api_key.id)! });
      dir = mkdtempSync(join(tmpdir(), 'mp-music-ws-'));
      env = new LocalEnvironment({ cwd: dir });
      tools = serverMediaTools(songs.generators, principal);
    }, 60_000);
    afterAll(async () => {
      await env?.dispose();
      if (dir) rmSync(dir, { recursive: true, force: true });
      await songs?.close();
    });
    const ctx = (): ToolContext => ({ env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() });
    const call = async (args: Record<string, unknown>) => {
      const tool = tools.find((t) => t.name === 'generate_music')!;
      return tool.execute(tool.schema!.parse(args), ctx());
    };

    it('capabilities list music with both engines and what their licences allow', async () => {
      const { key } = songs.createKey({ name: 'caps', scopes: ['sound'] });
      const caps = (await songs.call('/v1/capabilities', { key })).json as CapabilitiesResponse;
      const kinds = caps.generators.map((g) => g.kind);
      // The stable order: music right after sound.
      expect(kinds.indexOf('music')).toBe(kinds.indexOf('sound') + 1);
      const music = caps.generators.find((g) => g.kind === 'music')!;
      expect(music).toMatchObject({ scope: 'sound', allowed: true, model: 'music-ace', defaults: { engine: 'ace' }, limits: { seconds: [10, 600], formats: ['wav', 'flac', 'mp3', 'ogg'] } });
      expect(music.engines!.map((e) => [e.id, e.commercial_use, e.limits?.max_seconds])).toEqual([['ace', true, 600], ['levo', false, 270]]);
      expect(music.engines![1]!.license_note).toMatch(/Personal, research and education use only/);
      // A key without the sound scope sees it, not allowed.
      const pics = songs.createKey({ name: 'pics', scopes: ['images'] });
      const denied = (await songs.call('/v1/capabilities', { key: pics.key })).json as CapabilitiesResponse;
      expect(denied.generators.find((g) => g.kind === 'music')).toMatchObject({ allowed: false, scope: 'sound' });
    });

    it('is offered next to generate_sound, with the engine choice and licences in its description', () => {
      const names = tools.map((t) => t.name);
      expect(names).not.toContain('generate_image');
      expect(names.indexOf('generate_music')).toBe(names.indexOf('generate_sound') + 1);
      const tool = tools.find((t) => t.name === 'generate_music')!;
      expect(tool.description).toMatch(/ace: ACE-Step 1\.5 XL, up to 600 s, commercial use OK/);
      expect(tool.description).toMatch(/levo: LeVo 2, up to 270 s, NON-COMMERCIAL/);
    });

    it('makes a song with ACE-Step by default, saves it in the workspace and says it may be used commercially', async () => {
      const result = await call({ prompt: 'upbeat indie pop, female vocal', lyrics: '[Verse]\nMoon pie in the sky\n[Chorus]\nOh my', name: 'Moon Pie Song' });
      expect(result.isError, result.content).toBeFalsy();
      const meta = result.meta!.media as MediaResultMeta;
      expect(meta).toMatchObject({ kind: 'music', tool: 'generate_music', settings: { engine: 'ace', vocal: 'auto', variations: 1, format: 'wav' }, license: { engine: 'ace', commercial_use: true, name: 'MIT' } });
      expect(meta.job_ids).toHaveLength(1);
      expect(meta.job_ids[0]).toMatch(/^mus_/);
      expect(meta.files[0]).toMatchObject({ path: 'media/music/moon-pie-song.wav', role: 'main', mime: 'audio/wav' });
      expect(readFileSync(join(dir, meta.files[0]!.path)).subarray(0, 4).toString()).toBe('RIFF');
      expect(result.content).toMatch(/Licence \(ACE-Step 1\.5 XL\): MIT licence\. Songs you make may be used commercially\./);
      // The job is the owner's and carries the licence in its parameters.
      const record = songs.generators.jobs!.get(meta.job_ids[0]!)!;
      expect(record.model).toBe('music-ace');
      expect(record.params.public).toMatchObject({ engine: 'ace', commercial_use: true, lyrics: '[Verse]\nMoon pie in the sky\n[Chorus]\nOh my' });
    }, 60_000);

    it('LeVo 2 songs say they are personal/research/education use only; takes and mp3 export work', async () => {
      const result = await call({ engine: 'levo', prompt: 'piano ballad', lyrics: '[Verse]\nla la', variations: 2, seconds: 60, format: 'mp3', seed: 7 });
      expect(result.isError, result.content).toBeFalsy();
      const meta = result.meta!.media as MediaResultMeta;
      expect(meta.license).toMatchObject({ engine: 'levo', commercial_use: false });
      expect(meta.license!.note).toMatch(/Personal, research and education use only/);
      expect(result.content).toMatch(/NOT for commercial use\. Personal, research and education use only/);
      expect(meta.files.map((f) => f.path)).toEqual(['media/music/piano-ballad.mp3', 'media/music/piano-ballad-2.mp3']);
      const seeds = meta.job_ids.map((id) => songs.generators.jobs!.get(id)!.params.public.seed);
      expect(seeds).toEqual([7, 8]);
      expect(meta.job_ids.map((id) => songs.generators.jobs!.get(id)!.model)).toEqual(['music-levo', 'music-levo']);
    }, 90_000);

    it('a finished song can be the style reference of the next one', async () => {
      const first = (await call({ prompt: 'lo-fi beat', instrumental: true })).meta!.media as MediaResultMeta;
      expect(first.settings).toMatchObject({ instrumental: true });
      const next = await call({ prompt: 'lo-fi beat with vocals', lyrics: '[Verse]\nhey', reference: first.job_ids[0] });
      expect(next.isError, next.content).toBeFalsy();
      const id = (next.meta!.media as MediaResultMeta).job_ids[0]!;
      expect(songs.generators.jobs!.get(id)!.params.public).toMatchObject({ reference: first.job_ids[0] });
    }, 60_000);

    it('refuses what the engines cannot do before anything is queued', async () => {
      const submit = vi.spyOn(songs.generators.jobs!, 'submit');
      const noLyrics = await call({ engine: 'levo', prompt: 'ballad' });
      expect(noLyrics).toMatchObject({ isError: true });
      expect(noLyrics.content).toMatch(/LeVo 2 only sings lyrics/);
      expect(await call({ engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', seconds: 400 })).toMatchObject({ isError: true, content: expect.stringMatching(/at most 270 s/) });
      expect(await call({})).toMatchObject({ isError: true, content: expect.stringMatching(/style \(prompt\) or write some lyrics/) });
      expect(submit).not.toHaveBeenCalled();
      submit.mockRestore();
    });

    it('a key without the sound scope gets no music tool, and the provider refuses it', async () => {
      const k = songs.createKey({ name: 'no-sound', scopes: ['images', 'agents'] });
      const p = () => ({ kind: 'key' as const, key: songs.app.ctx.keys.get(k.api_key.id)! });
      expect(serverMediaTools(songs.generators, p).map((t) => t.name)).not.toContain('generate_music');
      await expect(new InProcessMediaProvider(songs.generators, p).create('music', { prompt: 'pop' })).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
    });
  });
});
