/**
 * Mock Moonlight Shift (`/v1/moonlight*`), answering as `apps/server/src/moonlight/routes.ts` does: a wish list with
 * estimates, last night's breakfast tray made of the mock's own seeded results, and "Run now", which makes real mock
 * jobs for the waiting wishes and serves them on tonight's tray when they are done.
 */
import { MOONLIGHT_DEFAULT_COST, MOONLIGHT_ROUTES, MoonlightConfigSchema, WishCreateSchema, guessWish } from '../types';
import type { JobView, MoonlightConfig, MoonlightStatus, TrayItem, TrayNight, TrayVerdict, Wish, WishEstimate, WishRequest } from '../types';
import { err, json, notFound } from './router';
import type { Router } from './router';
import { recipesMock, recipesMockApi } from './routes-recipes';
import { mockState } from './state';

interface StoredWish extends Wish { full: WishRequest; runs: string[]; pending: number }
interface StoredItem { job_id: string; wish_id: string; night: string; top_pick: boolean; pick_reason: string | null; verdict: TrayVerdict; created_at: number }

/** The mock's night shift. Exported for tests. */
export const moonlightMock: {
  config: MoonlightConfig; wishes: StoredWish[]; items: StoredItem[]; nights: Record<string, { gpu_s: number; collection_id: string | null }>; surprise: boolean;
  shift: { night: string; jobs: number } | null; seeded: boolean; seq: number;
} = { config: MoonlightConfigSchema.parse({}), wishes: [], items: [], nights: {}, surprise: false, shift: null, seeded: false, seq: 0 };

const nowS = (): number => Date.now() / 1000;
const day = (offset = 0): string => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const WATTS = 185;

function sum(parts: { kind: string; count: number }[]): WishEstimate {
  let gpu = 0;
  let disk = 0;
  let jobs = 0;
  for (const part of parts) {
    const cost = MOONLIGHT_DEFAULT_COST[part.kind] ?? { gpu_s: 60, disk_mb: 5 };
    gpu += cost.gpu_s * part.count;
    disk += cost.disk_mb * part.count;
    if (part.kind !== 'llm' && part.kind !== 'assemble') jobs += part.count;
  }
  return { jobs, gpu_s: Math.round(gpu), kwh: Math.round(((gpu * WATTS) / 3_600_000) * 1000) / 1000, disk_mb: Math.round(disk), basis: 'default' };
}

export function mockEstimate(text: string, request: WishRequest, max = moonlightMock.config.max_jobs_per_wish): WishEstimate {
  if (request.type === 'job') return sum([{ kind: request.kind, count: typeof request.body['variations'] === 'number' ? request.body['variations'] : 1 }]);
  if (request.type === 'recipe') {
    const recipe = recipesMock.recipes.find((r) => r.id === request.recipe_id);
    return sum((recipe?.doc.steps ?? []).map((step) => ({ kind: step.kind, count: typeof step.settings['variations'] === 'number' ? step.settings['variations'] : 1 })));
  }
  const guess = guessWish(text);
  const count = Math.min(guess.count, max);
  return guess.kind === '3d' && !guess.from_starred ? sum([{ kind: 'image', count }, { kind: 'cutout', count }, { kind: '3d', count }]) : sum([{ kind: guess.kind, count }, ...(count > 1 ? [{ kind: 'llm', count: 1 }] : [])]);
}

