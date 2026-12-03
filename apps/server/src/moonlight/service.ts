import {
  MOONLIGHT_DEFAULT_COST, MOONLIGHT_LIMITS, MoonlightConfigSchema, ThermalConfigSchema, WishCreateSchema, formatGpuTime, guessWish, moonlightNight, nextMoonlightStart, quietHoursActive,
  systemTimeZone, type JobKind, type MoonlightConfig, type MoonlightShiftState, type MoonlightStatus, type RecipeDoc, type RecipeRun, type Scope, type TrayItem, type TrayNight,
  type Wish, type WishEstimate, type WishRequest, type WishSource,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import { channelHooks } from '../channels/hooks.js';
import type { AppContext } from '../context.js';
import { JOB_NOT_HIDDEN } from '../db/job-sql.js';
import type { GeneratorsExtension, JobRecord } from '../generators/index.js';
import type { Caller } from '../generators/kinds.js';
import { ApiError, toApiError } from '../http/errors.js';
import { chatFileOf, type ChatFile } from '../recipes/files.js';
import { recipeHooks } from '../recipes/hooks.js';
import { identityOf, ownerName, principalFor } from '../recipes/identity.js';
import { KEEP } from '../recipes/lineage.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { judge, planTextWish, type Candidate, type Unit } from './plan.js';
import type { ItemRow, MoonlightStore, NightRow, WishRow } from './store.js';

/**
 * Moonlight Shift (docs/MOONLIGHT.md): the wish list, the night runner, the judge and the breakfast tray.
 *
 * The runner is a timer in the server, not an agent session: at the owner's hour it works through the waiting wishes
 * one after another, each wish's jobs created in process as the person who left it (their scopes, quota and
 * accounting) and always in the `batch` queue class, so a person's own request goes first and batch work is the
 * first the pool gives up. It starts nothing new while someone has a job of their own waiting or running, during the
 * thermal quiet hours (unless told otherwise), past the night's GPU-time budget or job cap, or after the window
 * closes; a job that is already running is never cut off. In the morning each person's results are in a dated
 * library collection, the vision model's favourites are marked, and a message goes to their linked chats.
 */

const KIND_SCOPE: Record<string, Scope> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video' };
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const TICK_MS = 30_000;
const SWEEP_EVERY_S = 3600;
const TRAY_NIGHTS = 14;
/** Kinds whose results the judge can look at, and the file it looks at. */
const JUDGE_FILE: Record<string, string> = { image: 'image.png', cutout: 'image.png', video: 'poster.jpg', '3d': 'thumb.jpg' };
const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

export interface MoonlightServiceOptions {
  ctx: AppContext;
  store: MoonlightStore;
  generators: () => GeneratorsExtension | null;
  /** Test hooks: the clock (epoch ms) and the tick interval (0: no timer, tests call `tick`). */
  now?: () => number;
  tickMs?: number;
}

interface LiveWish {
  row: WishRow;
  units: Unit[];
  planned: boolean;
  planning: boolean;
  /** Job ids and recipe-run ids in flight. */
  inflight: Set<string>;
  made: number;
  failed: number;
  note: string | null;
}

interface Shift {
  night: NightRow;
  /** Started with "Run now": the clock does not end it, an empty list does. */
  forced: boolean;
  stop: boolean;
  wishes: Map<string, LiveWish>;
  state: MoonlightShiftState;
  reason: string;
  closing: boolean;
}

let warned: unknown = null;

/** The validated `config.moonlight` section; an invalid edit keeps the defaults. */
export function moonlightConfig(ctx: Pick<AppContext, 'config' | 'log'>): MoonlightConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).moonlight;
  const parsed = MoonlightConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.moonlight is invalid; using the defaults');
  }
  return MoonlightConfigSchema.parse({});
}

export class MoonlightService {
  private readonly ctx: AppContext;
  private readonly store: MoonlightStore;
  private shift: Shift | null = null;
  private timer: NodeJS.Timeout | null = null;
  private detach: (() => void)[] = [];
  /** Job or run id → wish id. */
  private readonly owners = new Map<string, string>();
  private readonly abort = new AbortController();
  private lastSweep = 0;
  /** The night the owner ended with Stop (the clock does not start it again). */
  private stoppedNight: string | null = null;
  private stopping = false;
  private costCache: { at: number; costs: Map<string, { gpu_s: number; n: number }> } | null = null;
  /** Morning work (judge, collection, message) still going; `stop` and tests wait for it. */
  private mornings: Promise<void> = Promise.resolve();

