import { describe, expect, it } from 'vitest';
import { animatedSvg, makeGlb, svgArt, svgDataUrl, synthWav } from '../../src/api/mock/media';
import { Router } from '../../src/api/mock/router';
import { registerJobs } from '../../src/api/mock/routes-jobs';
import { World } from '../../src/api/mock/world';
import type { JobCreated, JobList, JobView } from '../../src/api/types';

interface Gltf {
  asset: { version: string };
  buffers: { byteLength: number }[];
  bufferViews: { byteOffset: number; byteLength: number }[];
  accessors: { bufferView: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] }[];
  meshes: { primitives: { attributes: Record<string, number>; indices: number }[] }[];
}

describe('makeGlb', () => {
  for (const seed of [1, 2, 3, 7, 42, 1234567]) {
    it(`writes a consistent binary glTF (seed ${seed})`, () => {
      const { bytes, vertices, faces } = makeGlb(seed);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(dv.getUint32(0, true)).toBe(0x46546c67);
      expect(dv.getUint32(4, true)).toBe(2);
      expect(dv.getUint32(8, true)).toBe(bytes.byteLength);
      const jsonLen = dv.getUint32(12, true);
      expect(dv.getUint32(16, true)).toBe(0x4e4f534a);
      expect(jsonLen % 4).toBe(0);
      const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))) as Gltf;
      expect(gltf.asset.version).toBe('2.0');
      const binOff = 20 + jsonLen;
      const binLen = dv.getUint32(binOff, true);
      expect(dv.getUint32(binOff + 4, true)).toBe(0x004e4942);
      expect(binLen % 4).toBe(0);
      expect(binOff + 8 + binLen).toBe(bytes.byteLength);
      expect(gltf.buffers[0]?.byteLength).toBe(binLen);

      const prim = gltf.meshes[0]?.primitives[0];
      expect(prim).toBeDefined();
      const size: Record<string, number> = { SCALAR: 1, VEC3: 3, VEC4: 4 };
      const width: Record<number, number> = { 5121: 1, 5123: 2, 5126: 4 };
      for (const acc of gltf.accessors) {
        const view = gltf.bufferViews[acc.bufferView];
        expect(view).toBeDefined();
        expect(acc.count * (size[acc.type] ?? 0) * (width[acc.componentType] ?? 0)).toBe(view?.byteLength);
        expect((view?.byteOffset ?? 0) + (view?.byteLength ?? 0)).toBeLessThanOrEqual(binLen);
        expect((view?.byteOffset ?? 1) % (width[acc.componentType] ?? 1)).toBe(0);
      }
      const posAcc = gltf.accessors[prim?.attributes['POSITION'] ?? -1];
      const idxAcc = gltf.accessors[prim?.indices ?? -1];
      expect(posAcc?.count).toBe(vertices);
      expect(posAcc?.min).toHaveLength(3);
      expect(posAcc?.max).toHaveLength(3);
      expect(gltf.accessors[prim?.attributes['NORMAL'] ?? -1]?.count).toBe(vertices);
      expect(gltf.accessors[prim?.attributes['COLOR_0'] ?? -1]?.count).toBe(vertices);
      expect(idxAcc?.count).toBe(faces * 3);
      expect(vertices).toBeLessThan(65535);

      const idxView = gltf.bufferViews[idxAcc?.bufferView ?? -1];
      const base = binOff + 8 + (idxView?.byteOffset ?? 0);
      let maxIndex = 0;
      for (let i = 0; i < (idxAcc?.count ?? 0); i++) maxIndex = Math.max(maxIndex, dv.getUint16(base + i * 2, true));
      expect(maxIndex).toBe(vertices - 1);

      // Positions lie inside the declared bounds and are finite.
      const posView = gltf.bufferViews[posAcc?.bufferView ?? -1];
      const pBase = binOff + 8 + (posView?.byteOffset ?? 0);
      for (let i = 0; i < vertices * 3; i++) {
        const v = dv.getFloat32(pBase + i * 4, true);
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(posAcc?.min?.[i % 3] ?? Infinity);
        expect(v).toBeLessThanOrEqual(posAcc?.max?.[i % 3] ?? -Infinity);
      }
    });
  }

  it('is deterministic', () => {
    expect(makeGlb(9).bytes).toEqual(makeGlb(9).bytes);
  });
});

