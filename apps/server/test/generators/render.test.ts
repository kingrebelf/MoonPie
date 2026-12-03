import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RENDER_LIMITS, planRenderFrames, planRenderStrips, renderFrameList } from '@moonpie/shared';
import { Generators } from '../../src/generators/kinds.js';
import { parseSceneInfo, pieceSpec, prepareSpec, resolveRender, stackArgs, videoArgs, type RenderSpec } from '../../src/generators/render.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Render: `POST /v1/renders` and its preparer (generators/render.ts, docs/RENDER.md). The render worker is the dev
 * stand-in (it writes a real 192x192 PNG per piece and a stand-in scene); ffmpeg is real, so the joining of strips,
 * the video and the zip are exercised for real. The specs the server sends are checked against the real worker's
 * schemas.
 */

type AnyJob = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const manifest = JSON.parse(readFileSync(join(REPO, 'workers', 'render', 'manifest.json'), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }>; eligible_gpus_default: number[]; gpus_per_replica: number; max_replicas: number };

describe('render: the plan', () => {
  it('lists the frames of a range by its step', () => {
    expect(renderFrameList({ start: 1, end: 10, step: 3 })).toEqual([1, 4, 7, 10]);
    expect(renderFrameList({ start: 5, end: 5, step: 1 })).toEqual([5]);
  });

  it('splits an animation into runs of frames that cover it once, in order', () => {
    for (const [start, end, step] of [[1, 48, 1], [0, 249, 1], [1, 100, 3], [10, 12, 1], [1, 1, 1]] as const) {
      for (const gpus of [1, 2, 3]) {
        const pieces = planRenderFrames({ start, end, step }, gpus);
        const list = renderFrameList({ start, end, step });
        const covered = pieces.flatMap((piece) => renderFrameList({ start: piece.start, end: piece.end, step: piece.step }));
        expect(covered, `${start}-${end}/${step} on ${gpus}`).toEqual(list);
        pieces.forEach((piece, n) => {
          expect(piece.index).toBe(n);
          expect(piece.count).toBe(renderFrameList(piece).length);
          expect(piece.offset).toBe(pieces.slice(0, n).reduce((sum, p) => sum + p.count, 0));
        });
        // Enough pieces that every GPU stays busy, never more pieces than frames.
        expect(pieces.length).toBeLessThanOrEqual(list.length);
        expect(pieces.length).toBeGreaterThanOrEqual(Math.min(list.length, gpus));
      }
    }
  });

  it('cuts a still into strips that overlap by a few rows and join without a gap', () => {
    for (const height of [16, 100, 720, 1080, 2161]) {
      for (const strips of [1, 2, 3]) {
        const pieces = planRenderStrips(height, strips, RENDER_LIMITS.strip_overlap);
        expect(pieces[0]!.top).toBe(0);
        expect(pieces.at(-1)!.bottom).toBe(height);
        pieces.forEach((piece, n) => {
          if (n > 0) expect(piece.top).toBe(pieces[n - 1]!.bottom);
          expect(piece.render_top).toBeLessThanOrEqual(piece.top);
          expect(piece.render_bottom).toBeGreaterThanOrEqual(piece.bottom);
          // Blender measures the border from the bottom of the picture.
          expect(piece.border_min_y).toBeCloseTo((height - piece.render_bottom) / height, 9);
          expect(piece.border_max_y).toBeCloseTo((height - piece.render_top) / height, 9);
          expect(piece.border_min_y).toBeGreaterThanOrEqual(0);
          expect(piece.border_max_y).toBeLessThanOrEqual(1);
        });
      }
    }
    expect(planRenderStrips(1080, 1, 24)).toEqual([expect.objectContaining({ top: 0, bottom: 1080, border_min_y: 0, border_max_y: 1 })]);
  });
});

