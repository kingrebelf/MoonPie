import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newIncognitoSessionId, ovenHeat, ovenModelLine, ovenSummary, type MonitorSnapshot, type OvenView, type PoolSnapshot } from '@moonpie/shared';
import { composeOven, ovenTitle, shortTitle } from '../../src/generators/oven.js';
import type { JobRecord } from '../../src/generators/jobs.js';
import { waitFor } from '../helpers.js';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

/** Collect `oven` events of the live feed until `enough` says so (or the time is up), then hang up. */
function ovenEvents(port: number, key: string, enough: (views: OvenView[]) => boolean, timeoutMs = 8000): Promise<{ status: number; type: string; views: OvenView[] }> {
  return new Promise((resolve, reject) => {
    const views: OvenView[] = [];
    let status = 0;
    let type = '';
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/oven/events', headers: { authorization: `Bearer ${key}` } }, (res) => {
      status = res.statusCode ?? 0;
      type = String(res.headers['content-type'] ?? '');
      let text = '';
      res.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        for (;;) {
          const end = text.indexOf('\n\n');
          if (end < 0) break;
          const block = text.slice(0, end);
          text = text.slice(end + 2);
          if (/^event: oven$/m.test(block)) views.push(JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null') as OvenView);
        }
        if (enough(views)) done();
      });
      res.on('end', done);
    });
    const timer = setTimeout(done, timeoutMs);
    function done(): void {
      clearTimeout(timer);
      req.destroy();
      resolve({ status, type, views });
    }
    req.on('error', (error) => (req.destroyed ? undefined : reject(error)));
    req.end();
  });
}

const record = (over: Partial<JobRecord> & { pub?: Record<string, unknown>; meta?: Record<string, unknown> }): JobRecord => ({
  id: 'job_1', kind: 'image', model: 'image', state: 'running', cls: 'standard', keyId: 'k_me', userId: null, progress: 0.4, message: 'step 8 of 20',
  params: { op: 'generate', spec: {}, public: over.pub ?? { prompt: 'a tin robot' }, meta: over.meta ?? {}, lease: true, attempts: 1, files: [], result: {} },
  outputs: [], error: null, replica: 'image-gpu2', gpu: 2, createdAt: 100, startedAt: 110, finishedAt: null, ...over,
});

