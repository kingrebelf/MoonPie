import { describe, expect, it } from 'vitest';
import {
  MULTIVIEW_DEFAULT_ANGLES, keptJobIds, multiviewAssetRequest, multiviewCutoutRequest, multiviewPrompt, multiviewReducer, multiviewSeed, multiviewSize, multiviewSummary,
  multiviewViewRequest, orderAngles, prepareMultiviewImages, runMultiviewView, waitForJob,
} from '@moonpie/shared';
import type { CutoutRequest, ImageRequest, JobView, MultiviewAction, MultiviewTransport, MultiviewView } from '@moonpie/shared';

const job = (id: string, state: JobView['state'], extra: Partial<JobView> = {}): JobView => ({ id, state, progress: state === 'succeeded' ? 1 : 0, error: null, ...extra } as unknown as JobView);
const noSleep = async () => {};

/** A server in memory: every job finishes after `steps` reads, or fails when its prompt/name says so. */
function fakeServer(o: { steps?: number; failCutout?: boolean; failAngle?: string } = {}) {
  const reads = new Map<string, number>();
  const outcome = new Map<string, JobView['state']>();
  const images: ImageRequest[] = [];
  const cutouts: CutoutRequest[] = [];
  let n = 0;
  const t: MultiviewTransport = {
    async image(body) {
      images.push(body);
      const id = `img_${++n}`;
      outcome.set(id, o.failAngle && body.name?.includes(o.failAngle) ? 'failed' : 'succeeded');
      return job(id, 'queued');
    },
    async cutout(body) {
      cutouts.push(body);
      const id = `cut_${++n}`;
      outcome.set(id, o.failCutout ? 'failed' : 'succeeded');
      return job(id, 'queued');
    },
    async job(id) {
      const r = (reads.get(id) ?? 0) + 1;
      reads.set(id, r);
      if (r < (o.steps ?? 2)) return job(id, 'running', { progress: 0.5 });
      const state = outcome.get(id) ?? 'failed';
      return job(id, state, state === 'failed' ? { error: { code: 'x', message: 'out of memory' } } : {});
    },
    async picture(ref) { return ref.image ?? `pic:${ref.jobId}`; },
  };
  return { t, images, cutouts };
}

describe('multi-view prompts and requests', () => {
  it('asks the image model for the same object from another side, with the description when given', () => {
    const p = multiviewPrompt('back', '  red   armchair ');
    expect(p).toContain('(red armchair)');
    expect(p).toContain('directly behind');
    expect(p).toContain('plain white background');
    expect(multiviewPrompt('side')).not.toContain('()');
  });

  it('builds an edit request with the picture as the only reference', () => {
    const fromGallery = multiviewViewRequest('side', { jobId: 'img_a' }, { seed: 5, name: 'Chair' });
    expect(fromGallery.reference_image_ids).toEqual(['img_a']);
    expect(fromGallery.reference_images_base64).toBeUndefined();
    expect(fromGallery).toMatchObject({ steps: 4, variations: 1, width: 1024, height: 1024, name: 'Chair · side' });
    const upload = multiviewViewRequest('back', { image: 'data:image/png;base64,AA' }, { seed: 5 });
    expect(upload.reference_images_base64).toEqual(['data:image/png;base64,AA']);
    expect(() => multiviewViewRequest('back', {}, { seed: 1 })).toThrow(/picture/);
  });

  it('gives each view and each new attempt its own seed, inside the route limits', () => {
    const seeds = new Set(['side', 'back', 'three_quarter', 'other_side'].flatMap((a) => [0, 1, 2].map((k) => multiviewSeed(2_147_483_600, a as never, k))));
    expect(seeds.size).toBe(12);
    for (const s of seeds) expect(s).toBeGreaterThanOrEqual(0);
    for (const s of seeds) expect(s).toBeLessThan(2_147_483_647);
  });

  it('keeps sizes on the route grid', () => {
    expect(multiviewSize()).toEqual({ width: 1024, height: 1024 });
    const s = multiviewSize({ width: 3000, height: 1000 });
    expect(s.width % 16).toBe(0);
    expect(s.height).toBeGreaterThanOrEqual(256);
    expect(s.width).toBeLessThanOrEqual(1536);
  });

  it('cuts out a gallery picture by id and an upload by its data', () => {
    expect(multiviewCutoutRequest({ jobId: 'img_a' }, 'x')).toEqual({ image_id: 'img_a', name: 'x' });
    expect(multiviewCutoutRequest({ image: 'data:x' })).toEqual({ image: 'data:x' });
  });

  it('sends TRELLIS.2 the front first, every view, and multidiffusion', () => {
    const body = multiviewAssetRequest(['front', 'side', 'back'], { seed: 9, resolution: '1024_cascade', name: ' Chair ', params: {} });
    expect(body).toEqual({ images_base64: ['front', 'side', 'back'], engine: 'trellis2', mode: 'multidiffusion', seed: 9, resolution: '1024_cascade', name: 'Chair' });
    expect(() => multiviewAssetRequest(['front'], { seed: 1 })).toThrow(/extra view/);
    expect(() => multiviewAssetRequest(Array(9).fill('x'), { seed: 1 })).toThrow(/at most 8/);
  });

  it('orders angles and drops unknown ones', () => {
    expect(orderAngles(['back', 'nope', 'side', 'back'])).toEqual(['side', 'back']);
    expect(MULTIVIEW_DEFAULT_ANGLES).toEqual(['side', 'back']);
  });
});