describe('synthWav', () => {
  for (const kind of ['sfx', 'speech'] as const) {
    it(`writes a valid ${kind} WAV with peaks`, () => {
      const w = synthWav(5, 1.5, kind);
      const dv = new DataView(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength);
      const tag = (o: number): string => String.fromCharCode(...w.bytes.subarray(o, o + 4));
      expect(tag(0)).toBe('RIFF');
      expect(tag(8)).toBe('WAVE');
      expect(tag(12)).toBe('fmt ');
      expect(tag(36)).toBe('data');
      expect(dv.getUint32(4, true)).toBe(w.bytes.byteLength - 8);
      expect(dv.getUint32(40, true)).toBe(w.bytes.byteLength - 44);
      expect(dv.getUint16(20, true)).toBe(1);
      expect(dv.getUint16(22, true)).toBe(1);
      expect(dv.getUint32(24, true)).toBe(w.sample_rate);
      expect(dv.getUint32(28, true)).toBe(w.sample_rate * 2);
      expect(dv.getUint16(34, true)).toBe(16);
      expect(w.duration_s).toBeCloseTo(1.5, 1);
      expect(w.peaks).toHaveLength(96);
      for (const p of w.peaks) {
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(1);
      }
      expect(Math.max(...w.peaks)).toBeGreaterThan(0.3);
    });
  }

  it('caps the length at 30 s', () => {
    expect(synthWav(1, 500, 'sfx', 8000).duration_s).toBe(30);
  });
});

describe('svg art', () => {
  it('is deterministic, small and well-formed for every style', () => {
    for (let seed = 0; seed < 12; seed++) {
      const a = svgArt('a quiet harbour', seed, 1024, 768);
      expect(a).toBe(svgArt('a quiet harbour', seed, 1024, 768));
      expect(a.startsWith('<svg')).toBe(true);
      expect(a.endsWith('</svg>')).toBe(true);
      expect(a.length).toBeLessThan(6500);
      expect(a).not.toContain('NaN');
    }
    expect(svgArt('x', 1, 512, 512)).not.toBe(svgArt('x', 2, 512, 512));
    expect(svgArt('x', 1, 512, 512, { transparent: true })).not.toContain('<rect');
    expect(svgDataUrl('<svg/>')).toBe('data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E');
    const anim = animatedSvg('fox in snow', 3, 832, 480, 5);
    expect(anim).toContain('<animate');
    expect(anim.length).toBeLessThan(6500);
  });
});