  constructor(private readonly options: MoonlightServiceOptions) {
    this.ctx = options.ctx;
    this.store = options.store;
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  cfg(): MoonlightConfig {
    return moonlightConfig(this.ctx);
  }

  private parts() {
    const ext = this.options.generators();
    if (!ext?.api || !ext.jobs) throw new ApiError(503, 'model_unavailable', 'The generators are not running on this server');
    return { api: ext.api, jobs: ext.jobs, library: ext.library };
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  start(): void {
    const jobs = this.options.generators()?.jobs;
    if (jobs) {
      const onEvent = (id: string, event: { type: string }): void => {
        if (event.type === 'done' && this.owners.has(id)) this.jobEnded(id);
      };
      jobs.on('event', onEvent);
      this.detach.push(() => jobs.off('event', onEvent));
    }
    const recipes = recipeHooks(this.ctx).get();
    if (recipes) this.detach.push(recipes.onChange((run) => this.runChanged(run)));
    // A night the previous process was in the middle of: its wishes' jobs carry on; what was not started is dropped.
    const open = this.store.openNight();
    if (open) this.resume(open);
    const every = this.options.tickMs ?? TICK_MS;
    if (every > 0) {
      this.timer = setInterval(() => this.tick(), every);
      this.timer.unref();
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
    for (const off of this.detach) off();
    await this.mornings.catch(() => undefined);
  }

  /** For tests: resolves when the morning work of every closed night is done. */
  settled(): Promise<void> {
    return this.mornings;
  }

  // ---- estimates ------------------------------------------------------------------------------------------

  /** Mean GPU seconds of this server's last finished jobs of each kind (cached ten minutes). */
  private costs(): Map<string, { gpu_s: number; n: number }> {
    const now = nowS();
    if (this.costCache && now - this.costCache.at < 600) return this.costCache.costs;
    const costs = new Map<string, { gpu_s: number; n: number }>();
    try {
      for (const kind of Object.keys(MOONLIGHT_DEFAULT_COST)) {
        const jobKind = kind === 'speech' ? 'voice' : kind;
        const row = this.ctx.db.get<{ s: number | null; n: number }>(
          `SELECT AVG(d) AS s, COUNT(*) AS n FROM (SELECT finished_at - started_at AS d FROM jobs WHERE kind = ? AND state = 'succeeded' AND started_at IS NOT NULL AND finished_at IS NOT NULL AND ${JOB_NOT_HIDDEN} ORDER BY finished_at DESC LIMIT 30)`,
          jobKind,
        );
        if (row && row.n >= 3 && row.s !== null && row.s > 0) costs.set(kind, { gpu_s: row.s * this.gpusOf(jobKind), n: row.n });
      }
    } catch {
      /* no jobs table (the generators are not installed): the rules of thumb stand */
    }
    this.costCache = { at: now, costs };
    return costs;
  }

  private gpusOf(model: string): number {
    const spec = this.options.generators()?.api?.pool.model(model) as { gpus_per_replica?: number } | undefined;
    return Math.max(1, spec?.gpus_per_replica ?? (model === 'video' ? 2 : 1));
  }

  /** Watts one busy card draws: the setting, else the power cap of the thermal profile in force at night. */
  private watts(): number {
    const cfg = this.cfg();
    if (cfg.watts_per_gpu) return cfg.watts_per_gpu;
    const thermal = ThermalConfigSchema.safeParse((this.ctx.config.value as Record<string, unknown>).thermal ?? {});
    if (!thermal.success) return 185;
    const profile = thermal.data.quiet_hours.enabled && cfg.run_in_quiet_hours ? thermal.data.quiet_hours.profile : thermal.data.profile;
    return thermal.data.profiles[profile].power_cap_w;
  }

  private sum(parts: { kind: string; count: number }[]): WishEstimate {
    const costs = this.costs();
    let gpu = 0;
    let disk = 0;
    let jobs = 0;
    let measured = true;
    for (const part of parts) {
      const fallback = MOONLIGHT_DEFAULT_COST[part.kind] ?? { gpu_s: 60, disk_mb: 5 };
      const known = costs.get(part.kind);
      if (!known && fallback.gpu_s > 0) measured = false;
      gpu += (known?.gpu_s ?? fallback.gpu_s) * part.count;
      disk += fallback.disk_mb * part.count;
      if (part.kind !== 'llm' && part.kind !== 'assemble') jobs += part.count;
    }
    return { jobs, gpu_s: Math.round(gpu), kwh: Math.round(((gpu * this.watts()) / 3_600_000) * 1000) / 1000, disk_mb: Math.round(disk), basis: measured && parts.length > 0 ? 'history' : 'default' };
  }

  private recipeParts(doc: RecipeDoc): { kind: string; count: number }[] {
    return doc.steps.map((step) => ({ kind: step.kind, count: typeof step.settings.variations === 'number' ? Math.max(1, Math.min(step.settings.variations, 4)) : 1 }));
  }

  /** What a wish would cost, before it is left (`POST /v1/moonlight/estimate`) and when it is. */
  estimate(principal: Principal, text: string, request: WishRequest): WishEstimate {
    const cfg = this.cfg();
    if (request.type === 'job') {
      const variations = typeof request.body.variations === 'number' ? Math.max(1, Math.min(request.body.variations, 4)) : 1;
      return this.sum([{ kind: request.kind, count: variations }]);
    }
    if (request.type === 'recipe') {
      const recipes = recipeHooks(this.ctx).get();
      if (!recipes) throw new ApiError(503, 'model_unavailable', 'recipes are not available on this server');
      return this.sum(this.recipeParts(recipes.get(principal, request.recipe_id).recipe));
    }
    const guess = guessWish(text);
    const count = Math.min(guess.count, cfg.max_jobs_per_wish);
    if (guess.kind === '3d' && !guess.from_starred) return this.sum([{ kind: 'image', count }, { kind: 'cutout', count }, { kind: '3d', count }]);
    return this.sum([{ kind: guess.kind, count }, ...(count > 1 || guess.kind !== 'image' ? [{ kind: 'llm', count: 1 }] : [])]);
  }

  // ---- wishes ---------------------------------------------------------------------------------------------

  private wishView(row: WishRow): Wish {
    const request: Wish['request'] = row.request.type === 'job' ? { type: 'job', kind: row.request.kind } : row.request.type === 'recipe' ? { type: 'recipe', recipe_id: row.request.recipe_id } : { type: 'text' };
    return {
      id: row.id, text: row.text, note: row.note, request, source: row.source, state: row.state, estimate: row.estimate, night: row.night, job_ids: row.job_ids, message: row.message,
      owner_name: ownerName(this.ctx, row.owner), created_at: row.created_at, finished_at: row.finished_at,
    };
  }

  addWish(principal: Principal, input: unknown, source: WishSource): Wish {
    const parsed = WishCreateSchema.parse(input);
    const cfg = this.cfg();
    const identity = identityOf(principal);
    if (this.store.countWaiting(identity.owner) >= cfg.max_wishes_per_owner) throw new ApiError(409, 'conflict', `Your wish list is full (${cfg.max_wishes_per_owner} wishes). Remove one, or wait for tonight.`);
    const request = parsed.request;
    if (request.type === 'job') {
      const scope = KIND_SCOPE[request.kind] as Scope;
      if (!principalAllows(principal, scope)) throw new ApiError(403, 'scope_denied', `This wish needs the ${scope} scope, which this credential does not have`);
      if (JSON.stringify(request.body).length > MOONLIGHT_LIMITS.maxRequestBytes) throw new ApiError(413, 'payload_too_large', 'The pictures in this request are too large to keep until tonight: use a picture from your library instead of an upload');
    }
    const estimate = this.estimate(principal, parsed.text, request);
    const row: WishRow = {
      id: `wsh_${randomId(16)}`, ...identity, text: parsed.text, note: parsed.note ?? null, request, source, state: 'waiting', estimate, night: null, job_ids: [], message: null, created_at: nowS(), finished_at: null,
    };
    this.store.insertWish(row);
    this.ctx.audit.record({ action: 'moonlight.wish', actor: principal, target: row.id, detail: { source, type: request.type } });
    return this.wishView(row);
  }

  /** Take a waiting wish off the list (a wish the shift is working on is stopped: its jobs are cancelled). */
  async removeWish(principal: Principal, id: string): Promise<void> {
    const row = /^wsh_[A-Za-z0-9]{8,40}$/.test(id) ? this.store.wish(id) : null;
    if (!row || (row.owner !== principalActor(principal) && !isAdmin(principal))) throw new ApiError(404, 'not_found', 'Unknown wish');
    const live = this.shift?.wishes.get(id);
    if (live) {
      live.units = [];
      live.planned = true;
      await this.cancelInflight(live);
      this.finishWish(live, 'cancelled', 'removed from the list');
      return;
    }
    if (row.state === 'waiting') this.store.deleteWish(id);
    else throw new ApiError(409, 'conflict', 'This wish has already run: its results are on the tray');
  }

  private window(cfg: MoonlightConfig): MoonlightStatus['window'] {
    const now = this.nowMs();
    const zone = cfg.timezone ?? systemTimeZone();
    const open = moonlightNight(cfg, now).open;
    const next = nextMoonlightStart(cfg, now);
    return { start: cfg.start, end: cfg.end, zone, next_start: next === null ? null : Math.round(next / 1000), open };
  }

  status(principal: Principal): MoonlightStatus {
    const cfg = this.cfg();
    const owner = principalActor(principal);
    const wishes = this.store.wishes(owner, ['waiting', 'running']).map((row) => this.wishView(this.shift?.wishes.get(row.id)?.row ?? row));
    const waiting = wishes.filter((wish) => wish.state === 'waiting');
    const total: WishEstimate = waiting.reduce<WishEstimate>((sum, wish) => ({ jobs: sum.jobs + wish.estimate.jobs, gpu_s: sum.gpu_s + wish.estimate.gpu_s, kwh: Math.round((sum.kwh + wish.estimate.kwh) * 1000) / 1000, disk_mb: sum.disk_mb + wish.estimate.disk_mb, basis: sum.basis === 'history' && wish.estimate.basis === 'history' ? 'history' : 'default' }), { jobs: 0, gpu_s: 0, kwh: 0, disk_mb: 0, basis: 'history' });
    const window = this.window(cfg);
    const shift = this.shift;
    const idleReason = !cfg.enabled ? 'the night shift is turned off' : window.next_start ? `waiting for ${cfg.start}` : 'no night is scheduled';
    return {
      enabled: cfg.enabled,
      window,
      shift: shift ? { state: shift.state, reason: shift.reason, night: shift.night.night, jobs_started: shift.night.jobs_started, gpu_s_used: Math.round(shift.night.gpu_s) } : { state: cfg.enabled ? 'idle' : 'off', reason: idleReason, night: null, jobs_started: 0, gpu_s_used: 0 },
      total,
      limits: { max_gpu_hours: cfg.max_gpu_hours, max_jobs: cfg.max_jobs, max_wishes: cfg.max_wishes_per_owner },
      surprise: { allowed: cfg.allow_surprise, on: cfg.allow_surprise && this.store.surprise(owner) },
      can_configure: isAdmin(principal),
      wishes,
    };
  }

  setSurprise(principal: Principal, on: boolean): { surprise_me: boolean } {
    if (on && !this.cfg().allow_surprise) throw new ApiError(409, 'conflict', 'The owner of this server has turned "Surprise me" off');
    this.store.setSurprise(identityOf(principal), on);
    return { surprise_me: on };
  }

  // ---- the night ------------------------------------------------------------------------------------------

  /** Owner: start a shift now, whatever the clock says. It ends when the list is done (or with Stop). */
  runNow(): MoonlightStatus['shift'] {
    this.parts();
    this.stoppedNight = null;
    if (!this.shift) this.open(moonlightNight(this.cfg(), this.nowMs()).night, true);
    else this.shift.stop = false;
    this.tick();
    const shift = this.shift as Shift | null;
    return shift ? { state: shift.state, reason: shift.reason, night: shift.night.night, jobs_started: shift.night.jobs_started, gpu_s_used: Math.round(shift.night.gpu_s) } : { state: 'idle', reason: 'the wish list is empty', night: null, jobs_started: 0, gpu_s_used: 0 };
  }

  /** Owner: end tonight's shift now. Running jobs finish; waiting ones are cancelled; unreached wishes stay listed. */
  stopNow(): void {
    if (this.shift) {
      this.shift.stop = true;
      this.stoppedNight = this.shift.night.night;
      this.tick();
    }
  }

  private open(night: string, forced: boolean): void {
    const existing = this.store.night(night);
    const row: NightRow = existing ? { ...existing, finished_at: null } : { night, started_at: nowS(), finished_at: null, jobs_started: 0, gpu_s: 0, collections: {} };
    this.store.saveNight(row);
    this.shift = { night: row, forced, stop: false, wishes: new Map(), state: 'working', reason: 'starting', closing: false };
    this.ctx.log.info({ night, forced }, 'moonlight: the night shift starts');
    if (!existing) this.surprise();
  }

  /** Pick a night up after a restart: jobs that were going are followed to their end; unstarted work is dropped. */
  private resume(night: NightRow): void {
    const jobs = this.options.generators()?.jobs;
    this.shift = { night, forced: false, stop: false, wishes: new Map(), state: 'working', reason: 'picking up after a restart', closing: false };
    for (const light of this.store.wishes(null, ['running'])) {
      const row = this.store.wish(light.id);
      if (!row) continue;
      const live: LiveWish = { row, units: [], planned: true, planning: false, inflight: new Set(), made: 0, failed: 0, note: 'the server restarted during the night' };
      for (const id of row.job_ids) {
        const record = jobs?.get(id);
        if (record && !TERMINAL.has(record.state)) {
          live.inflight.add(id);
          this.owners.set(id, row.id);
        } else if (record?.state === 'succeeded') {
          live.made += 1;
          this.addItem(live, record);
        }
      }
      this.shift.wishes.set(row.id, live);
    }
  }

  /** "Surprise me": for each person who asked, on a night with nothing on their list, new takes on recent favourites. */
  private surprise(): void {
    const cfg = this.cfg();
    if (!cfg.allow_surprise) return;
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return;
    for (const identity of this.store.surpriseOwners()) {
      if (this.store.countWaiting(identity.owner) > 0) continue;
      try {
        const principal = principalFor(this.ctx, identity);
        const favourites = jobs.list({ principal, kinds: ['image', 'sound', 'music', 'video'], favorites: true, owner: 'me', limit: cfg.surprise_jobs, offset: 0 }).jobs.filter((job) => principalAllows(principal, KIND_SCOPE[job.kind] as Scope));
        if (favourites.length === 0) continue;
        const row: WishRow = {
          id: `wsh_${randomId(16)}`, ...identity, text: 'Surprise me: new takes on my recent favourites', note: null, request: { type: 'text' }, source: 'surprise', state: 'waiting',
          estimate: this.sum(favourites.map((job) => ({ kind: job.kind, count: 1 }))), night: null, job_ids: [], message: null, created_at: nowS(), finished_at: null,
        };
        this.store.insertWish(row);
        const units: Unit[] = favourites.map((job) => {
          const kind = job.kind as 'image' | 'sound' | 'music' | 'video';
          const body: Record<string, unknown> = {};
          for (const key of KEEP[kind]) if (job.params.public[key] !== undefined && job.params.public[key] !== null) body[key] = job.params.public[key];
          if (kind === 'image') body.seed = null;
          const name = typeof job.params.meta.name === 'string' && job.params.meta.name ? `${job.params.meta.name} (new take)`.slice(0, 80) : undefined;
          return { t: 'job', kind, body: { ...body, ...(name ? { name } : {}) } };
        });
        this.shift?.wishes.set(row.id, { row, units, planned: true, planning: false, inflight: new Set(), made: 0, failed: 0, note: null });
      } catch (error) {
        this.ctx.log.info({ owner: identity.owner, err: errorMessage(error) }, 'moonlight: no surprise for this account tonight');
      }
    }
  }

  private inflight(): number {
    let count = 0;
    for (const wish of this.shift?.wishes.values() ?? []) count += wish.inflight.size + (wish.planning ? 1 : 0);
    return count;
  }

  /** Someone has a job of their own waiting or running (anything that is not batch work). */
  private peopleBusy(): boolean {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return false;
    return jobs.activeJobs().some(({ record }) => record.cls !== 'batch' && !this.owners.has(record.id) && record.params.meta.moonlight === undefined);
  }

  private quiet(cfg: MoonlightConfig): boolean {
    if (cfg.run_in_quiet_hours) return false;
    const thermal = ThermalConfigSchema.safeParse((this.ctx.config.value as Record<string, unknown>).thermal ?? {});
    return thermal.success && thermal.data.enabled !== false && quietHoursActive(thermal.data.quiet_hours, this.nowMs());
  }

  private set(state: MoonlightShiftState, reason: string): void {
    if (this.shift) Object.assign(this.shift, { state, reason });
  }

  /** One pass of the runner. Called by the timer, after every job that ends, and by tests. */
  tick(): void {
    if (this.stopping) return;
    const cfg = this.cfg();
    const now = this.nowMs();
    const win = moonlightNight(cfg, now);
    if (nowS() - this.lastSweep > SWEEP_EVERY_S) {
      this.lastSweep = nowS();
      this.sweep();
    }
    if (!this.shift) {
      if (!cfg.enabled || !win.open || !this.options.generators()?.jobs) return;
      // A night the owner stopped is not started again by the clock.
      if (this.stoppedNight === win.night) return;
      this.open(win.night, false);
    }
    const shift = this.shift as Shift;
    if (shift.closing) return;
    // New wishes join the night while it is going.
    for (const light of this.store.wishes(null, ['waiting'])) {
      if (shift.wishes.has(light.id)) continue;
      const row = this.store.wish(light.id);
      if (row) shift.wishes.set(row.id, { row, units: [], planned: false, planning: false, inflight: new Set(), made: 0, failed: 0, note: null });
    }
    const pending = [...shift.wishes.values()].filter((wish) => !wish.planned || wish.units.length > 0);
    const over = shift.stop || !cfg.enabled || (shift.forced ? pending.length === 0 && this.inflight() === 0 : !(win.open && win.night === shift.night.night));
    if (over) {
      this.wind(shift, shift.stop ? 'stopped by the owner' : !cfg.enabled ? 'the night shift was turned off' : shift.forced ? 'the list is done' : `it is past ${cfg.end}`);
      return;
    }
    this.settle(shift);
    const budget = cfg.max_gpu_hours * 3600;
    if (shift.night.gpu_s >= budget) return this.set('budget_spent', `tonight's ${cfg.max_gpu_hours} GPU hours are used`);
    if (shift.night.jobs_started >= cfg.max_jobs) return this.set('budget_spent', `tonight's ${cfg.max_jobs} jobs are started`);
    if (this.quiet(cfg)) return this.set('quiet_hours', 'waiting: thermal quiet hours are in force');
    if (cfg.yield_to_people && this.peopleBusy()) return this.set('yielding', 'paused: someone is using the GPUs');
    // One wish after another: the first that still has work gets the free places.
    for (const wish of shift.wishes.values()) {
      if (this.inflight() >= cfg.parallel || shift.night.jobs_started >= cfg.max_jobs) break;
      if (wish.planned && wish.units.length === 0) continue;
      if (!wish.planned) {
        if (!wish.planning) this.plan(shift, wish);
        break;
      }
      while (wish.units.length > 0 && this.inflight() < cfg.parallel && shift.night.jobs_started < cfg.max_jobs) this.startUnit(shift, wish, wish.units.shift() as Unit);
      if (wish.units.length > 0) break;
    }
    this.settle(shift);
    const left = [...shift.wishes.values()].some((wish) => !wish.planned || wish.units.length > 0 || wish.inflight.size > 0);
    this.set(left ? 'working' : 'idle', left ? `working through ${shift.wishes.size} wish${shift.wishes.size === 1 ? '' : 'es'}` : shift.forced ? 'the list is done' : `the list is done; new wishes still run until ${cfg.end}`);
    if (!left && shift.forced) this.tick();
  }

  /** Close wishes whose work is all done. */
  private settle(shift: Shift): void {
    for (const wish of shift.wishes.values()) {
      if (wish.row.state === 'done' || wish.row.state === 'failed' || wish.row.state === 'cancelled') continue;
      if (wish.planned && wish.units.length === 0 && wish.inflight.size === 0 && !wish.planning) this.finishWish(wish, wish.made > 0 ? 'done' : 'failed', null);
    }
  }

  private finishWish(wish: LiveWish, state: 'done' | 'failed' | 'cancelled', why: string | null): void {
    const parts = [why, wish.note, wish.failed > 0 ? `${wish.made} made, ${wish.failed} did not work` : null].filter(Boolean);
    Object.assign(wish.row, { state, message: parts.length ? parts.join('; ').slice(0, 400) : null, finished_at: nowS() });
    this.store.updateWish(wish.row.id, { state, message: wish.row.message, finished_at: wish.row.finished_at, job_ids: wish.row.job_ids });
  }

  private begin(shift: Shift, wish: LiveWish): void {
    if (wish.row.state === 'running') return;
    Object.assign(wish.row, { state: 'running', night: shift.night.night });
    this.store.updateWish(wish.row.id, { state: 'running', night: shift.night.night });
  }

  /** Work out what a wish becomes (a wish in words may ask the language model for prompts). */
  private plan(shift: Shift, wish: LiveWish): void {
    wish.planning = true;
    this.begin(shift, wish);
    const cfg = this.cfg();
    void (async () => {
      const principal = principalFor(this.ctx, wish.row);
      const request = wish.row.request;
      if (request.type === 'job') {
        wish.units = [{ t: 'job', kind: request.kind, body: request.body }];
      } else if (request.type === 'recipe') {
        wish.units = [{ t: 'recipe', recipe_id: request.recipe_id, inputs: request.inputs }];
      } else {
        const { jobs } = this.parts();
        const starred = (): string[] => jobs.list({ principal, kinds: ['image', 'cutout'], favorites: true, owner: 'me', limit: cfg.max_jobs_per_wish, offset: 0 }).jobs.map((job) => job.id);
        const planned = await planTextWish(this.ctx, principal, wish.row, cfg.max_jobs_per_wish, starred, this.abort.signal);
        wish.units = planned.units;
        wish.note = planned.note;
      }
    })()
      .catch((error: unknown) => {
        wish.units = [];
        wish.note = `it could not be planned: ${toApiError(error).message}`;
      })
      .finally(() => {
        wish.planning = false;
        wish.planned = true;
        if (!this.stopping) this.tick();
      });
  }

  private startUnit(shift: Shift, wish: LiveWish, unit: Unit): void {
    this.begin(shift, wish);
    const tag = { moonlight: { wish: wish.row.id, night: shift.night.night } };
    try {
      const principal = principalFor(this.ctx, wish.row);
      const { api, jobs } = this.parts();
      const caller: Caller = { principal, cls: jobs.classFor(principal, 'batch') };
      if (unit.t === 'recipe') {
        const recipes = recipeHooks(this.ctx).get();
        if (!recipes) throw new Error('recipes are not available on this server');
        const run = unit.recipe_id ? recipes.startById(principal, unit.recipe_id, unit.inputs, { trigger: 'moonlight', priority: 'batch', meta: tag }) : recipes.startRun(principal, null, unit.doc as RecipeDoc, unit.inputs, { trigger: 'moonlight', priority: 'batch', meta: tag });
        wish.inflight.add(run.id);
        this.owners.set(run.id, wish.row.id);
        shift.night.jobs_started += run.steps.filter((step) => step.kind !== 'llm' && step.kind !== 'assemble').length;
        this.store.saveNight(shift.night);
        return;
      }
      const kind: JobKind = unit.t === 'from_image' ? '3d' : unit.kind;
      const scope = KIND_SCOPE[kind] as Scope;
      if (!principalAllows(principal, scope)) throw new ApiError(403, 'scope_denied', `this needs the ${scope} scope, which the account no longer has`);
      // Creating a 3D job reads its picture first: hold the place meanwhile.
      const holder = `pending_${randomId(8)}`;
      wish.inflight.add(holder);
      void this.create(api, caller, principal, unit)
        .then((records) => {
          for (const record of records) {
            jobs.patchMeta(record, tag);
            wish.inflight.add(record.id);
            wish.row.job_ids.push(record.id);
            this.owners.set(record.id, wish.row.id);
          }
          this.store.updateWish(wish.row.id, { job_ids: wish.row.job_ids });
          shift.night.jobs_started += records.length;
          this.store.saveNight(shift.night);
          // A job that ended before it was noted here.
          for (const record of records) if (TERMINAL.has(jobs.get(record.id)?.state ?? 'failed')) this.jobEnded(record.id);
        })
        .catch((error: unknown) => this.unitFailed(wish, unit, error))
        .finally(() => wish.inflight.delete(holder));
    } catch (error) {
      this.unitFailed(wish, unit, error);
    }
  }

  private unitFailed(wish: LiveWish, unit: Unit, error: unknown): void {
    const failure = toApiError(error);
    // A full queue is not the wish's fault: the unit goes back and is tried again on a later pass.
    if (failure.code === 'rate_limited' && !this.shift?.closing) {
      wish.units.unshift(unit);
      return;
    }
    wish.failed += 1;
    wish.note = failure.message.slice(0, 300);
    if (!this.stopping) setTimeout(() => this.tick(), 0).unref();
  }

  private async create(api: NonNullable<GeneratorsExtension['api']>, caller: Caller, principal: Principal, unit: Exclude<Unit, { t: 'recipe' }>): Promise<JobRecord[]> {
    if (unit.t === 'from_image') {
      const source = api.job(principal, unit.job_id, ['image', 'cutout'], 'The starred picture was deleted');
      const file = api.jobs.file(source, 'image.png');
      if (!file) throw new ApiError(409, 'conflict', 'The starred picture has no file any more');
      const name = typeof source.params.meta.name === 'string' && source.params.meta.name ? source.params.meta.name : String(source.params.public.prompt ?? 'Picture').slice(0, 60);
      // A picture with a background is cut out first, as the image studio's "make 3D" does.
      let picture = file;
      let parent = source.id;
      if (source.kind !== 'cutout' && source.params.meta.has_alpha !== true) {
        const cutout = await api.jobs.wait(api.gen.cutout(caller, { record: source }).id, 300_000);
        const cut = cutout.state === 'succeeded' ? api.jobs.file(cutout, 'image.png') : null;
        if (cut) {
          picture = cut;
          parent = cutout.id;
          api.jobs.patchMeta(cutout, { hidden: true });
        }
      }
      const made = await api.gen.assets(caller, { name }, [picture]);
      for (const job of made) api.jobs.patchMeta(job, { parent_id: parent });
      return made;
    }
    const body = { ...unit.body };
    switch (unit.kind) {
      case 'image': return api.gen.images(caller, body);
      case 'cutout': return [api.gen.cutout(caller, typeof body.image_id === 'string' ? { record: api.job(principal, body.image_id, ['image', 'cutout'], 'Unknown image id') } : { image: body.image })];
      case '3d': return api.gen.assets(caller, body);
      case 'sound': return api.gen.sounds(caller, body);
      case 'music': {
        const songs = api.gen.music(caller, body, { engine: api.config().music_engine, variations: typeof body.variations === 'number' ? Math.max(1, Math.min(Math.trunc(body.variations), 4)) : 1 });
        api.covers?.afterSongs(caller, songs, body);
        return songs;
      }
      case 'video': return api.gen.videos(caller, body);
    }
  }

  private addItem(wish: LiveWish, record: JobRecord): void {
    if (record.params.meta.hidden === true) return;
    this.store.addItem({ job_id: record.id, wish_id: wish.row.id, owner: wish.row.owner, night: wish.row.night ?? this.shift?.night.night ?? '', top_pick: false, pick_reason: null, verdict: null, created_at: nowS() });
  }

  private spent(record: JobRecord): number {
    return record.startedAt && record.finishedAt ? Math.max(0, record.finishedAt - record.startedAt) * this.gpusOf(record.model) : 0;
  }

  private jobEnded(id: string): void {
    const shift = this.shift;
    const wish = shift?.wishes.get(this.owners.get(id) ?? '');
    const record = this.options.generators()?.jobs?.get(id);
    this.owners.delete(id);
    if (!shift || !wish || !wish.inflight.delete(id)) return;
    if (record?.state === 'succeeded') {
      wish.made += 1;
      this.addItem(wish, record);
    } else if (record?.state !== 'cancelled') {
      wish.failed += 1;
      if (record?.error?.message) wish.note = record.error.message.slice(0, 300);
    }
    if (record) shift.night.gpu_s += this.spent(record);
    this.store.saveNight(shift.night);
    if (!this.stopping) this.tick();
  }

  /** A recipe run of a wish changed: when it stops, its results go on the tray. */
  private runChanged(run: RecipeRun): void {
    const shift = this.shift;
    const wish = shift?.wishes.get(this.owners.get(run.id) ?? '');
    if (!shift || !wish || run.state === 'running') return;
    this.owners.delete(run.id);
    if (!wish.inflight.delete(run.id)) return;
    const jobs = this.options.generators()?.jobs;
    const made = run.steps.flatMap((step) => (step.state === 'done' && step.result ? [step.result] : []));
    for (const step of run.steps) for (const id of step.job_ids) {
      const record = jobs?.get(id);
      if (!record) continue;
      shift.night.gpu_s += this.spent(record);
      if (!wish.row.job_ids.includes(id)) wish.row.job_ids.push(id);
      // The step's result (and its other variations) go on the tray; a cut-out on the way to a 3D model does too.
      if (record.state === 'succeeded') this.addItem(wish, record);
    }
    if (run.state === 'succeeded') wish.made += Math.max(1, made.length);
    else {
      wish.failed += 1;
      wish.made += made.length;
      if (run.error) wish.note = run.error.slice(0, 300);
    }
    this.store.updateWish(wish.row.id, { job_ids: wish.row.job_ids });
    this.store.saveNight(shift.night);
    if (!this.stopping) this.tick();
  }

  private async cancelInflight(wish: LiveWish, onlyWaiting = false): Promise<void> {
    const jobs = this.options.generators()?.jobs;
    const recipes = recipeHooks(this.ctx).get();
    for (const id of [...wish.inflight]) {
      if (id.startsWith('run_')) {
        if (!onlyWaiting) await recipes?.cancelById(id);
        continue;
      }
      const record = jobs?.get(id);
      if (!record || !jobs?.isActive(id)) continue;
      if (onlyWaiting && record.state !== 'queued') continue;
      await jobs.cancel(id).catch(() => undefined);
    }
  }

  /** The window closed (or Stop): nothing new starts, waiting jobs are cancelled, running ones finish, then morning. */
  private wind(shift: Shift, why: string): void {
    this.set('finishing', `finishing: ${why}`);
    for (const wish of shift.wishes.values()) {
      if (!wish.planned && !wish.planning) continue;
      if (wish.units.length > 0) {
        const reached = wish.made + wish.failed + wish.inflight.size > 0;
        wish.note = reached ? `stopped when ${why}: ${wish.units.length} of its jobs were not started` : wish.note;
        if (reached) wish.units = [];
      }
    }
    void (async () => {
      for (const wish of shift.wishes.values()) await this.cancelInflight(wish, true);
    })();
    if (this.inflight() > 0) return;
    shift.closing = true;
    for (const wish of shift.wishes.values()) {
      if (wish.row.state === 'done' || wish.row.state === 'failed' || wish.row.state === 'cancelled') continue;
      if (wish.made + wish.failed === 0 && (wish.units.length > 0 || !wish.planned)) {
        // Not reached: it stays on the list for the next night.
        if (wish.row.state === 'running') {
          Object.assign(wish.row, { state: 'waiting', night: null, message: `not reached on the night of ${shift.night.night}; it stays on the list` });
          this.store.updateWish(wish.row.id, { state: 'waiting', night: null, message: wish.row.message });
        }
        continue;
      }
      this.finishWish(wish, wish.made > 0 ? 'done' : 'failed', null);
    }
    shift.night.finished_at = nowS();
    this.store.saveNight(shift.night);
    this.shift = null;
    this.ctx.log.info({ night: shift.night.night, jobs: shift.night.jobs_started, gpu_s: Math.round(shift.night.gpu_s), why }, 'moonlight: the night shift ends');
    const closed = [...shift.wishes.values()].filter((wish) => wish.row.night === shift.night.night);
    this.mornings = this.mornings.then(() => this.morning(shift.night, closed)).catch((error: unknown) => this.ctx.log.warn({ err: error }, 'moonlight: the morning work failed'));
  }

  /** After the night: per person, the judge's picks, the dated collection and the message. */
  private async morning(night: NightRow, wishes: LiveWish[]): Promise<void> {
    const cfg = this.cfg();
    const ext = this.options.generators();
    const jobs = ext?.jobs;
    if (!jobs) return;
    const byOwner = new Map<string, LiveWish[]>();
    for (const wish of wishes) byOwner.set(wish.row.owner, [...(byOwner.get(wish.row.owner) ?? []), wish]);
    for (const [owner, own] of byOwner) {
      const items = this.store.items(owner, night.night);
      if (items.length === 0 && own.every((wish) => wish.row.state !== 'failed')) continue;
      let principal: Principal;
      try {
        principal = principalFor(this.ctx, own[0]?.row as WishRow);
      } catch {
        continue;
      }
      const picks: string[] = [];
      if (cfg.judge) {
        for (const wish of own) {
          if (this.abort.signal.aborted) return;
          const candidates: Candidate[] = [];
          for (const item of items.filter((entry) => entry.wish_id === wish.row.id)) {
            const record = jobs.get(item.job_id);
            const path = record && JUDGE_FILE[record.kind] ? jobs.file(record, JUDGE_FILE[record.kind] as string) : null;
            if (path) candidates.push({ job_id: item.job_id, path });
          }
          for (const pick of await judge(this.ctx, principal, wish.row.text, candidates, cfg.picks_per_wish, this.abort.signal)) {
            this.store.setPick(pick.job_id, pick.reason);
            picks.push(pick.job_id);
          }
        }
      }
      // The dated collection: everything of the night, picks or not.
      try {
        if (ext.library && items.length > 0) {
          const name = `Moonlight · ${night.night}`;
          const existing = (ext.library.listCollections(principal).collections as { id: string; name: string }[]).find((c) => c.name === name);
          const ids = items.map((item) => item.job_id);
          const id = existing ? existing.id : String(ext.library.createCollection(principal, { name, color: 'slate', icon: 'star' }).id);
          ext.library.addItems(principal, id, { ids });
          night.collections[owner] = id;
          this.store.saveNight(night);
        }
      } catch (error) {
        this.ctx.log.info({ owner, err: errorMessage(error) }, 'moonlight: no collection for this night');
      }
      if (cfg.notify) await this.notify(owner, night, own, items, picks).catch(() => undefined);
    }
  }

  private async notify(owner: string, night: NightRow, wishes: LiveWish[], items: ItemRow[], picks: string[]): Promise<void> {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return;
    const done = wishes.filter((wish) => wish.row.state === 'done').length;
    const failed = wishes.filter((wish) => wish.row.state === 'failed');
    const spent = formatGpuTime(night.gpu_s);
    const lines = [`Morning. ${done} wish${done === 1 ? '' : 'es'} done in ${spent} of GPU time: ${items.length} result${items.length === 1 ? '' : 's'} are on your breakfast tray.`];
    for (const wish of wishes) lines.push(`• ${wish.row.text.slice(0, 80)}: ${wish.row.state === 'done' ? `${items.filter((item) => item.wish_id === wish.row.id).length} made` : wish.row.state === 'waiting' ? 'not reached, it stays on the list' : `did not work${wish.row.message ? ` (${wish.row.message.slice(0, 120)})` : ''}`}`);
    if (picks.length) lines.push(`My favourites are attached.`);
    const files: ChatFile[] = [];
    // The judge's picks first; without a judge, the first result of each wish.
    const show = picks.length ? picks : wishes.flatMap((wish) => items.filter((item) => item.wish_id === wish.row.id).slice(0, 1).map((item) => item.job_id));
    for (const id of show.slice(0, 4)) {
      const record = jobs.get(id);
      const file = record ? chatFileOf(jobs, record, typeof record.params.meta.name === 'string' ? record.params.meta.name : undefined) : null;
      if (file) files.push(file);
    }
    const hooks = channelHooks(this.ctx);
    let delivered = await hooks.notify(owner, { title: 'Moonlight Shift', text: lines.join('\n'), level: failed.length && !done ? 'failure' : 'success', files });
    // A key with no chat of its own: the chats of the user who made it, as scheduled tasks do.
    if (delivered === 0 && owner.startsWith('key:')) {
      const createdBy = this.ctx.keys.get(owner.slice(4))?.created_by ?? '';
      if (createdBy.startsWith('user:')) delivered = await hooks.notify(createdBy, { title: 'Moonlight Shift', text: lines.join('\n'), level: 'success', files });
    }
    this.ctx.audit.record({ action: 'moonlight.morning', actor: 'system', target: owner, detail: { night: night.night, results: items.length, picks: picks.length, delivered } });
  }

  // ---- the breakfast tray ---------------------------------------------------------------------------------

  private itemView(item: ItemRow, record: JobRecord | null): TrayItem {
    const name = record?.params.meta.name;
    const prompt = record?.params.public.prompt;
    return {
      job_id: item.job_id, wish_id: item.wish_id, kind: record?.kind ?? 'image', title: typeof name === 'string' && name ? name : typeof prompt === 'string' && prompt ? prompt.slice(0, 80) : (record?.kind ?? 'result'),
      state: record?.state ?? 'deleted', top_pick: item.top_pick, pick_reason: item.pick_reason, verdict: item.verdict, created_at: item.created_at,
    };
  }

  tray(principal: Principal, limit = TRAY_NIGHTS): { nights: TrayNight[] } {
    const owner = principalActor(principal);
    const cfg = this.cfg();
    const jobs = this.options.generators()?.jobs ?? null;
    const nights: TrayNight[] = [];
    for (const night of this.store.nightsOf(owner, Math.max(1, Math.min(limit, 60)))) {
      const rows = this.store.items(owner, night);
      const items: TrayItem[] = [];
      for (const row of rows) {
        const record = jobs?.get(row.job_id) ?? null;
        // A result deleted from the library is off the tray too.
        if (!record) {
          this.store.deleteItem(row.job_id);
          continue;
        }
        items.push(this.itemView(row, record));
      }
      const wishes = this.store.wishesOfNight(owner, night);
      if (items.length === 0 && wishes.length === 0) continue;
      const undecided = items.filter((item) => item.verdict === null);
      const oldest = undecided.reduce<number | null>((min, item) => (min === null || item.created_at < min ? item.created_at : min), null);
      const info = this.store.night(night);
      nights.push({
        night,
        collection_id: info?.collections[owner] ?? null,
        wishes: wishes.map((wish) => ({ id: wish.id, text: wish.text, state: wish.state, message: wish.message, jobs: items.filter((item) => item.wish_id === wish.id).length })),
        items,
        counts: { total: items.length, kept: items.filter((item) => item.verdict === 'kept').length, tossed: 0, undecided: undecided.length, top_picks: items.filter((item) => item.top_pick).length },
        gpu_s: Math.round(info?.gpu_s ?? 0),
        expires_at: cfg.expire_days > 0 && oldest !== null ? oldest + cfg.expire_days * 86_400 : null,
      });
    }
    return { nights };
  }

  private toss(jobId: string): boolean {
    const jobs = this.options.generators()?.jobs;
    const record = jobs?.get(jobId);
    if (record && jobs) {
      if (jobs.isActive(jobId)) return false;
      jobs.remove(record);
    }
    this.store.deleteItem(jobId);
    return true;
  }

  /** Keep or toss results. A tossed result is deleted now, like deleting it in the library. */
  verdict(principal: Principal, entries: { job_id: string; verdict: 'keep' | 'toss' | 'clear' }[]): { kept: number; tossed: number } {
    const owner = principalActor(principal);
    let kept = 0;
    let tossed = 0;
    for (const entry of entries) {
      const item = this.store.item(entry.job_id);
      if (!item || item.owner !== owner) throw new ApiError(404, 'not_found', `${entry.job_id} is not on your tray`);
      if (entry.verdict === 'toss') {
        if (this.toss(item.job_id)) tossed += 1;
      } else {
        this.store.setVerdict(item.job_id, entry.verdict === 'keep' ? 'kept' : null);
        if (entry.verdict === 'keep') kept += 1;
      }
    }
    if (tossed) this.ctx.audit.record({ action: 'moonlight.toss', actor: principal, target: owner, detail: { tossed } });
    return { kept, tossed };
  }

  /** "Keep picks, toss rest" for one night: top picks and anything already kept stay; the rest is deleted. */
  finish(principal: Principal, night: string): { kept: number; tossed: number } {
    const owner = principalActor(principal);
    const items = this.store.items(owner, night);
    if (items.length === 0) throw new ApiError(404, 'not_found', 'Nothing is on the tray for that night');
    if (!items.some((item) => item.top_pick || item.verdict === 'kept')) throw unprocessable('Nothing is marked to keep yet: keep at least one result first, or toss them one by one');
    let kept = 0;
    let tossed = 0;
    for (const item of items) {
      if (item.top_pick || item.verdict === 'kept') {
        this.store.setVerdict(item.job_id, 'kept');
        kept += 1;
      } else if (this.toss(item.job_id)) tossed += 1;
    }
    this.ctx.audit.record({ action: 'moonlight.toss', actor: principal, target: owner, detail: { night, kept, tossed } });
    return { kept, tossed };
  }

  /** Results nobody kept or tossed expire (`moonlight.expire_days`); old finished wishes are forgotten. */
  sweep(): number {
    const cfg = this.cfg();
    let removed = 0;
    if (cfg.expire_days > 0) {
      for (const item of this.store.undecidedBefore(nowS() - cfg.expire_days * 86_400)) {
        try {
          if (this.toss(item.job_id)) removed += 1;
        } catch {
          /* still in use: the next sweep tries again */
        }
      }
      if (removed) this.ctx.log.info({ removed, days: cfg.expire_days }, 'moonlight: results nobody kept were deleted');
    }
    this.store.pruneWishes(nowS() - 60 * 86_400);
    return removed;
  }
}