describe('the views state machine', () => {
  const play = (actions: MultiviewAction[]): MultiviewView[] => actions.reduce(multiviewReducer, [] as MultiviewView[]);

  it('waits for every view, then for a decision on each', () => {
    let v = play([{ type: 'start', angles: ['back', 'side'] }]);
    expect(v.map((x) => x.angle)).toEqual(['side', 'back']);
    expect(multiviewSummary(v)).toMatchObject({ making: 2, canBuild: false });
    v = play([{ type: 'start', angles: ['side', 'back'] }, { type: 'submitted', angle: 'side', jobId: 'a' }, { type: 'finished', angle: 'side', jobId: 'a', ok: true }, { type: 'submitted', angle: 'back', jobId: 'b' }, { type: 'finished', angle: 'back', jobId: 'b', ok: true }]);
    expect(multiviewSummary(v).reason).toMatch(/Keep or drop/);
    v = multiviewReducer(v, { type: 'keep', angle: 'side' });
    v = multiviewReducer(v, { type: 'drop', angle: 'back' });
    expect(multiviewSummary(v)).toMatchObject({ kept: 1, canBuild: true });
    expect(keptJobIds(v)).toEqual(['a']);
  });

  it('ignores a late result of an attempt that was replaced', () => {
    let v = play([{ type: 'start', angles: ['side'] }, { type: 'submitted', angle: 'side', jobId: 'old' }, { type: 'retry', angle: 'side' }, { type: 'submitted', angle: 'side', jobId: 'new' }]);
    v = multiviewReducer(v, { type: 'finished', angle: 'side', jobId: 'old', ok: true });
    expect(v[0]).toMatchObject({ status: 'making', jobId: 'new', attempt: 1 });
    v = multiviewReducer(v, { type: 'finished', angle: 'side', jobId: 'new', ok: true });
    expect(v[0]).toMatchObject({ status: 'ready', jobId: 'new' });
  });

  it('does not let a failed view be kept, and needs at least one kept view', () => {
    let v = play([{ type: 'start', angles: ['side'] }, { type: 'submitted', angle: 'side', jobId: 'a' }, { type: 'finished', angle: 'side', jobId: 'a', ok: false, error: 'boom' }]);
    expect(multiviewSummary(v).reason).toMatch(/failed/);
    v = multiviewReducer(v, { type: 'keep', angle: 'side' });
    expect(v[0]?.status).toBe('failed');
    v = multiviewReducer(v, { type: 'drop', angle: 'side' });
    v = multiviewReducer(v, { type: 'keep', angle: 'side' });
    expect(v[0]?.status).toBe('dropped');
    expect(multiviewSummary(v)).toMatchObject({ canBuild: false });
    expect(multiviewSummary(v).reason).toMatch(/at least one/);
    // The switch is hidden while the views are checked, so the hint points at Start over.
    expect(multiviewSummary(v).reason).toMatch(/Start over/);
  });

  it('keeps every finished view at once', () => {
    const v = play([{ type: 'start', angles: ['side', 'back'] }, { type: 'submitted', angle: 'side', jobId: 'a' }, { type: 'finished', angle: 'side', jobId: 'a', ok: true }, { type: 'submitted', angle: 'back', jobId: 'b' }, { type: 'finished', angle: 'back', jobId: 'b', ok: true }, { type: 'keepAll' }]);
    expect(keptJobIds(v)).toEqual(['a', 'b']);
  });
});