describe('mock job routes', () => {
  const setup = (empty = true): { router: Router; world: World } => {
    const router = new Router();
    const world = new World({ seed: 1, now: Date.UTC(2026, 10, 23, 12), warmup: 0 });
    registerJobs(router, world, { loggedOut: false, setup: false, role: 'owner', offline: false, empty });
    return { router, world };
  };
  const call = async <T>(router: Router, method: string, path: string, body?: unknown): Promise<{ status: number; data: T; res: Response }> => {
    const res = await router.handle(method, new URL(`http://x${path}`), new Headers(), body === undefined ? null : JSON.stringify(body), null);
    const clone = res.clone();
    const type = res.headers.get('Content-Type') ?? '';
    return { status: res.status, data: (type.includes('json') ? await res.json() : null) as T, res: clone };
  };

  it('runs an image job to a viewable result', async () => {
    const { router, world } = setup();
    const made = await call<JobCreated>(router, 'POST', '/v1/images/generations', { prompt: 'a red kite over the sea', width: 768, height: 512, variations: 2, seed: 11 });
    expect(made.status).toBe(202);
    expect(made.data.jobs).toHaveLength(2);
    const first = made.data.jobs[0] as JobView;
    expect(first.id.startsWith('img_')).toBe(true);
    expect(first.state).toBe('queued');

    let job = first;
    const seen = new Set<string>();
    for (let i = 0; i < 400 && job.state !== 'succeeded'; i++) {
      world.tick(1);
      job = (await call<JobView>(router, 'GET', `/v1/jobs/${first.id}`)).data;
      seen.add(job.state);
      expect(job.progress).toBeGreaterThanOrEqual(0);
      expect(job.progress).toBeLessThanOrEqual(1);
    }
    expect(job.state).toBe('succeeded');
    expect(seen.has('running')).toBe(true);
    expect(job.metadata).toMatchObject({ mock: true, width: 768, height: 512, seed: 11 });
    expect(job.result_url).toBe(`/v1/jobs/${first.id}/result`);
    expect(job.thumb_url).toBe(`/v1/images/${first.id}/thumb`);
    expect(job.finished_at).not.toBeNull();
    // Times are epoch seconds, like the real server's.
    expect(job.created_at).toBeLessThan(2_000_000_000);

    const file = await call<null>(router, 'GET', `/v1/jobs/${first.id}/result`);
    expect(file.res.headers.get('Content-Type')).toContain('image/svg+xml');
    expect((await file.res.text()).startsWith('<svg')).toBe(true);

    const list = await call<JobList>(router, 'GET', '/v1/jobs?kind=image');
    expect(list.data.total).toBe(2);
    expect((await call<null>(router, 'DELETE', `/v1/jobs/${first.id}`)).status).toBe(200);
    expect((await call<null>(router, 'GET', `/v1/jobs/${first.id}`)).status).toBe(404);
  });

  it('validates input and can cancel', async () => {
    const { router } = setup();
    expect((await call<null>(router, 'POST', '/v1/images/generations', {})).status).toBe(422);
    expect((await call<null>(router, 'POST', '/v1/sounds', { prompt: 'rain', seconds: 99 })).status).toBe(422);
    expect((await call<null>(router, 'POST', '/v1/assets', {})).status).toBe(422);
    const made = await call<JobCreated>(router, 'POST', '/v1/videos', { prompt: 'a slow river' });
    const id = (made.data.jobs[0] as JobView).id;
    expect(id.startsWith('vid_')).toBe(true);
    expect((await call<null>(router, 'GET', `/v1/jobs/${id}/video`)).status).toBe(409);
    const cancelled = await call<JobView>(router, 'POST', `/v1/jobs/${id}/cancel`);
    expect(cancelled.data.state).toBe('cancelled');
    expect((await call<null>(router, 'GET', `/v1/jobs/${id}/video`)).status).toBe(404);
  });

  it('seeds galleries with files that can be fetched', async () => {
    const { router } = setup(false);
    const fetchOk = async (path: string | undefined, type: string): Promise<Response> => {
      const got = await call<null>(router, 'GET', path ?? '/missing');
      expect(got.status, path).toBe(200);
      expect(got.res.headers.get('Content-Type'), path).toContain(type);
      return got.res;
    };
    const of = async (kind: string): Promise<JobView> => {
      const list = await call<JobList>(router, 'GET', `/v1/jobs?kind=${kind}&state=succeeded`);
      expect(list.data.jobs.length, kind).toBeGreaterThan(0);
      return list.data.jobs[0] as JobView;
    };
    const image = await of('image');
    await fetchOk(image.thumb_url, 'image/');
    const model = await of('3d');
    const glb = new Uint8Array(await (await fetchOk(model.glb_url, 'model/gltf-binary')).arrayBuffer());
    expect(new TextDecoder().decode(glb.subarray(0, 4))).toBe('glTF');
    expect(model.metadata['faces']).toBeGreaterThan(0);
    const sound = await of('sound');
    const wav = new Uint8Array(await (await fetchOk(sound.audio_url, 'audio/wav')).arrayBuffer());
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    const peaks = await call<{ duration: number; peaks: number[] }>(router, 'GET', `/v1/jobs/${sound.id}/peaks`);
    expect(peaks.data.peaks.length).toBeGreaterThan(20);
    expect(peaks.data.duration).toBeGreaterThan(0);
    const clip = await of('video');
    await fetchOk(clip.poster_url, 'image/');
    await fetchOk(clip.last_frame_url, 'image/');
  });
});
