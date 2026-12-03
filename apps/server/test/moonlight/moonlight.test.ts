/**
 * Moonlight Shift on a simulated machine: the wish list and its estimates, the night runner on a clock the test
 * moves (the window, quiet hours, yielding to people, the job cap), the judge, the morning collection, and the
 * breakfast tray (keep, toss, "keep picks, toss rest", expiry).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MoonlightStatus, Recipe, TrayNight, Wish } from '@moonpie/shared';
import { channelHooks, type ChannelNotification } from '../../src/channels/hooks.js';
import { waitJob } from '../generators/helpers.js';
import { startWorkServer, until, type WorkServer } from '../recipes/helpers.js';

const at = (day: number, hour: number, minute = 0): number => Date.UTC(2026, 11, day, hour, minute);

describe('Moonlight Shift', () => {
  let server: WorkServer;
  let key: string;
  let admin: string;
  const sent: { owner: string; message: ChannelNotification }[] = [];
  const call = (path: string, body?: unknown, method?: string, as = key) => server.call(path, { key: as, ...(body !== undefined ? { body } : {}), ...(method ? { method } : {}) });
  const status = async (as = key): Promise<MoonlightStatus> => (await call('/v1/moonlight', undefined, 'GET', as)).json as MoonlightStatus;
  const service = () => server.moonlight.service!;
  /** Tick until the shift says `state` (jobs finish in between). */
  const shiftIs = (state: string, as = key): Promise<MoonlightStatus> =>
    until(async () => {
      service().tick();
      const now = await status(as);
      return now.shift.state === state ? now : null;
    }, `the shift to be ${state}`, 40_000);
  const wishIs = (id: string, states: string[]): Promise<Wish> =>
    until(async () => {
      service().tick();
      const row = (server.app.ctx.db.get('SELECT state, message, job_ids, night FROM moonlight_wishes WHERE id = ?', id) ?? null) as { state: string; message: string | null; job_ids: string; night: string | null } | null;
      return row && states.includes(row.state) ? ({ ...row, id, job_ids: JSON.parse(row.job_ids) } as unknown as Wish) : null;
    }, `wish ${id} to be ${states.join('/')}`, 60_000);
  const trayOf = async (as = key): Promise<TrayNight[]> => (await call('/v1/moonlight/tray', undefined, 'GET', as)).json.nights as TrayNight[];

  beforeAll(async () => {
    server = await startWorkServer({ now: at(2, 15), moonlight: { timezone: 'UTC', start: '01:00', end: '06:00', parallel: 3 }, workerPortBase: 9670 });
    key = server.createKey().key;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    channelHooks(server.app.ctx).attach({ notify: async (owner, message) => (sent.push({ owner, message }), 1), services: () => [] });
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('keeps a wish list with estimates, per account, within its limits', async () => {
    const first = await call('/v1/moonlight/wishes', { text: '6 logo ideas for the bakery', note: 'flat, two colours' });
    expect(first.status, first.text).toBe(201);
    expect(first.json).toMatchObject({ state: 'waiting', source: 'api', request: { type: 'text' }, estimate: { jobs: 6, basis: 'default' } });
    expect(first.json.estimate.gpu_s).toBeGreaterThan(60);
    expect(first.json.estimate.kwh).toBeGreaterThan(0);
    // The same question without leaving the wish; a song costs more than a picture.
    const song = (await call('/v1/moonlight/estimate', { text: 'two lo-fi songs for the shop' })).json;
    expect(song).toMatchObject({ jobs: 2 });
    expect(song.gpu_s).toBeGreaterThan(first.json.estimate.gpu_s);
    // A studio request left with the moon button keeps its settings; its uploads are not echoed back.
    const studio = await call('/v1/moonlight/wishes', { text: 'Picture: a lighthouse at dusk', request: { type: 'job', kind: 'image', body: { prompt: 'a lighthouse at dusk', width: 768, height: 512, variations: 2, seed: null } } });
    expect(studio.json).toMatchObject({ source: 'studio', request: { type: 'job', kind: 'image' }, estimate: { jobs: 2 } });
    expect(JSON.stringify(studio.json)).not.toContain('"width":768');

    const mine = await status();
    expect(mine.wishes.map((w) => w.text)).toEqual(['6 logo ideas for the bakery', 'Picture: a lighthouse at dusk']);
    expect(mine.total.jobs).toBe(8);
    expect(mine).toMatchObject({ enabled: true, can_configure: false, window: { start: '01:00', end: '06:00', zone: 'UTC', open: false }, shift: { state: 'idle', reason: 'waiting for 01:00' } });
    expect(mine.window.next_start).toBe(at(3, 1) / 1000);
    // Someone else has their own list.
    const other = server.createKey({ name: 'other' }).key;
    expect((await status(other)).wishes).toEqual([]);
    expect((await call(`/v1/moonlight/wishes/${first.json.id}`, undefined, 'DELETE', other)).status).toBe(404);
    // A kind the credential may not make is refused when the wish is left.
    const soundOnly = server.createKey({ name: 'sound only', scopes: ['sound'] }).key;
    expect((await call('/v1/moonlight/wishes', { text: 'x', request: { type: 'job', kind: 'image', body: { prompt: 'x' } } }, 'POST', soundOnly)).status).toBe(403);
    expect((await call('/v1/moonlight/wishes', { text: '' })).status).toBe(400);

    expect((await call(`/v1/moonlight/wishes/${studio.json.id}`, undefined, 'DELETE')).json).toMatchObject({ deleted: true });
    expect((await call(`/v1/moonlight/wishes/${first.json.id}`, undefined, 'DELETE')).status).toBe(200);
    expect((await status()).wishes).toEqual([]);
  });

  it('the settings are the owner\'s', async () => {
    expect((await call('/v1/moonlight/settings', { max_jobs: 5 }, 'PATCH')).status).toBe(403);
    const saved = await call('/v1/moonlight/settings', { max_wishes_per_owner: 2 }, 'PATCH', admin);
    expect(saved.json).toMatchObject({ max_wishes_per_owner: 2, start: '01:00', timezone: 'UTC' });
    expect((await call('/v1/moonlight/settings', { start: '25:00' }, 'PATCH', admin)).status).toBe(400);
    expect((await status(admin)).can_configure).toBe(true);
    const a = (await call('/v1/moonlight/wishes', { text: 'a' })).json;
    const b = (await call('/v1/moonlight/wishes', { text: 'b' })).json;
    const full = await call('/v1/moonlight/wishes', { text: 'c' });
    expect(full.status).toBe(409);
    expect(full.json.error.message).toMatch(/wish list is full \(2 wishes\)/);
    await call(`/v1/moonlight/wishes/${a.id}`, undefined, 'DELETE');
    await call(`/v1/moonlight/wishes/${b.id}`, undefined, 'DELETE');
    await call('/v1/moonlight/settings', { max_wishes_per_owner: 30 }, 'PATCH', admin);
  });

  it('works through the list at night in the batch class, judges, and serves the tray in the morning', async () => {
    const wish = (await call('/v1/moonlight/wishes', { text: '6 logo ideas for the bakery', note: 'flat, two colours' })).json as Wish;
    // Daytime: nothing starts.
    service().tick();
    expect((await status()).shift.state).toBe('idle');
    expect(server.generators.jobs!.activeJobs()).toHaveLength(0);

    // 01:10: the shift opens and asks the language model for six different prompts.
    server.llm.state.scripted.push(JSON.stringify({ prompts: ['a wheat sheaf mark', 'a rolling pin monogram', 'a croissant moon', 'an oven door badge', 'a flour dust wordmark', 'a baker hat seal'] }));
    server.clock.now = at(3, 1, 10);
    const done = await wishIs(wish.id, ['done', 'failed']);
    expect(done).toMatchObject({ state: 'done', night: '2026-12-03' });
    expect(done.job_ids).toHaveLength(6);
    const jobs = server.generators.jobs!;
    const records = done.job_ids.map((id) => jobs.get(id)!);
    expect(records.every((record) => record.cls === 'batch' && record.state === 'succeeded')).toBe(true);
    expect(records.map((record) => record.params.public.prompt).sort()).toEqual(['a baker hat seal', 'a croissant moon', 'a flour dust wordmark', 'a rolling pin monogram', 'a wheat sheaf mark', 'an oven door badge']);
    expect(records[0]!.params.meta.moonlight).toEqual({ wish: wish.id, night: '2026-12-03' });
    const asked = server.llm.state.requests.at(-1)!.body as { messages: { content: string }[] };
    expect(asked.messages[1]!.content).toContain('flat, two colours');
    // Never more in flight than `parallel`.
    const night = await status();
    expect(night.shift).toMatchObject({ state: 'idle', night: '2026-12-03', jobs_started: 6 });
    expect(night.shift.reason).toMatch(/new wishes still run until 06:00/);

    // 06:05: the window is over. The judge picks, the collection is made, the message goes out.
    server.llm.state.scripted.push(JSON.stringify({ picks: [{ index: 3, reason: 'clean and bold' }, { index: 5, reason: 'reads at small size' }] }));
    server.clock.now = at(3, 6, 5);
    service().tick();
    await service().settled();
    expect((await status()).shift.state).toBe('idle');
    const [tray] = await trayOf();
    expect(tray).toMatchObject({ night: '2026-12-03', counts: { total: 6, kept: 0, undecided: 6, top_picks: 2 }, wishes: [{ id: wish.id, state: 'done', jobs: 6 }] });
    expect(tray!.collection_id).toMatch(/^col_/);
    expect(tray!.items.filter((item) => item.top_pick).map((item) => item.pick_reason).sort()).toEqual(['clean and bold', 'reads at small size']);
    expect(tray!.expires_at).toBeGreaterThan(Date.now() / 1000 + 13 * 86_400);
    const judged = server.llm.state.requests.at(-1)!.body as { messages: { content: { type: string }[] }[] };
    expect(judged.messages[0]!.content.filter((part) => part.type === 'image_url')).toHaveLength(6);
    const collections = (await call('/v1/collections')).json.collections as { id: string; name: string; count: number }[];
    expect(collections.find((c) => c.id === tray!.collection_id)).toMatchObject({ name: 'Moonlight · 2026-12-03', count: 6 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.text).toMatch(/Morning\. 1 wish done in .* 6 results are on your breakfast tray/);
    expect(sent[0]!.message.files!.length).toBe(2);

    // The tray: keep one, toss one (deleted now), then keep the picks and toss the rest.
    const plain = tray!.items.filter((item) => !item.top_pick);
    expect((await call('/v1/moonlight/tray/verdict', { items: [{ job_id: plain[0]!.job_id, verdict: 'keep' }, { job_id: plain[1]!.job_id, verdict: 'toss' }] })).json).toEqual({ kept: 1, tossed: 1 });
    expect(jobs.get(plain[1]!.job_id)).toBeNull();
    expect((await call('/v1/moonlight/tray/verdict', { items: [{ job_id: 'img_notonthetray', verdict: 'toss' }] })).status).toBe(404);
    expect((await call('/v1/moonlight/tray/finish', { night: '2026-12-03' })).json).toEqual({ kept: 3, tossed: 2 });
    const [after] = await trayOf();
    expect(after!.counts).toMatchObject({ total: 3, kept: 3, undecided: 0 });
    expect(after!.expires_at).toBeNull();
    expect(jobs.get(plain[0]!.job_id)).not.toBeNull();
  }, 120_000);

  it('starts nothing while someone is using the GPUs, during quiet hours, or past the job cap', async () => {
    server.clock.now = at(4, 1, 30);
    await call('/v1/moonlight/settings', { max_jobs: 2, judge: false }, 'PATCH', admin);
    const wish = (await call('/v1/moonlight/wishes', { text: 'Sound: rain on a tin roof', request: { type: 'job', kind: 'sound', body: { prompt: 'rain on a tin roof', variations: 4 } } })).json as Wish;

    // Quiet hours cover the window: the shift waits (the fans stay quiet) until told otherwise.
    server.app.ctx.config.patch({ thermal: { quiet_hours: { enabled: true, start: '00:00', end: '07:00', timezone: 'UTC' } } });
    expect((await shiftIs('quiet_hours')).shift.reason).toMatch(/quiet hours/);
    expect(server.generators.jobs!.activeJobs()).toHaveLength(0);
    server.app.ctx.config.patch({ thermal: { quiet_hours: { enabled: false } } });

    // A person's own job is waiting or running: the shift holds back.
    const own = (await call('/v1/videos', { prompt: 'a paper boat on a pond' })).json;
    service().tick();
    expect((await status()).shift).toMatchObject({ state: 'yielding', reason: 'paused: someone is using the GPUs' });
    await waitJob(server as never, key, own.id as string, { timeoutMs: 40_000 });

    // Free again: the wish runs. Its request made four takes in one go, which is over tonight's cap of two jobs:
    // nothing more is started after it.
    const done = await wishIs(wish.id, ['done', 'failed']);
    expect(done.state).toBe('done');
    const second = (await call('/v1/moonlight/wishes', { text: 'one more picture of a pond' })).json as Wish;
    expect((await shiftIs('budget_spent')).shift.reason).toMatch(/tonight's 2 jobs are started/);
    // Morning: what was not reached stays on the list for the next night.
    server.clock.now = at(4, 6, 1);
    service().tick();
    await service().settled();
    const left = (await status()).wishes.find((w) => w.id === second.id);
    expect(left).toMatchObject({ state: 'waiting', night: null });
    await call(`/v1/moonlight/wishes/${second.id}`, undefined, 'DELETE');
    await call('/v1/moonlight/settings', { max_jobs: 80 }, 'PATCH', admin);
  }, 120_000);

  it('"Run now" bakes a recipe wish outside the window; "Surprise me" riffs on favourites; nobody-kept results expire', async () => {
    server.clock.now = at(5, 14);
    expect((await call('/v1/moonlight/run-now', {})).status).toBe(403);
    const recipe = (await call('/v1/recipes', { recipe: { name: 'Night sticker', blanks: [{ name: 'input', label: 'The sticker' }], steps: [{ id: 'paint', kind: 'image', settings: { prompt: '{{input}}' } }, { id: 'cutout', kind: 'cutout', settings: { image: '{{steps.paint.result}}' } }] } })).json as Recipe;
    const wish = (await call('/v1/moonlight/wishes', { text: 'Night sticker: a fox', request: { type: 'recipe', recipe_id: recipe.id, inputs: { input: 'a fox' } } })).json as Wish;
    expect(wish.estimate.jobs).toBe(2);
    const started = await call('/v1/moonlight/run-now', {}, 'POST', admin);
    expect(started.status, started.text).toBe(200);
    const done = await wishIs(wish.id, ['done', 'failed']);
    expect(done.state, done.message ?? '').toBe('done');
    await until(async () => (service().tick(), (await status()).shift.night === null), 'the forced shift to end');
    await service().settled();
    const night = (await trayOf()).find((entry) => entry.night === '2026-12-05')!;
    expect(night.items.map((item) => item.kind).sort()).toEqual(['cutout', 'image']);
    const run = server.app.ctx.db.get('SELECT trigger, priority, state FROM recipe_runs WHERE recipe_id = ?', recipe.id);
    expect(run).toMatchObject({ trigger: 'moonlight', priority: 'batch', state: 'succeeded' });

    // Surprise me: a night with an empty list makes new takes on starred results.
    const star = night.items.find((item) => item.kind === 'image')!.job_id;
    await call(`/v1/jobs/${star}`, { favorite: true }, 'PATCH');
    expect((await call('/v1/moonlight/prefs', { surprise_me: true }, 'PUT')).json).toEqual({ surprise_me: true });
    expect((await status()).surprise).toEqual({ allowed: true, on: true });
    server.clock.now = at(6, 1, 5);
    const surprised = await until(async () => {
      service().tick();
      const row = server.app.ctx.db.get("SELECT id, state, job_ids FROM moonlight_wishes WHERE source = 'surprise' AND state = 'done'") as { id: string; job_ids: string } | undefined;
      return row ?? null;
    }, 'the surprise wish', 40_000);
    const takes = JSON.parse(surprised.job_ids) as string[];
    expect(takes).toHaveLength(1);
    expect(server.generators.jobs!.get(takes[0]!)!.params.public.prompt).toBe('a fox');
    server.clock.now = at(6, 6, 30);
    service().tick();
    await service().settled();

    // Expiry: results nobody kept or tossed for `expire_days` are deleted; kept ones never.
    await call('/v1/moonlight/tray/verdict', { items: [{ job_id: star, verdict: 'keep' }] });
    server.app.ctx.db.run('UPDATE moonlight_items SET created_at = created_at - 20 * 86400');
    const removed = service().sweep();
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(server.generators.jobs!.get(star)).not.toBeNull();
    expect(server.generators.jobs!.get(takes[0]!)).toBeNull();
    const kept = (await trayOf()).flatMap((entry) => entry.items);
    expect(kept.every((item) => item.verdict === 'kept')).toBe(true);
  }, 150_000);
});