describe('oven window: the words and the view (pure)', () => {
  it('glows with the temperature, or the load when there is no reading', () => {
    expect(ovenHeat(35, 0)).toBe(0);
    expect(ovenHeat(60, 100)).toBe(0.5);
    expect(ovenHeat(71, null)).toBe(0.72);
    expect(ovenHeat(95, null)).toBe(1);
    expect(ovenHeat(null, 100)).toBe(0.6);
    expect(ovenHeat(null, null)).toBe(0);
  });

  it('says what is baking in a few words', () => {
    expect(ovenSummary({ baking: 3, waiting: 2 })).toBe('3 baking, 2 on trays');
    expect(ovenSummary({ baking: 0, waiting: 1 })).toBe('1 on a tray');
    expect(ovenSummary({ baking: 0, waiting: 0 })).toBe('nothing baking');
    expect(ovenModelLine({ kind: 'llm', state: 'ready', busy: 2 })).toBe('2 chats');
    expect(ovenModelLine({ kind: 'image', state: 'ready', busy: 1 })).toBe('1 job');
    expect(ovenModelLine({ kind: 'image', state: 'ready', busy: 0 })).toBe('ready');
    expect(ovenModelLine({ kind: '3d', state: 'loading', busy: 0 })).toBe('warming up');
    expect(ovenModelLine({ kind: '3d', state: 'draining', busy: 1 })).toBe('making room');
    expect(shortTitle('TRELLIS.2: image to 3D', '3d')).toBe('TRELLIS.2');
    expect(shortTitle('Fake worker (development)', 'image')).toBe('image');
    expect(shortTitle(undefined, 'video')).toBe('video');
    expect(ovenTitle(record({ meta: { name: 'Tin robot' } }))).toBe('Tin robot');
    expect(ovenTitle(record({ pub: { prompt: 'x'.repeat(80) } }))).toHaveLength(59);
    expect(ovenTitle(record({ kind: 'music', pub: { lyrics: '[verse]\nClosing time  again' } }))).toBe('Closing time again');
    expect(ovenTitle(record({ pub: {} }))).toBeNull();
  });

  it('composes one oven per GPU: models inside, own jobs named, other people\'s wordless, incognito and hidden jobs left out', () => {
    const pool = {
      time: 1,
      gpus: [0, 1, 2].map((index) => ({ index, name: `GPU ${index}`, vram_total_mb: 24000, vram_used_mb: 1000, vram_reserved_mb: 0, draining: false, residents: [] })),
      replicas: [{ id: 'image-gpu2', model: 'image', kind: 'image', gpus: [2], state: 'ready', borrowed: false, capacity: 2, busy: 3, loaded_at: 1, last_used_at: 1 }],
      llm_replicas: [{ id: 'qwen-0', model: 'qwen-27b', type: 'llama-server', gpu: 0, gpus: [0, 1], state: 'ready', capacity: 4, busy: 2, healthy: true, pid: 1, port: 1, started_at: 1 }],
      queues: [], llm_queues: [], leases: [],
    } as unknown as PoolSnapshot;
    const monitor = { gpus: [{ index: 0, name: 'RTX 3090', temp_c: 58, util_pct: 40, power_w: 180, vram_used_mb: 20000, vram_total_mb: 24576 }, { index: 2, name: 'RTX 3090', temp_c: 71, util_pct: 99, power_w: 320, vram_used_mb: 9000, vram_total_mb: 24576 }], power: { total_w: 612 } } as unknown as MonitorSnapshot;
    const view = composeOven({
      pool, monitor, now: 50,
      active: [
        { record: record({}), position: 0, inQueue: false },
        { record: record({ id: 'job_2', keyId: 'k_other', pub: { prompt: 'their secret prompt' }, message: 'step 2', progress: 0.1 }), position: 0, inQueue: false },
        { record: record({ id: 'job_3', incognito: { session: 's' } }), position: 0, inQueue: false },
        { record: record({ id: 'job_4', meta: { hidden: true } }), position: 0, inQueue: false },
        { record: record({ id: 'job_5', state: 'queued', gpu: null, startedAt: null, progress: 0, message: 'queued', meta: { name: 'Next one' } }), position: 2, inQueue: true },
        { record: record({ id: 'job_6', state: 'queued', gpu: null, startedAt: null, keyId: 'k_other', progress: 0 }), position: 1, inQueue: true },
      ],
      mine: { userId: null, keyIds: ['k_me'], unowned: false },
      modelTitle: (id) => (id === 'image' ? 'FLUX.2' : 'Qwen 27B'),
      modelKind: (id) => (id === 'image' ? 'image' : 'llm'),
      options: { pictures: true, show_others: true },
    });
    expect(view).toMatchObject({ time: 50, power_w: 612, pictures: true, baking: 4, waiting: 2 });
    expect(view.gpus.map((gpu) => [gpu.index, gpu.temp_c, gpu.heat])).toEqual([[0, 58, 0.46], [1, null, 0], [2, 71, 0.72]]);
    // The language model spans two cards and shows its chats; the picture model counts only what may be shown.
    expect(view.gpus[0]!.models).toEqual([{ id: 'qwen-27b', title: 'Qwen 27B', kind: 'llm', state: 'ready', busy: 2, capacity: 4 }]);
    expect(view.gpus[1]!.models.map((m) => m.id)).toEqual(['qwen-27b']);
    expect(view.gpus[2]!.models).toEqual([{ id: 'image', title: 'FLUX.2', kind: 'image', state: 'ready', busy: 2, capacity: 2 }]);
    expect(view.gpus[2]!.jobs).toEqual([
      { key: 'job_1', mine: true, id: 'job_1', kind: 'image', title: 'a tin robot', model: 'image', model_title: 'FLUX.2', state: 'running', progress: 0.4, message: 'step 8 of 20', gpu: 2, position: null, started_at: 110 },
      { key: 'other-1', mine: false, id: null, kind: 'image', title: null, model: 'image', model_title: 'FLUX.2', state: 'running', progress: 0.1, message: null, gpu: 2, position: null, started_at: 110 },
    ]);
    // Trays in queue order; nothing of another account's words anywhere in the view.
    expect(view.trays.map((job) => [job.key, job.title, job.position])).toEqual([['other-2', null, 1], ['job_5', 'Next one', 2]]);
    expect(JSON.stringify(view)).not.toMatch(/secret|job_2|job_3|job_4|job_6/);
    // Others switched off: only the viewer's own jobs, and no pictures when the owner says names only.
    const alone = composeOven({ pool, monitor: null, now: 50, active: [{ record: record({ id: 'job_2', keyId: 'k_other' }), position: 0, inQueue: false }], mine: { userId: null, keyIds: ['k_me'], unowned: false }, modelTitle: (id) => id, modelKind: () => 'image', options: { pictures: false, show_others: false } });
    expect(alone).toMatchObject({ pictures: false, power_w: null, baking: 2, waiting: 0 });
    expect(alone.gpus[2]!.jobs).toEqual([]);
    expect(alone.gpus[2]).toMatchObject({ temp_c: null, heat: 0, vram_total_mb: 24000 });
  });
});