describe('render: settings, specs and ffmpeg', () => {
  const spec: RenderSpec = {
    blend: null, script: '/o/render/rnd_x/inputs/scene.py', mode: 'still', format: 'png', frame: null, frames: {}, width: null, height: null, samples: null, fps: null,
    denoise: true, seed: null, transparent: false, gpus: 2, preview: false, device: 'CUDA', sandbox: true, timeout_s: 14400, exclude_gpus: [0], queue_class: 'batch', name: null,
  } as unknown as RenderSpec;

  it('reads scene.json tolerantly', () => {
    expect(parseSceneInfo('{"frame_start":1,"frame_end":"x","width":1280,"camera":false,"engine":"BLENDER_EEVEE_NEXT","extra":1}')).toEqual({ frame_start: 1, width: 1280, camera: false, engine: 'BLENDER_EEVEE_NEXT' });
    expect(parseSceneInfo('not json')).toEqual({});
    expect(parseSceneInfo(null)).toEqual({});
  });

  it('takes the request over the scene over the defaults; a preview is half size at few samples', () => {
    expect(resolveRender({ ...spec, frames: {} }, {})).toMatchObject({ width: 1920, height: 1080, samples: 128, fps: 24, frame: 1, frames: { start: 1, end: 1, step: 1 } });
    expect(resolveRender({ ...spec, frames: {} }, { width: 1280, height: 720, samples: 64, frame_start: 1, frame_end: 48, frame_current: 12, fps: 30 })).toMatchObject({ width: 1280, height: 720, samples: 64, fps: 30, frame: 12, frames: { start: 1, end: 48 } });
    expect(resolveRender({ ...spec, width: 800, samples: 512, frames: { start: 5, end: 9 } }, { width: 1280, height: 720, frame_start: 1, frame_end: 48 })).toMatchObject({ width: 800, height: 720, samples: 512, frames: { start: 5, end: 9 } });
    expect(resolveRender({ ...spec, preview: true, frames: {} }, { width: 1280, height: 720, samples: 512 })).toMatchObject({ width: 640, height: 360, samples: 16 });
  });

  it('the real render worker takes exactly the specs the server sends', () => {
    const resolved = resolveRender({ ...spec, frames: {} }, { width: 1280, height: 720, frame_start: 1, frame_end: 48 });
    expect(validate(manifest.ops.scene!.job_schema, prepareSpec(spec))).toMatchObject({ blend: null, script: spec.script, sandbox: true, timeout_s: 3600 });
    const [strip] = planRenderStrips(720, 2, 24);
    const still = validate(manifest.ops.render!.job_schema, pieceSpec(spec, '/w/scene.blend', resolved, strip!)) as AnyJob;
    expect(still).toMatchObject({ scene: '/w/scene.blend', frames: { start: 1, end: 1, step: 1 }, width: 1280, height: 720, format: 'png', device: 'CUDA' });
    expect(still.border.min_y).toBeGreaterThan(0);
    expect(still.border.max_y).toBe(1);
    const [run] = planRenderFrames({ start: 1, end: 48, step: 1 }, 2);
    const animation = validate(manifest.ops.render!.job_schema, pieceSpec({ ...spec, mode: 'animation', format: 'mp4' }, '/w/scene.blend', resolved, run!)) as AnyJob;
    expect(animation).toMatchObject({ frames: { start: run!.start, end: run!.end, step: 1 }, format: 'png', border: null });
    expect(() => validate(manifest.ops.render!.job_schema, { ...animation, surprise: 1 })).toThrow();
  });

  it('the worker defaults keep GPU 0 out and use one GPU per replica', () => {
    expect(manifest.eligible_gpus_default).not.toContain(0);
    expect(manifest.gpus_per_replica).toBe(1);
    expect(manifest.max_replicas).toBe(3);
  });

  it('builds the ffmpeg joins', () => {
    const strips = planRenderStrips(100, 2, 24);
    const args = stackArgs(['/w/a.png', '/w/b.png'], strips, 160, '/w/out.png');
    expect(args.join(' ')).toContain('vstack=inputs=2');
    expect(args.at(-1)).toBe('/w/out.png');
    expect(videoArgs('/w/frames/%05d.png', 24, '/o/video.mp4').join(' ')).toMatch(/-framerate 24 .*libx264.*yuv420p/);
  });

  it.skipIf(!hasFfmpeg)('joins strips into exactly the picture', () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-render-stack-'));
    try {
      // A gradient picture, cut the way Cycles crops strips (render_top..render_bottom), then joined again.
      const whole = join(dir, 'whole.png');
      expect(spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'gradients=s=160x100:seed=3', '-frames:v', '1', whole]).status).toBe(0);
      const strips = planRenderStrips(100, 3, 24);
      const parts = strips.map((strip) => {
        const out = join(dir, `strip-${strip.index}.png`);
        const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', whole, '-vf', `crop=160:${strip.render_bottom - strip.render_top}:0:${strip.render_top}`, out]);
        expect(run.status, run.stderr.toString()).toBe(0);
        return out;
      });
      const joined = join(dir, 'joined.png');
      const run = spawnSync('ffmpeg', stackArgs(parts, strips, 160, joined));
      expect(run.status, run.stderr.toString()).toBe(0);
      const hash = (file: string): string => spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'md5', '-pix_fmt', 'rgb24', '-']).stdout.toString().trim();
      expect(hash(joined)).toBe(hash(whole));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasFfmpeg)('render: the route and the pipeline', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  const script = 'import bpy\nbpy.ops.object.camera_add()\nbpy.context.scene.camera = bpy.context.object\n';

  beforeAll(async () => {
    // Pieces of one frame each: the stand-in writes one picture per job.
    const render = fakeModel({ kind: 'render', eligible: [3, 2, 1], vram_mb: 12000, files: [{ name: 'scene.blend' }, { name: 'scene.json' }, { name: 'frame-0000001.png' }], duration_s: 0.2, args: ['--valid-media'], extra: { max_replicas: 3, idle_ttl_s: 2 } });
    server = await startGenServer({ models: machineModels({ render }), workerPortBase: 9930 });
    key = server.createKey({ name: 'owner', scopes: ['render'], daily_job_quota: 100 }).key;
    other = server.createKey({ name: 'other', scopes: ['images'] }).key;
  }, 90_000);
  afterAll(async () => {
    await server?.close();
  });

  const post = (body: Record<string, unknown>, who = key) => server.call('/v1/renders', { key: who, method: 'POST', body });
  const hidden = (): AnyJob[] => (server.app.ctx.db.all("SELECT id, params FROM jobs WHERE kind = 'render'") as { id: string; params: string }[]).map((row) => ({ id: row.id, ...JSON.parse(row.params) })).filter((job) => job.meta?.hidden === true);

  it('says what the form needs to know, and only to keys with the render scope', async () => {
    const info = await server.call('/v1/renders', { key });
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({ enabled: true, available: true, max_gpus: 3, default_gpus: 2, gpu0: false, scripts: true, modes: ['still', 'animation'] });
    expect((await server.call('/v1/renders', { key: other })).status).toBe(403);
    const caps = (await server.call('/v1/capabilities', { key })).json as { generators: AnyJob[] };
    expect(caps.generators.find((g) => g.kind === 'render')).toMatchObject({ kind: 'render', gpus: 3 });
  });

  it('refuses a request without a scene, a file that is not a .blend, too many GPUs or frames', async () => {
    expect((await post({})).status).toBe(422);
    const notBlend = await post({ blend: Buffer.from('hello, not a blend file').toString('base64') });
    expect(notBlend.status).toBe(422);
    expect(notBlend.json.error.message).toMatch(/not a Blender file/);
    const zstd = await post({ blend: Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0]).toString('base64') });
    expect(zstd.json.error.message).toMatch(/compressed/);
    expect((await post({ script, gpus: 4 })).status).toBe(422);
    expect((await post({ script, mode: 'animation', frame_start: 1, frame_end: 5000 })).status).toBe(422);
    expect((await post({ script, mode: 'still', format: 'mp4' })).status).toBe(422);
    expect((await post({ script }, other)).status).toBe(403);
    expect(existsSync(join(server.home, 'outputs', 'render')) ? (await server.call('/v1/jobs?kind=render', { key })).json.jobs : []).toEqual([]);
  });

  it('renders a still in strips on several GPUs, never GPU 0, and joins them', async () => {
    const spy = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => unknown }, 'spec');
    const created = await post({ script, width: 192, height: 192, samples: 32, gpus: 2, name: 'Strips' });
    expect(created.status, created.text).toBe(202);
    const job = created.json as AnyJob;
    expect(job.id).toMatch(/^rnd_/);
    expect(JSON.stringify(job)).not.toContain(server.home);
    const done = await waitJob(server, key, job.id, { timeoutMs: 120_000 });
    spy.mockRestore();
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.name).toBe('Strips');
    expect(done.files.map((file: AnyJob) => file.name)).toEqual(['image.png', 'poster.jpg', 'scene.json']);
    expect(done.metadata).toMatchObject({ mode: 'still', format: 'png', width: 192, height: 192, samples: 32, pieces: 2, gpus: 2 });
    expect(done.metadata.gpus_used.length).toBeGreaterThanOrEqual(1);
    expect(done.metadata.gpus_used).not.toContain(0);
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', join(server.home, 'outputs', 'render', job.id, 'image.png')]).stderr.toString();
    expect(probe).toMatch(/192x192/);
    expect(hidden()).toEqual([]);
    expect(existsSync(join(server.home, 'outputs', 'render', job.id, 'work'))).toBe(false);
  });

  it('renders an animation as runs of frames and makes the video and the zip', async () => {
    const created = await post({ script, mode: 'animation', frame_start: 1, frame_end: 3, width: 192, height: 192, gpus: 3, fps: 12 });
    expect(created.status, created.text).toBe(202);
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 120_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.files.map((file: AnyJob) => file.name)).toEqual(['video.mp4', 'frames.zip', 'poster.jpg', 'scene.json']);
    expect(done.metadata).toMatchObject({ mode: 'animation', frames: 3, fps: 12, pieces: 3, gpus: 3 });
    expect(done.metadata.gpus_used).not.toContain(0);
    const dir = join(server.home, 'outputs', 'render', created.json.id);
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', join(dir, 'video.mp4')]).stderr.toString();
    expect(probe).toMatch(/Video: h264/);
    const zip = readFileSync(join(dir, 'frames.zip')).toString('latin1');
    for (const name of ['frame-00001.png', 'frame-00002.png', 'frame-00003.png']) expect(zip).toContain(name);
  });

  it('a preview is one still on one GPU at half size', async () => {
    const created = await post({ script, preview: true, mode: 'animation', width: 384, height: 384, gpus: 3 });
    expect(created.status, created.text).toBe(202);
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 120_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.metadata).toMatchObject({ mode: 'still', width: 192, height: 192, pieces: 1, gpus: 1, preview: true });
  });

  it('turning scripts off asks for a .blend instead', async () => {
    const off = await startGenServer({ models: machineModels({ render: fakeModel({ kind: 'render', eligible: [3], vram_mb: 12000, files: [{ name: 'scene.blend' }], duration_s: 0.1 }) }), generators: { render: { allow_scripts: false } }, workerPortBase: 9960 });
    try {
      const k = off.createKey({ name: 'o', scopes: ['render'] }).key;
      const refused = await off.call('/v1/renders', { key: k, method: 'POST', body: { script } });
      expect(refused.status).toBe(403);
      expect(refused.json.error.message).toMatch(/allow_scripts/);
      expect((await off.call('/v1/renders', { key: k })).json).toMatchObject({ scripts: false, max_gpus: 1 });
    } finally {
      await off.close();
    }
  });
});