describe('the chain over the routes', () => {
  it('waits for a job to finish and reports progress', async () => {
    const { t } = fakeServer({ steps: 3 });
    const made = await t.image({ prompt: 'x' });
    const seen: number[] = [];
    const done = await waitForJob(t.job, made.id, { sleep: noSleep, onUpdate: (j) => seen.push(j.progress) });
    expect(done.state).toBe('succeeded');
    expect(seen).toEqual([0.5, 0.5, 1]);
  });

  it('gives up after the timeout and stops on abort', async () => {
    let now = 0;
    await expect(waitForJob(async (id) => job(id, 'running'), 'x', { sleep: async () => { now += 1000; }, now: () => now, timeoutMs: 2500 })).rejects.toThrow(/Gave up/);
    const ctl = new AbortController();
    ctl.abort();
    await expect(waitForJob(async (id) => job(id, 'running'), 'x', { signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('makes a view and ends ready, or failed with the server sentence', async () => {
    const { t, images } = fakeServer({ failAngle: 'back' });
    let views = multiviewReducer([], { type: 'start', angles: ['side', 'back'] });
    const dispatch = (a: MultiviewAction) => { views = multiviewReducer(views, a); };
    await Promise.all([
      runMultiviewView(t, 'side', 0, { jobId: 'img_src' }, { seed: 1, name: 'Chair' }, dispatch, { sleep: noSleep }),
      runMultiviewView(t, 'back', 0, { jobId: 'img_src' }, { seed: 1, name: 'Chair' }, dispatch, { sleep: noSleep }),
    ]);
    expect(images).toHaveLength(2);
    expect(views.find((v) => v.angle === 'side')?.status).toBe('ready');
    expect(views.find((v) => v.angle === 'back')).toMatchObject({ status: 'failed', error: 'out of memory.' });
  });

  it('turns a refused request into a failed view', async () => {
    const t: MultiviewTransport = { ...fakeServer().t, image: async () => { throw new Error('This key needs the images scope.'); } };
    let views = multiviewReducer([], { type: 'start', angles: ['side'] });
    await runMultiviewView(t, 'side', 0, { image: 'data:x' }, { seed: 1 }, (a) => { views = multiviewReducer(views, a); }, { sleep: noSleep });
    expect(views[0]).toMatchObject({ status: 'failed', error: 'This key needs the images scope.' });
  });

  it('cuts out the views (and the front unless it is a cut-out) and keeps the order', async () => {
    const { t, cutouts } = fakeServer();
    const steps: number[] = [];
    const pics = await prepareMultiviewImages(t, { front: { image: 'data:front' }, frontIsCutout: true, views: ['img_1', 'img_2'] }, { sleep: noSleep, onStep: (s) => steps.push(s.done) });
    expect(cutouts).toEqual([{ image_id: 'img_1' }, { image_id: 'img_2' }]);
    expect(pics[0]).toBe('data:front');
    expect(pics.slice(1).every((p) => p.startsWith('pic:cut_'))).toBe(true);
    expect(steps[0]).toBe(0);
    expect(steps.at(-1)).toBe(3);

    const second = fakeServer();
    const all = await prepareMultiviewImages(second.t, { front: { jobId: 'img_f', name: 'Chair' }, frontIsCutout: false, views: ['img_1'] }, { sleep: noSleep });
    expect(second.cutouts[0]).toEqual({ image_id: 'img_f', name: 'Chair · cut-out' });
    expect(all).toHaveLength(2);
  });

  it('says so when a background cannot be removed', async () => {
    const { t } = fakeServer({ failCutout: true });
    await expect(prepareMultiviewImages(t, { front: { image: 'data:f' }, frontIsCutout: true, views: ['img_1'] }, { sleep: noSleep })).rejects.toThrow(/background could not be removed/);
    await expect(prepareMultiviewImages(t, { front: { image: 'data:f' }, frontIsCutout: true, views: [] })).rejects.toThrow(/at least one/);
  });
});
