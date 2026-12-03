import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatImportReport, importLegacyOutputs, legacyJobId } from '../../src/generators/import-legacy.js';
import { REPO, png, startGenServer, type GenServer } from './helpers.js';

/**
 * `moonpie-server import-legacy-outputs`: the legacy output libraries (`ai3d/outputs/{images,3d,sound,video}` and
 * the avatar's data) become Moon-Pie jobs and library entries. The fixture below is laid out exactly as the legacy
 * services wrote their files (flux_api.py, studio_api.py, sfx_api.py, video_api.py, avatar_api.py).
 */

const U = (n: number): string => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const json = (file: string, value: unknown): void => writeFileSync(file, JSON.stringify(value));

function legacyTree(): { root: string; avatar: string; base: string } {
  const base = mkdtempSync(join(tmpdir(), 'moonpie-legacy-'));
  const root = join(base, 'outputs');
  const avatar = join(base, 'avatar', 'data');
  for (const dir of ['images/.cache', '3d', 'sound', 'video/inputs']) mkdirSync(join(root, dir), { recursive: true });
  // Images: <uuid>.png + .cache/.<uuid>.json (+ .thumb.jpg). One picture without a record, one record without a picture.
  writeFileSync(join(root, 'images', `${U(1)}.png`), png(64, 64));
  json(join(root, 'images', '.cache', `.${U(1)}.json`), { id: U(1), model: 'black-forest-labs/FLUX.2-klein-4B', created_at: 1794419369.03, prompt: 'a coastal city', width: 1152, height: 768, seed: 11, steps: 6, kind: 'generate', name: 'Poster', favorite: true, parent_id: null, references: 0, reference_ids: [], assigned_gpu: 2, finished_at: 1794419380.5, elapsed_seconds: 11.4, peak_allocated_gib: 15.5 });
  writeFileSync(join(root, 'images', '.cache', `.${U(1)}.thumb.jpg`), Buffer.alloc(40));
  writeFileSync(join(root, 'images', `${U(2)}.png`), png(64, 64));
  json(join(root, 'images', '.cache', `.${U(2)}.json`), { id: U(2), created_at: 1794419400, finished_at: 1794419400, prompt: 'a coastal city', width: 64, height: 64, seed: 11, steps: 6, kind: 'cutout', name: 'Poster (cutout)', favorite: false, parent_id: U(1), has_alpha: true });
  writeFileSync(join(root, 'images', `${U(3)}.png`), png(64, 64));
  json(join(root, 'images', '.cache', `.${U(4)}.json`), { id: U(4), created_at: 1, prompt: 'deleted long ago' });
  writeFileSync(join(root, 'images', 'notes.txt'), 'not an image');
  // 3D: <uuid>.json + .npz, .t2vox.pt, .in0.png, .thumb.jpg, .parts.npz, .pbr-<faces>-<size>-<remesh>.glb.
  json(join(root, '3d', `${U(10)}.json`), { id: U(10), created_at: 1794000000.5, finished_at: 1794000120, status: 'succeeded', error: null, engine: 'trellis2', name: 'Chair', params: { ss_steps: 12 }, seed: 42, inputs: 1, faces: 812345, elapsed_seconds: 118.2, peak_allocated_gib: 17.1, gaussian: false, mode: 'stochastic', resolution: '1536_cascade', smooth_shading: false, assigned_gpu: 1 });
  for (const suffix of ['.npz', '.t2vox.pt', '.in0.png', '.thumb.jpg', '.parts.npz', '.pbr-100000-2048-1.glb', '.pbr-100000-4096-1.glb', '.pbr-100000-2048.lock']) writeFileSync(join(root, '3d', `${U(10)}${suffix}`), Buffer.alloc(100, 7));
  json(join(root, '3d', `${U(11)}.json`), { id: U(11), created_at: 1794000200, finished_at: 1794000210, status: 'failed', error: 'TRELLIS ran out of GPU memory during this request.', engine: 'pixal3d', name: null, params: {}, seed: 1, inputs: 1 });
  writeFileSync(join(root, '3d', `${U(12)}.npz`), Buffer.alloc(10));
  // Sound: <uuid>.json + .wav; a cut refers to its source.
  json(join(root, 'sound', `${U(20)}.json`), { id: U(20), status: 'succeeded', created_at: 1795000000, prompt: 'glass shattering', engine: 'sa3', seconds: 5, seed: 3, steps: 8, cfg_scale: 1, negative_prompt: '', normalize: true, name: 'Glass', window_seconds: null, assigned_gpu: 3, started_at: 1795000001, finished_at: 1795000009, elapsed_seconds: 8, sample_rate: 44100, channels: 2, duration: 5 });
  writeFileSync(join(root, 'sound', `${U(20)}.wav`), Buffer.alloc(300));
  json(join(root, 'sound', `${U(21)}.json`), { id: U(21), status: 'succeeded', stage: 'complete', progress: 1, created_at: 1795000100, finished_at: 1795000100, prompt: 'glass shattering', engine: 'sa3', seed: 3, steps: 8, cfg_scale: 1, negative_prompt: '', normalize: true, sample_rate: 44100, channels: 2, name: 'Glass (cut)', duration: 1.5, seconds: 1.5, clip_of: U(20), clip: { mode: 'keep', start: 0.5, end: 2 } });
  writeFileSync(join(root, 'sound', `${U(21)}.wav`), Buffer.alloc(200));
  json(join(root, 'sound', `${U(22)}.json`), { id: U(22), status: 'running', created_at: 1795000200, prompt: 'never finished', engine: 'moss', seconds: 5 });
  writeFileSync(join(root, 'sound', `${U(23)}.json`), '{ not json');
  // Video: <uuid>.json + .mp4, .poster.jpg, .last.png, inputs/<uuid>/keyframe-0.png.
  mkdirSync(join(root, 'video', 'inputs', U(30)));
  writeFileSync(join(root, 'video', 'inputs', U(30), 'keyframe-0.png'), png(64, 64));
  writeFileSync(join(root, 'video', 'inputs', U(30), 'reference-0-scene.png'), png(64, 64));
  json(join(root, 'video', `${U(30)}.json`), { id: U(30), status: 'succeeded', stage: 'complete', progress: 1, created_at: 1795289982.38, prompt: 'a red paper lantern', negative_prompt: '', mode: 'keyframes+references', width: 832, height: 480, aspect: '16:9', resolution: '480p', num_frames: 33, fps: 16, seconds: 2.06, quality: 'fast', steps: 4, guidance: 1, conditioning_scale: 1, seed: 7, name: 'Lantern', keyframes: { 0: `/old/inputs/${U(30)}/keyframe-0.png` }, references: [{ path: `/old/inputs/${U(30)}/reference-0-scene.png`, role: 'scene' }], model: 'Wan 2.2 VACE-Fun A14B', assigned_gpu: 2, started_at: 1795290097, frames: 33, duration: 2.06, elapsed_seconds: 62.7, peak_vram_mib: 22932, finished_at: 1795290160.44, total_seconds: 178.1 });
  for (const suffix of ['.mp4', '.poster.jpg', '.last.png']) writeFileSync(join(root, 'video', `${U(30)}${suffix}`), Buffer.alloc(500, 3));
  json(join(root, 'video', `${U(31)}.json`), { id: U(31), status: 'failed', stage: 'cancelled', error: 'Cancelled', created_at: 1795290200, finished_at: 1795290210, prompt: 'cancelled one', mode: 'text', width: 832, height: 480, seed: 1, keyframes: {}, references: [] });
  // Avatar: looks/<id>/, voices/<id>.{wav,json}, presets.json, kokoro-voices.json.
  for (const [id, meta] of [['maya', { id: 'maya', name: 'Maya', builtin: true }], ['ben-190f4e', { id: 'ben-190f4e', name: 'Ben', builtin: false }]] as const) {
    mkdirSync(join(avatar, 'looks', id, 'prepared', 'neutral'), { recursive: true });
    json(join(avatar, 'looks', id, 'look.json'), meta);
    writeFileSync(join(avatar, 'looks', id, id === 'maya' ? 'portrait.png' : 'source.jpg'), png(64, 64));
    json(join(avatar, 'looks', id, 'prepared', 'neutral', 'meta.json'), { v: 4, extra_margin: 10, frames: 150, width: 640, height: 640 });
    writeFileSync(join(avatar, 'looks', id, 'prepared', 'neutral', 'idle.mp4'), Buffer.alloc(64));
  }
  mkdirSync(join(avatar, 'voices'), { recursive: true });
  json(join(avatar, 'voices', 'v24f91783.json'), { id: 'v24f91783', name: 'ben' });
  writeFileSync(join(avatar, 'voices', 'v24f91783.wav'), Buffer.alloc(1000));
  json(join(avatar, 'presets.json'), [{ id: 'user-0a1b2c3d', name: 'Mine', builtin: false, settings: { name: 'Me' } }]);
  json(join(avatar, 'kokoro-voices.json'), [{ id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' }]);
  return { root, avatar, base };
}

const snapshot = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (path: string, prefix: string): void => {
    for (const name of readdirSync(path).sort()) {
      const stat = statSync(join(path, name));
      if (stat.isDirectory()) walk(join(path, name), `${prefix}${name}/`);
      else out.push(`${prefix}${name}:${stat.size}:${stat.mtimeMs}`);
    }
  };
  walk(dir, '');
  return out;
};

describe('import-legacy-outputs', () => {
  let server: GenServer;
  let legacy: ReturnType<typeof legacyTree>;
  let key: { key: string; id: string };
  let before: string[];
  beforeAll(async () => {
    server = await startGenServer();
    legacy = legacyTree();
    before = snapshot(legacy.base);
    const created = server.createKey({ name: 'legacy studio' });
    key = { key: created.key, id: created.api_key.id };
  });
  afterAll(async () => {
    await server.close();
    rmSync(legacy.base, { recursive: true, force: true });
  });
  const ctx = (): { db: GenServer['app']['ctx']['db']; paths: { outputs: string } } => ({ db: server.app.ctx.db, paths: server.app.ctx.paths });
  const call = (studio: 'images' | '3d' | 'sound' | 'video', path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key: key.key, port: server.studio[studio], ...options });

  it('--dry-run counts per kind and writes nothing', () => {
    const rows = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n;
    const report = importLegacyOutputs(ctx(), { root: legacy.root, avatarData: legacy.avatar, apply: false, owner: null });
    expect(report.images).toMatchObject({ found: 3, importable: 3, succeeded: 3, failed: 0, imported: 0, files: 3 });
    expect(report['3d']).toMatchObject({ found: 2, importable: 2, succeeded: 1, failed: 1, bakes: 2, imported: 0 });
    expect(report.sound).toMatchObject({ found: 4, importable: 3, succeeded: 2, failed: 1, skipped: { 'unreadable metadata': 1 } });
    expect(report.video).toMatchObject({ found: 2, importable: 2, succeeded: 1, failed: 1, files: 5 });
    expect(report.avatar).toMatchObject({ looks: 2, builtin_looks: 1, prepared_looks: 2, voices: 1, presets: 1, imported: 0 });
    expect(report.notes).toEqual(['images: 1 metadata records have no picture any more (deleted from the library); they are not imported', '3d: 1 meshes have no Studio record (the legacy Studio hid them too); they are not imported']);
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n).toBe(rows);
    expect(existsSync(join(server.app.ctx.paths.outputs, 'images', legacyJobId('images', U(1))))).toBe(false);
    expect(existsSync(join(server.app.ctx.paths.outputs, 'avatar', 'looks', 'maya'))).toBe(false);
    expect(snapshot(legacy.base)).toEqual(before);
    const text = formatImportReport(report);
    expect(text).toMatch(/^Dry run \(nothing was written\)/);
    expect(text).toContain('images  found 3, importable 3 (3 succeeded, 0 failed)');
    expect(text).toContain('3d      found 2, importable 2 (1 succeeded, 1 failed), 2 cached PBR bakes');
    expect(text).toContain('avatar  2 looks (1 built-in, 2 prepared), 1 voices, 1 presets');
    expect(() => importLegacyOutputs(ctx(), { root: legacy.root, avatarData: null, apply: true, owner: null })).toThrow(/an owner/);
  });

  it('--apply registers everything for the owner, with original timestamps and metadata, by hard link; the legacy files are untouched', async () => {
    const report = importLegacyOutputs(ctx(), { root: legacy.root, avatarData: legacy.avatar, apply: true, owner: { keyId: key.id } });
    expect(report.images).toMatchObject({ imported: 3, existing: 0, hardlinked: 3, symlinked: 0 });
    expect(report['3d']).toMatchObject({ imported: 2, bakes: 2 });
    expect(report.sound.imported).toBe(3);
    expect(report.video.imported).toBe(2);
    expect(report.avatar).toMatchObject({ imported: 4, existing: 0 });
    // Nothing of the legacy tree changed: same names, sizes and modification times (hard links add a link, not a copy).
    expect(snapshot(legacy.base)).toEqual(before);
    expect(statSync(join(legacy.root, 'images', `${U(1)}.png`)).nlink).toBe(2);

    // Images: the library of the image studio, newest first, with names, favourites, kinds and parents.
    const images = (await call('images', '/v1/images')).json;
    expect(images.total).toBe(3);
    const poster = images.images.find((image: { name: string }) => image.name === 'Poster');
    expect(poster).toMatchObject({ id: legacyJobId('images', U(1)), status: 'succeeded', prompt: 'a coastal city', width: 1152, height: 768, seed: 11, steps: 6, kind: 'generate', favorite: true, created_at: 1794419369.03, finished_at: 1794419380.5, elapsed_seconds: 11.4, peak_allocated_gib: 15.5, assigned_gpu: 2 });
    expect(images.images.find((image: { kind: string }) => image.kind === 'cutout')).toMatchObject({ parent_id: poster.id, has_alpha: true, name: 'Poster (cutout)' });
    expect(images.images.find((image: { kind: string }) => image.kind === 'legacy')).toMatchObject({ prompt: null, status: 'succeeded' });
    expect((await call('images', '/v1/images?favorites=true')).json.total).toBe(1);
    const picture = await call('images', `/v1/jobs/${poster.id}/result`);
    expect([picture.status, picture.headers['content-type']]).toEqual([200, 'image/png']);
    expect(picture.raw.equals(readFileSync(join(legacy.root, 'images', `${U(1)}.png`)))).toBe(true);
    // An imported picture can be used like any other: as a reference for an edit.
    const edit = await call('images', '/v1/images/generations', { body: { prompt: 'make it night', reference_image_ids: [poster.id] } });
    expect(edit.status, edit.text).toBe(202);

    // 3D: the asset with its mesh, inputs and thumbnail; the failed job with its error; cached bakes are found.
    const assets = (await call('3d', '/v1/jobs')).json;
    expect(assets.total).toBe(2);
    const chair = assets.jobs.find((job: { name: string }) => job.name === 'Chair');
    expect(chair).toMatchObject({ id: legacyJobId('3d', U(10)), status: 'succeeded', engine: 'trellis2', seed: 42, resolution: '1536_cascade', faces: 812345, elapsed_seconds: 118.2, created_at: 1794000000.5, has_thumb: true, has_parts: true, glb_url: `/v1/jobs/${legacyJobId('3d', U(10))}/glb` });
    expect(assets.jobs.find((job: { status: string }) => job.status === 'failed')).toMatchObject({ engine: 'pixal3d', error: 'TRELLIS ran out of GPU memory during this request.' });
    expect((await call('3d', `/v1/jobs/${chair.id}/geometry`)).status).toBe(200);
    expect((await call('3d', `/v1/jobs/${chair.id}/thumb`)).status).toBe(200);
    expect((await call('3d', `/v1/jobs/${chair.id}/input/0`)).status).toBe(200);
    // The PBR bake the Studio asks for first is already there: the preview does not answer "baking".
    const preview = await call('3d', `/v1/jobs/${chair.id}/preview`, { body: { texture: 'pbr', target_faces: 100000, texture_size: 2048 } });
    expect(preview.status, preview.text).toBe(200);
    expect(readdirSync(join(server.app.ctx.paths.outputs, '3d', chair.id)).sort()).toEqual(['in0.png', 'mesh.npz', 'parts.npz', 'thumb.jpg', 'voxels.t2vox.pt']);

    // Sound: generations and cuts (the cut still names its source); a job that never finished is a failure.
    const sounds = (await call('sound', '/v1/jobs')).json;
    expect(sounds.total).toBe(3);
    expect(sounds.jobs.find((job: { name: string }) => job.name === 'Glass')).toMatchObject({ id: legacyJobId('sound', U(20)), engine: 'sa3', seconds: 5, duration: 5, sample_rate: 44100, channels: 2, created_at: 1795000000, status: 'succeeded' });
    expect(sounds.jobs.find((job: { name: string }) => job.name === 'Glass (cut)')).toMatchObject({ clip_of: legacyJobId('sound', U(20)), clip: { mode: 'keep', start: 0.5, end: 2 }, seconds: 1.5 });
    expect(sounds.jobs.find((job: { prompt: string }) => job.prompt === 'never finished')).toMatchObject({ status: 'failed', error: 'The service restarted before this finished' });
    expect((await call('sound', `/v1/jobs/${legacyJobId('sound', U(20))}/audio`)).headers['content-type']).toBe('audio/wav');

    // Video: the clip with poster, last frame and its input pictures; a cancelled job as the legacy API left it.
    const videos = (await call('video', '/v1/jobs')).json;
    expect(videos.total).toBe(2);
    const lantern = videos.jobs.find((job: { name: string }) => job.name === 'Lantern');
    expect(lantern).toMatchObject({ id: legacyJobId('video', U(30)), status: 'succeeded', mode: 'keyframes+references', num_frames: 33, seconds: 2.06, seed: 7, frames: 33, duration: 2.06, elapsed_seconds: 62.7, peak_vram_mib: 22932, created_at: 1795289982.38, finished_at: 1795290160.44 });
    expect(lantern.inputs).toEqual([{ kind: 'keyframe', frame: 0, url: `/v1/jobs/${lantern.id}/inputs/keyframe-0.png` }, { kind: 'scene', url: `/v1/jobs/${lantern.id}/inputs/reference-0-scene.png` }]);
    for (const route of ['video', 'poster', 'last-frame', 'inputs/keyframe-0.png', 'inputs/reference-0-scene.png']) expect((await call('video', `/v1/jobs/${lantern.id}/${route}`)).status, route).toBe(200);
    expect(videos.jobs.find((job: { prompt: string }) => job.prompt === 'cancelled one')).toMatchObject({ status: 'failed', error: 'Cancelled' });

    // Somebody else sees none of it; an admin does. No usage is written, and no generation time is counted twice.
    const stranger = server.createKey({ name: 'stranger' }).key;
    expect((await server.call('/v1/jobs', { key: stranger })).json.total).toBe(0);
    expect(server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM usage_events WHERE request_id LIKE 'img_0000%' OR request_id LIKE 'vid_0000%'")!.n).toBe(0);
    expect(server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE json_extract(params, '$.meta.imported.source') = 'ai3d' AND started_at IS NOT NULL")!.n).toBe(0);

    // The avatar: built-in looks are shared, an uploaded look, the voice and the preset belong to the owner.
    const state = (await server.call('/avatar/api/state', { key: key.key })).json;
    expect(state.looks.map((look: { id: string; builtin: boolean; prepared: boolean }) => [look.id, look.builtin, look.prepared])).toEqual([['maya', true, true], ['ben-190f4e', false, true]]);
    expect((await server.call('/avatar/api/state', { key: stranger })).json.looks.map((look: { id: string }) => look.id)).toEqual(['maya']);
    expect((await server.call('/avatar/api/voices', { key: key.key })).json).toEqual({ kokoro: [{ id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' }], samples: [{ id: 'v24f91783', name: 'ben' }] });
    expect((await server.call('/avatar/api/presets', { key: key.key })).json.presets.at(-1)).toEqual({ id: 'user-0a1b2c3d', name: 'Mine', builtin: false, settings: { name: 'Me' } });
    expect((await server.call('/avatar/api/looks/ben-190f4e/idle', { key: key.key })).status).toBe(200);
  });

  it('can be repeated: what is already there is skipped; deleting an imported job leaves the legacy file alone', async () => {
    const again = importLegacyOutputs(ctx(), { root: legacy.root, avatarData: legacy.avatar, apply: true, owner: { keyId: key.id } });
    expect(again.images).toMatchObject({ found: 3, imported: 0, existing: 3 });
    expect(again['3d']).toMatchObject({ imported: 0, existing: 2 });
    expect(again.sound).toMatchObject({ imported: 0, existing: 3 });
    expect(again.video).toMatchObject({ imported: 0, existing: 2 });
    expect(again.avatar).toMatchObject({ imported: 0, existing: 4 });
    const id = legacyJobId('images', U(3));
    expect((await call('images', `/v1/images/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id, already_deleted: false });
    expect(existsSync(join(server.app.ctx.paths.outputs, 'images', id))).toBe(false);
    expect(statSync(join(legacy.root, 'images', `${U(3)}.png`)).nlink).toBe(1);
    expect(snapshot(legacy.base)).toEqual(before);
    // Symbolic links reference the files in place (the fallback across file systems).
    const other = importLegacyOutputs(ctx(), { root: legacy.root, avatarData: null, apply: true, owner: { keyId: key.id }, link: 'symlink', kinds: ['images'] });
    expect(other.images).toMatchObject({ imported: 1, existing: 2, symlinked: 1, hardlinked: 0 });
    expect((await call('images', `/v1/jobs/${id}/result`)).status).toBe(200);
  });

  it('the CLI: moonpie-server import-legacy-outputs --dry-run | --apply', () => {
    const home = mkdtempSync(join(tmpdir(), 'moonpie-import-cli-'));
    try {
      const cli = (...args: string[]): string => execFileSync(join(REPO, 'node_modules/.bin/vite-node'), [fileURLToPath(new URL('../../src/index.ts', import.meta.url)), 'import-legacy-outputs', '--home', home, '--root', legacy.root, ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      const dry = cli('--dry-run');
      expect(dry).toMatch(/^Dry run \(nothing was written\)/);
      expect(dry).toContain('images  found 3, importable 3');
      expect(dry).toContain('video   found 2, importable 2 (1 succeeded, 1 failed)');
      expect(dry).toContain('avatar  2 looks');
      expect(existsSync(join(home, 'outputs', 'images', legacyJobId('images', U(1))))).toBe(false);
      // Applying needs an owner; exactly one of the two modes must be given.
      expect(() => cli('--apply')).toThrow(/there is no owner account yet/);
      expect(() => cli()).toThrow(/exactly one of --dry-run and --apply/);
      expect(() => cli('--dry-run', '--kinds', 'images,paintings')).toThrow(/unknown kind paintings/);
      expect(cli('--dry-run', '--kinds', 'sound', '--avatar-data', 'none')).not.toContain('avatar');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});