describe('oven window: /api/oven and its live feed', () => {
  let server: GenServer;
  let alice: string;
  let bob: string;
  let wall: string;
  beforeAll(async () => {
    server = await startGenServer({ generators: { cancel_grace_s: 1 } });
    alice = server.createKey({ name: 'alice', scopes: ['images', 'sound', 'monitor:read'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['images', 'sound', 'monitor:read'] }).key;
    wall = server.createKey({ name: 'wall screen', scopes: ['monitor:read'] }).key;
  });
  afterAll(async () => {
    await server.close();
  });
  const oven = async (key: string): Promise<OvenView> => {
    const response = await server.call('/api/oven', { key });
    expect(response.status, response.text).toBe(200);
    return response.json as OvenView;
  };

  it('shows each viewer its own jobs by name, other people\'s without words, and never an incognito job', async () => {
    const empty = await oven(wall);
    expect(empty).toMatchObject({ pictures: true, trays: [], baking: 0, waiting: 0, power_w: null });
    expect(empty.gpus.map((gpu) => gpu.index)).toEqual([0, 1, 2, 3]);
    expect(empty.gpus.every((gpu) => gpu.jobs.length === 0 && gpu.heat === 0)).toBe(true);

    // The sound model has one slot: alice's job runs, her second and bob's wait on trays.
    const running = await server.call('/v1/sounds', { key: alice, body: { prompt: 'long rumble of distant thunder', _dev: { duration_s: 20, steps: 200 } } });
    await waitJob(server, alice, running.json.id, { until: (job) => job.state === 'running' && job.progress > 0 });
    const second = await server.call('/v1/sounds', { key: alice, body: { prompt: 'rain on a tin roof', name: 'Rain' } });
    const third = await server.call('/v1/sounds', { key: bob, body: { prompt: 'a cat purring very privately' } });
    // An incognito picture of alice's, running on its own GPU.
    const session = newIncognitoSessionId();
    const secret = await server.call('/v1/images/generations', { key: alice, headers: { 'x-moonpie-incognito': session }, body: { prompt: 'nobody should see this', width: 512, height: 512, _dev: { duration_s: 20, steps: 200 } } });
    expect(secret.status, secret.text).toBeLessThan(300);
    await waitFor(() => server.generators.jobs!.activeJobs().some((entry) => entry.record.incognito && entry.record.state === 'running'), 15000, 'the incognito job to run');

    const hers = await oven(alice);
    expect(hers).toMatchObject({ baking: 1, waiting: 2 });
    const busy = hers.gpus.find((gpu) => gpu.jobs.length > 0)!;
    expect(busy.jobs).toEqual([expect.objectContaining({ key: running.json.id, id: running.json.id, mine: true, kind: 'sound', title: 'long rumble of distant thunder', state: 'running', gpu: busy.index, position: null })]);
    expect(busy.jobs[0]!.progress).toBeGreaterThan(0);
    expect(busy.models).toEqual([expect.objectContaining({ id: running.json.model, kind: 'sound', state: 'ready', busy: 1 })]);
    expect(hers.trays.map((job) => [job.mine, job.id, job.title, job.position, job.gpu])).toEqual([[true, second.json.id, 'Rain', 1, null], [false, null, null, 2, null]]);
    // The incognito job is in no oven and on no tray; its model is resident and looks idle.
    const text = JSON.stringify(hers);
    expect(text).not.toContain('nobody should see this');
    expect(text).not.toContain('purring');
    expect(text).not.toContain(third.json.id);
    expect(hers.gpus.flatMap((gpu) => gpu.jobs).some((job) => job.kind === 'image')).toBe(false);
    expect(hers.gpus.flatMap((gpu) => gpu.models).find((model) => model.kind === 'image')).toMatchObject({ busy: 0 });

    // Bob's screen: his own job by name, alice's two without words.
    const his = await oven(bob);
    expect(his.gpus.find((gpu) => gpu.jobs.length > 0)!.jobs[0]).toMatchObject({ mine: false, id: null, title: null, message: null, kind: 'sound', state: 'running' });
    expect(his.trays.map((job) => [job.mine, job.title])).toEqual([[false, null], [true, 'a cat purring very privately']]);
    expect(JSON.stringify(his)).not.toMatch(/thunder|Rain|nobody should/);
    // A wall screen with a key that can only watch sees activity, no words at all.
    const walls = await oven(wall);
    expect(walls).toMatchObject({ baking: 1, waiting: 2 });
    expect([...walls.gpus.flatMap((gpu) => gpu.jobs), ...walls.trays].every((job) => !job.mine && job.title === null && job.id === null)).toBe(true);

    // The live feed: the view at once, then again when something changes (no polling by the page).
    const cancelled = ovenEvents(server.port, alice, (views) => views.length >= 2 && views.at(-1)!.waiting === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await server.call(`/v1/jobs/${second.json.id}/cancel`, { key: alice, method: 'POST' })).status).toBeLessThan(300);
    const feed = await cancelled;
    expect(feed.status).toBe(200);
    expect(feed.type).toBe('text/event-stream');
    expect(feed.views[0]).toMatchObject({ baking: 1, waiting: 2 });
    expect(feed.views.at(-1)!.trays.map((job) => job.mine)).toEqual([false]);

    // Owner settings: other people's jobs off, names only, and the whole window off.
    server.app.ctx.config.patch({ generators: { oven: { show_others: false, pictures: false } } });
    const alone = await oven(wall);
    expect(alone).toMatchObject({ pictures: false, baking: 0, waiting: 0, trays: [] });
    expect(alone.gpus.flatMap((gpu) => gpu.models).some((model) => model.kind === 'sound')).toBe(true);
    expect((await oven(bob)).trays.map((job) => job.title)).toEqual(['a cat purring very privately']);
    server.app.ctx.config.patch({ generators: { oven: { enabled: false } } });
    expect((await server.call('/api/oven', { key: alice })).status).toBe(404);
    expect((await ovenEvents(server.port, alice, () => true, 1500)).status).toBe(404);
    server.app.ctx.config.patch({ generators: { oven: { enabled: true, show_others: true, pictures: true } } });

    for (const [key, id] of [[alice, running.json.id], [bob, third.json.id], [alice, secret.json.id ?? secret.json.jobs?.[0]?.id]] as const) {
      await server.call(`/v1/jobs/${id}/cancel`, { key, method: 'POST', ...(id === (secret.json.id ?? secret.json.jobs?.[0]?.id) ? { headers: { 'x-moonpie-incognito': session } } : {}) });
    }
  }, 60000);

  it('is for signed-in callers on the UI listener only, and changes nothing', async () => {
    expect((await server.call('/api/oven')).status).toBe(401);
    expect((await server.call('/api/oven', { key: server.createKey({ name: 'no monitor', scopes: ['images'] }).key })).status).toBe(403);
    expect((await server.call('/api/oven', { key: wall, port: server.publicPort })).status).toBe(404);
    expect((await server.call('/api/oven/events', { key: wall, port: server.publicPort })).status).toBe(404);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) expect((await server.call('/api/oven', { key: wall, method, body: {} })).status).toBe(404);
  });
});