export function registerMoonlight(router: Router): void {
  const internal = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await router.handle(method, new URL(path, 'http://mock.local'), new Headers(), body === undefined ? null : JSON.stringify(body), null);
    return { status: res.status, data: (await res.json().catch(() => ({}))) as T };
  };
  const job = async (id: string): Promise<JobView | null> => {
    const answer = await internal<JobView>('GET', `/v1/jobs/${id}`);
    return answer.status === 200 ? answer.data : null;
  };
  const wishOf = (text: string, request: WishRequest, patch: Partial<StoredWish> = {}): StoredWish => ({
    id: `wsh_mock${(++moonlightMock.seq).toString(36).padStart(12, '0')}`, text, note: null, request: request.type === 'job' ? { type: 'job', kind: request.kind } : request.type === 'recipe' ? { type: 'recipe', recipe_id: request.recipe_id } : { type: 'text' },
    source: 'web', state: 'waiting', estimate: mockEstimate(text, request), night: null, job_ids: [], message: null, owner_name: mockState.user?.username ?? 'owner', created_at: nowS(), finished_at: null, full: request, runs: [], pending: 0, ...patch,
  });

  const seed = async (): Promise<void> => {
    if (moonlightMock.seeded) return;
    moonlightMock.seeded = true;
    moonlightMock.wishes.push(
      wishOf('20 logo ideas for the bakery', { type: 'text' }, { note: 'flat, two colours', created_at: nowS() - 7200 }),
      wishOf('Six lo-fi songs for the shop', { type: 'text' }, { note: 'no vocals', created_at: nowS() - 5400 }),
      wishOf('3D versions of my 5 starred robots', { type: 'text' }, { note: 'game-ready', source: 'chat', created_at: nowS() - 3600, estimate: sum([{ kind: '3d', count: 5 }]) }),
    );
    // Last night's tray, from results the mock already has.
    const all = (await internal<{ jobs: JobView[] }>('GET', '/v1/jobs?limit=200')).data.jobs ?? [];
    const done = all.filter((j) => j.state === 'succeeded');
    const night = day(-1);
    const made = (text: string, jobs: JobView[], picks: [number, string][]): void => {
      if (jobs.length === 0) return;
      const wish = wishOf(text, { type: 'text' }, { state: 'done', night, job_ids: jobs.map((j) => j.id), created_at: nowS() - 30 * 3600, finished_at: nowS() - 9 * 3600 });
      moonlightMock.wishes.push(wish);
      jobs.forEach((j, i) => {
        const pick = picks.find(([index]) => index === i);
        moonlightMock.items.push({ job_id: j.id, wish_id: wish.id, night, top_pick: !!pick, pick_reason: pick?.[1] ?? null, verdict: null, created_at: nowS() - 9 * 3600 });
      });
    };
    made('12 poster ideas for the night market', done.filter((j) => j.kind === 'image').slice(0, 6), [[0, 'bold shapes, reads from far away'], [3, 'the lanterns carry the mood']]);
    made('Door and footstep sounds for the game', done.filter((j) => j.kind === 'sound').slice(0, 3), []);
    made('3D versions of my starred robots', done.filter((j) => j.kind === '3d').slice(0, 2), [[0, 'clean silhouette']]);
    moonlightMock.nights[night] = { gpu_s: 151 * 60, collection_id: null };
  };

  /** Follow the jobs of a "Run now" shift; when a wish's jobs are all done its results go on tonight's tray. */
  const advance = async (): Promise<void> => {
    const shift = moonlightMock.shift;
    if (!shift) return;
    for (const wish of moonlightMock.wishes.filter((w) => w.state === 'running')) {
      for (const runId of wish.runs) {
        const run = await recipesMockApi.advance(runId);
        for (const step of run?.steps ?? []) if (step.result && !wish.job_ids.includes(step.result)) wish.job_ids.push(step.result);
        if (run && run.state !== 'running') wish.runs = wish.runs.filter((id) => id !== runId);
      }
      const jobs = await Promise.all(wish.job_ids.map(job));
      if (wish.runs.length > 0 || jobs.some((j) => j && !['succeeded', 'failed', 'cancelled'].includes(j.state))) continue;
      const good = jobs.filter((j): j is JobView => j?.state === 'succeeded');
      Object.assign(wish, { state: good.length ? 'done' : 'failed', finished_at: nowS(), message: good.length ? null : 'its jobs did not finish' });
      good.forEach((j, i) => moonlightMock.items.push({ job_id: j.id, wish_id: wish.id, night: shift.night, top_pick: good.length > 1 && i < Math.min(2, good.length - 1) && ['image', 'cutout', 'video', '3d'].includes(j.kind), pick_reason: i === 0 ? 'closest to the wish' : 'the cleanest of the rest', verdict: null, created_at: nowS() }));
      const night = (moonlightMock.nights[shift.night] ??= { gpu_s: 0, collection_id: null });
      night.gpu_s += good.reduce((s, j) => s + Math.max(1, (j.finished_at ?? 0) - (j.started_at ?? 0)), 0);
    }
    if (!moonlightMock.wishes.some((w) => w.state === 'running')) moonlightMock.shift = null;
  };

  const startWish = async (wish: StoredWish, night: string): Promise<number> => {
    Object.assign(wish, { state: 'running', night });
    const full = wish.full;
    const ids = (answer: { data: { ids?: string[]; id?: string; job_id?: string } }): string[] => answer.data.ids ?? [answer.data.job_id ?? answer.data.id ?? ''].filter(Boolean);
    if (full.type === 'recipe') {
      const run = await recipesMockApi.startRun(full.recipe_id, full.inputs, 'moonlight');
      if (run) wish.runs.push(run.id);
      return run ? run.steps.length : 0;
    }
    if (full.type === 'job') {
      const path = { image: '/v1/images/generations', cutout: '/v1/images/cutout', '3d': '/v1/assets', sound: '/v1/sounds', music: '/v1/sounds', video: '/v1/videos' }[full.kind];
      wish.job_ids.push(...ids(await internal('POST', path, full.kind === 'music' ? { prompt: String(full.body['prompt'] ?? 'music').slice(0, 600) || 'music' } : full.body)));
      return wish.job_ids.length;
    }
    const guess = guessWish(wish.text);
    const count = Math.min(guess.count, 8);
    const subject = `${guess.subject}${wish.note ? `, ${wish.note}` : ''}`;
    for (let i = 0; i < count; i += 4) {
      const n = Math.min(4, count - i);
      if (guess.kind === 'image' || guess.kind === '3d' || guess.kind === 'cutout') wish.job_ids.push(...ids(await internal('POST', '/v1/images/generations', { prompt: `${subject}, idea ${i + 1}`, seed: null, variations: n, name: `${guess.subject.slice(0, 50)} ${i + 1}` })));
      else if (guess.kind === 'video') wish.job_ids.push(...ids(await internal('POST', '/v1/videos', { prompt: subject })));
      else wish.job_ids.push(...ids(await internal('POST', '/v1/sounds', { prompt: subject.slice(0, 600), variations: n, seconds: 6 })));
    }
    if (guess.count > count) wish.message = `cut to ${count} jobs in this demo`;
    return wish.job_ids.length;
  };

  const status = (): MoonlightStatus => {
    const cfg = moonlightMock.config;
    const listed = moonlightMock.wishes.filter((w) => w.state === 'waiting' || w.state === 'running');
    const waiting = listed.filter((w) => w.state === 'waiting');
    const total = waiting.reduce<WishEstimate>((s, w) => ({ jobs: s.jobs + w.estimate.jobs, gpu_s: s.gpu_s + w.estimate.gpu_s, kwh: Math.round((s.kwh + w.estimate.kwh) * 1000) / 1000, disk_mb: s.disk_mb + w.estimate.disk_mb, basis: 'default' }), { jobs: 0, gpu_s: 0, kwh: 0, disk_mb: 0, basis: 'default' });
    const [h, m] = cfg.start.split(':').map(Number) as [number, number];
    const next = new Date();
    next.setHours(h, m, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    const shift = moonlightMock.shift;
    const view = ({ full: _f, runs: _r, pending: _p, ...wish }: StoredWish): Wish => wish;
    return {
      enabled: cfg.enabled,
      window: { start: cfg.start, end: cfg.end, zone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', next_start: Math.round(next.getTime() / 1000), open: false },
      shift: shift ? { state: 'working', reason: `working through ${listed.filter((w) => w.state === 'running').length} wishes`, night: shift.night, jobs_started: shift.jobs, gpu_s_used: Math.round(moonlightMock.nights[shift.night]?.gpu_s ?? 0) } : { state: cfg.enabled ? 'idle' : 'off', reason: cfg.enabled ? `waiting for ${cfg.start}` : 'the night shift is turned off', night: null, jobs_started: 0, gpu_s_used: 0 },
      total,
      limits: { max_gpu_hours: cfg.max_gpu_hours, max_jobs: cfg.max_jobs, max_wishes: cfg.max_wishes_per_owner },
      surprise: { allowed: cfg.allow_surprise, on: cfg.allow_surprise && moonlightMock.surprise },
      can_configure: mockState.user?.role === 'owner',
      wishes: listed.map(view),
    };
  };

  const owner = (): Response | null => (mockState.user?.role === 'owner' ? null : err(403, 'scope_denied', 'this needs the admin scope'));

  router.get(MOONLIGHT_ROUTES.status, async () => {
    await seed();
    await advance();
    return json(status());
  });
  router.post(MOONLIGHT_ROUTES.wishes, async (ctx) => {
    await seed();
    const parsed = WishCreateSchema.safeParse(ctx.body);
    if (!parsed.success) return err(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'write the wish');
    if (moonlightMock.wishes.filter((w) => w.state === 'waiting').length >= moonlightMock.config.max_wishes_per_owner) return err(409, 'conflict', `Your wish list is full (${moonlightMock.config.max_wishes_per_owner} wishes). Remove one, or wait for tonight.`);
    const wish = wishOf(parsed.data.text, parsed.data.request, { note: parsed.data.note ?? null, source: parsed.data.request.type === 'job' ? 'studio' : 'web' });
    moonlightMock.wishes.push(wish);
    const { full: _f, runs: _r, pending: _p, ...view } = wish;
    return json(view, 201);
  });
  router.delete(MOONLIGHT_ROUTES.wish, (ctx) => {
    const wish = moonlightMock.wishes.find((w) => w.id === ctx.params['id']);
    if (!wish) return notFound('Unknown wish');
    if (wish.state !== 'waiting' && wish.state !== 'running') return err(409, 'conflict', 'This wish has already run: its results are on the tray');
    moonlightMock.wishes = moonlightMock.wishes.filter((w) => w.id !== wish.id);
    return json({ id: wish.id, deleted: true });
  });
  router.post(MOONLIGHT_ROUTES.estimate, async (ctx) => {
    await seed();
    const parsed = WishCreateSchema.safeParse(ctx.body);
    return parsed.success ? json(mockEstimate(parsed.data.text, parsed.data.request)) : err(400, 'invalid_request', 'write the wish');
  });
  router.get(MOONLIGHT_ROUTES.tray, async () => {
    await seed();
    await advance();
    const nights: TrayNight[] = [];
    for (const night of [...new Set(moonlightMock.items.map((i) => i.night))].sort().reverse()) {
      const items: TrayItem[] = [];
      for (const item of moonlightMock.items.filter((i) => i.night === night)) {
        const j = await job(item.job_id);
        if (!j) continue;
        items.push({ job_id: item.job_id, wish_id: item.wish_id, kind: j.kind, title: String(j.name ?? j.params['prompt'] ?? j.params['input'] ?? j.kind).slice(0, 80), state: j.state, top_pick: item.top_pick, pick_reason: item.pick_reason, verdict: item.verdict, created_at: item.created_at });
      }
      const wishes = moonlightMock.wishes.filter((w) => w.night === night && w.state !== 'running');
      const undecided = items.filter((i) => i.verdict === null);
      nights.push({
        night, collection_id: moonlightMock.nights[night]?.collection_id ?? null,
        wishes: wishes.map((w) => ({ id: w.id, text: w.text, state: w.state, message: w.message, jobs: items.filter((i) => i.wish_id === w.id).length })),
        items, counts: { total: items.length, kept: items.filter((i) => i.verdict === 'kept').length, tossed: 0, undecided: undecided.length, top_picks: items.filter((i) => i.top_pick).length },
        gpu_s: Math.round(moonlightMock.nights[night]?.gpu_s ?? 0),
        expires_at: moonlightMock.config.expire_days > 0 && undecided.length ? Math.min(...undecided.map((i) => i.created_at)) + moonlightMock.config.expire_days * 86_400 : null,
      });
    }
    return json({ nights });
  });
  const toss = async (jobId: string): Promise<void> => {
    await internal('POST', '/v1/jobs/bulk-delete', { ids: [jobId] });
    moonlightMock.items = moonlightMock.items.filter((i) => i.job_id !== jobId);
  };
  router.post(MOONLIGHT_ROUTES.trayVerdict, async (ctx) => {
    const entries = Array.isArray(ctx.body['items']) ? (ctx.body['items'] as { job_id: string; verdict: string }[]) : [];
    let kept = 0;
    let tossed = 0;
    for (const entry of entries) {
      const item = moonlightMock.items.find((i) => i.job_id === entry.job_id);
      if (!item) return notFound(`${entry.job_id} is not on your tray`);
      if (entry.verdict === 'toss') {
        await toss(item.job_id);
        tossed += 1;
      } else {
        item.verdict = entry.verdict === 'keep' ? 'kept' : null;
        if (entry.verdict === 'keep') kept += 1;
      }
    }
    return json({ kept, tossed });
  });
  router.post(MOONLIGHT_ROUTES.trayFinish, async (ctx) => {
    const items = moonlightMock.items.filter((i) => i.night === ctx.body['night']);
    if (items.length === 0) return notFound('Nothing is on the tray for that night');
    if (!items.some((i) => i.top_pick || i.verdict === 'kept')) return err(422, 'invalid_request', 'Nothing is marked to keep yet: keep at least one result first, or toss them one by one');
    let kept = 0;
    let tossed = 0;
    for (const item of items) {
      if (item.top_pick || item.verdict === 'kept') {
        item.verdict = 'kept';
        kept += 1;
      } else {
        await toss(item.job_id);
        tossed += 1;
      }
    }
    return json({ kept, tossed });
  });
  router.put(MOONLIGHT_ROUTES.prefs, (ctx) => {
    moonlightMock.surprise = ctx.body['surprise_me'] === true;
    return json({ surprise_me: moonlightMock.surprise });
  });
  router.get(MOONLIGHT_ROUTES.settings, () => owner() ?? json(moonlightMock.config));
  router.patch(MOONLIGHT_ROUTES.settings, (ctx) => {
    const denied = owner();
    if (denied) return denied;
    const next = MoonlightConfigSchema.safeParse({ ...moonlightMock.config, ...ctx.body });
    if (!next.success) return err(400, 'invalid_request', `config is not valid: ${next.error.issues.map((i) => `moonlight.${i.path.join('.')}: ${i.message}`).join('; ')}`);
    moonlightMock.config = next.data;
    return json(moonlightMock.config);
  });
  router.post(MOONLIGHT_ROUTES.runNow, async () => {
    const denied = owner();
    if (denied) return denied;
    await seed();
    if (!moonlightMock.shift) moonlightMock.shift = { night: day(), jobs: 0 };
    const shift = moonlightMock.shift;
    for (const wish of moonlightMock.wishes.filter((w) => w.state === 'waiting')) shift.jobs += await startWish(wish, shift.night);
    return json(status().shift);
  });
  router.post(MOONLIGHT_ROUTES.stop, () => {
    const denied = owner();
    if (denied) return denied;
    for (const wish of moonlightMock.wishes.filter((w) => w.state === 'running')) Object.assign(wish, { state: 'waiting', night: null, job_ids: [], runs: [] });
    moonlightMock.shift = null;
    return json({ ok: true });
  });
}
