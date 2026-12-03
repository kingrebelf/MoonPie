/**
 * Agents get the music and voice features: the in-process media provider lists the owner's voice library and sings
 * the owner's songs again in the owner's cloned voices (`POST /v1/music/voice`), with the route's checks. Runs on the
 * GPU-free fake workers.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalEnvironment, type MediaResultMeta, type Tool, type ToolContext } from '@moonpie/harness';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Principal } from '../../src/auth/principal.js';
import { InProcessMediaProvider, serverMediaTools } from '../../src/agents/media.js';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from '../generators/helpers.js';

describe('agent media tools: voices and singing', () => {
  let server: GenServer;
  let dir: string;
  let env: LocalEnvironment;
  let tools: Tool[];
  let principal: () => Principal;
  let other: () => Principal;
  let key: string;

  beforeAll(async () => {
    const song = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    const swapper = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({ workerPortBase: 9920, models: machineModels({ 'music-ace': song, 'music-voice': swapper }) });
    const mine = server.createKey({ name: 'singer', scopes: ['sound', 'voice', 'agents'] });
    const theirs = server.createKey({ name: 'neighbour', scopes: ['sound', 'voice', 'agents'] });
    key = mine.key;
    principal = () => ({ kind: 'key', key: server.app.ctx.keys.get(mine.api_key.id)! });
    other = () => ({ kind: 'key', key: server.app.ctx.keys.get(theirs.api_key.id)! });
    // The owner's clone, the neighbour's clone, and the owner's blend.
    const voices = join(server.app.ctx.paths.outputs, 'avatar', 'voices');
    mkdirSync(voices, { recursive: true });
    writeFileSync(join(voices, 'v0000aaaa.json'), JSON.stringify({ id: 'v0000aaaa', name: 'Grandad', type: 'clone', owner: `key:${mine.api_key.id}` }));
    writeFileSync(join(voices, 'v0000aaaa.wav'), Buffer.alloc(4000));
    writeFileSync(join(voices, 'v0000bbbb.json'), JSON.stringify({ id: 'v0000bbbb', name: 'Neighbour', type: 'clone', owner: `key:${theirs.api_key.id}` }));
    writeFileSync(join(voices, 'v0000bbbb.wav'), Buffer.alloc(4000));
    writeFileSync(join(voices, 'b0000cccc.json'), JSON.stringify({ id: 'b0000cccc', name: 'Mix', type: 'blend', owner: `key:${mine.api_key.id}`, mix: [{ voice: 'af_heart', weight: 1 }] }));
    dir = mkdtempSync(join(tmpdir(), 'mp-voices-ws-'));
    env = new LocalEnvironment({ cwd: dir });
    tools = serverMediaTools(server.generators, principal);
  }, 60_000);
  afterAll(async () => {
    await env?.dispose();
    if (dir) rmSync(dir, { recursive: true, force: true });
    await server?.close();
  });

  const ctx = (): ToolContext => ({ env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() });
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name)!;
    return tool.execute(tool.schema!.parse(args), ctx());
  };

  it('offers list_voices and voice_swap, and singer_voice on generate_music', () => {
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['generate_music', 'voice_swap', 'generate_speech', 'list_voices']));
    // A key without the voice scope gets no voice listing.
    const noVoice = server.createKey({ name: 'songs-only', scopes: ['sound', 'agents'] });
    const without = serverMediaTools(server.generators, () => ({ kind: 'key', key: server.app.ctx.keys.get(noVoice.api_key.id)! })).map((t) => t.name);
    expect(without).not.toContain('list_voices');
    expect(without).toContain('voice_swap');
  });

  it('lists only the owner\'s own library voices', async () => {
    const r = await call('list_voices', { show: 'library' });
    expect(r.isError, r.content).toBeFalsy();
    expect(r.content).toMatch(/v0000aaaa "Grandad"/);
    expect(r.content).toMatch(/b0000cccc "Mix"/);
    expect(r.content).not.toMatch(/Neighbour|v0000bbbb/);
    const listing = await new InProcessMediaProvider(server.generators, principal).voices();
    expect(listing.library?.map((v) => v.id).sort()).toEqual(['b0000cccc', 'v0000aaaa']);
  });

  it('generate_music with singer_voice saves the song and the song sung in the voice', async () => {
    const r = await call('generate_music', { prompt: 'folk', lyrics: '[Verse]\nla la', name: 'Lullaby', singer_voice: 'Grandad', voice_quality: 'fast' });
    expect(r.isError, r.content).toBeFalsy();
    const meta = (r.meta as { media: MediaResultMeta }).media;
    expect(meta.files.map((f) => f.path)).toEqual(['media/music/lullaby-grandad.wav', 'media/music/lullaby.wav']);
    for (const f of meta.files) expect(existsSync(join(dir, f.path))).toBe(true);
    const sung = await waitJob(server, key, meta.files[0]!.job_id!);
    expect(sung).toMatchObject({ state: 'succeeded', parent_id: meta.files[1]!.job_id, params: { engine: 'voice', singer_voice: 'v0000aaaa', quality: 'fast', commercial_use: true } });
  }, 60_000);

  it('voice_swap sings a finished song; another user\'s voice or song is refused', async () => {
    const song = await call('generate_music', { prompt: 'pop', lyrics: '[Verse]\nla', name: 'Pop' });
    const songId = (song.meta as { media: MediaResultMeta }).media.job_ids[0]!;
    const r = await call('voice_swap', { song: songId, voice: 'v0000aaaa', pitch: -12 });
    expect(r.isError, r.content).toBeFalsy();
    const meta = (r.meta as { media: MediaResultMeta }).media;
    expect(meta).toMatchObject({ kind: 'music', tool: 'voice_swap', license: { commercial_use: true } });
    // Somebody else's voice, by id: not in this library.
    expect(await call('voice_swap', { song: songId, voice: 'v0000bbbb' })).toMatchObject({ isError: true, content: expect.stringMatching(/no voice v0000bbbb in your voice library/) });
    // A blend cannot sing.
    expect(await call('voice_swap', { song: songId, voice: 'Mix' })).toMatchObject({ isError: true, content: expect.stringMatching(/blend/) });
    // The neighbour cannot sing the owner's song, even in their own voice.
    const theirs = new InProcessMediaProvider(server.generators, other);
    await expect(theirs.musicVoice({ job_id: songId, voice: 'v0000bbbb' })).rejects.toMatchObject({ status: 404 });
  }, 60_000);
});
