import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import {
  ScheduleCreateSchema, SchedulePreviewSchema, ScheduleUpdateSchema, ScheduleRunner, formatRunTime, describeTiming, previewTiming, systemTimeZone, timingIssues, windowIssues, withDefaults,
  type ExecutionContext, type ExecutionOutcome, type MonitorSchedules, type RunnerClock, type Schedule, type ScheduleNotification, type ScheduleNotificationList, type SchedulePreview,
  type SchedulePreviewRequest, type ScheduleRun, type ScheduleRunList, type ScheduleRunRecord, type ScheduleStreamEvent, type ScheduleTiming, type SchedulesConfig,
  type SchedulesInfo,
} from '@moonpie/shared';
import type { AgentsServices } from '../agents/index.js';
import { agentsConfig, maxModeFor, seesAll } from '../agents/config.js';
import { identityOf } from '../agents/sessions.js';
import { principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import type { Resolver } from '../util/ssrf.js';
import { recipeHooks } from '../recipes/hooks.js';
import { availableModes, createExecutor, sessionInput } from './executor.js';
import { RunnerLock } from './lock.js';
import { deliver } from './notify.js';
import type { ScheduleRow, ScheduleStore, StoredRun } from './store.js';

export interface ScheduleServiceOptions {
  ctx: AppContext;
  store: ScheduleStore;
  config: () => SchedulesConfig;
  agents: () => AgentsServices | null;
  /** Test hooks. Never derived from request data. */
  clock?: RunnerClock;
  execute?: (context: ExecutionContext) => Promise<ExecutionOutcome>;
  webhook?: { allowAddresses?: readonly string[]; resolver?: Resolver };
  /** Seconds between attempts to take the runner lock while another process holds it. */
  standbyRetryS?: number;
}

type Listener = (owner: string, event: ScheduleStreamEvent) => void;

const ID_RE = /^sch_[A-Za-z0-9]{6,40}$/;
const RUN_ID_RE = /^run_[A-Za-z0-9]{6,40}$/;

/** Schedules: definitions, validation, ownership, the runner and its notifications. Routes are in `routes.ts`. */
export class ScheduleService {
  readonly runner: ScheduleRunner;
  readonly lock: RunnerLock;
  private readonly events = new EventEmitter();
  private standbyTimer: NodeJS.Timeout | null = null;
  private mode: 'leader' | 'standby' | 'off' = 'off';
  private readonly clockNow: () => number;
  private readonly pendingNotifications = new Set<Promise<void>>();

  constructor(private readonly options: ScheduleServiceOptions) {
    this.events.setMaxListeners(0);
    this.clockNow = () => (options.clock ?? { now: () => Date.now() }).now();
    this.lock = new RunnerLock(join(options.ctx.paths.state, 'schedules', 'runner.lock'));
    this.runner = new ScheduleRunner({
      store: options.store,
      clock: options.clock,
      newId: () => `run_${randomId(16)}`,
      limits: () => ({ maxConcurrent: options.config().max_concurrent_runs, missedGraceS: options.config().missed_grace_s }),
      execute: options.execute ?? createExecutor({
        agents: options.agents,
        store: options.store,
        label: (schedule, at) => formatRunTime(at * 1000, schedule.timing.timezone),
        pruneProjects: (schedule) => this.pruneProjects(schedule),
        recipes: () => recipeHooks(options.ctx).get(),
        ctx: options.ctx,
      }),
      onRun: (run) => this.onRun(run),
      onSchedule: (id) => this.emitSchedule(id),
      onFinished: (run) => this.onFinished(run),
      log: (level, message, detail) => options.ctx.log[level](detail ?? {}, `schedules: ${message}`),
    });
  }

  private get store(): ScheduleStore {
    return this.options.store;
  }

  private nowMs(): number {
    return this.clockNow();
  }

  // ---- lifecycle ----

  /** Take the runner lock and start, or wait on standby while another process runs this data directory. */
  start(): void {
    if (this.lock.acquire()) {
      this.mode = 'leader';
      this.runner.start();
      return;
    }
    this.mode = 'standby';
    this.options.ctx.log.warn('schedules: another Moon-Pie process runs the schedules of this data directory; this one stays on standby');
    this.standbyTimer = setInterval(() => {
      if (!this.lock.acquire()) return;
      if (this.standbyTimer) clearInterval(this.standbyTimer);
      this.standbyTimer = null;
      this.mode = 'leader';
      this.options.ctx.log.info('schedules: took over the runner');
      this.runner.start();
    }, (this.options.standbyRetryS ?? 30) * 1000);
    this.standbyTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.standbyTimer) clearInterval(this.standbyTimer);
    this.standbyTimer = null;
    await Promise.race([this.runner.stop(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await Promise.race([Promise.allSettled([...this.pendingNotifications]), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    this.lock.release();
    this.mode = 'off';
    this.events.removeAllListeners();
  }

  get runnerMode(): 'leader' | 'standby' | 'off' {
    return this.mode;
  }

  // ---- events ----

  subscribe(listener: Listener): () => void {
    this.events.on('event', listener);
    return () => this.events.off('event', listener);
  }

  private emit(owner: string, event: ScheduleStreamEvent): void {
    this.events.emit('event', owner, event);
  }

  private emitSchedule(id: string): void {
    const row = this.store.getSchedule(id);
    if (row) this.emit(row.owner, { kind: 'schedule', schedule: this.toApi(row) });
  }

  private onRun(run: ScheduleRunRecord): void {
    const schedule = this.store.getSchedule(run.schedule_id);
    if (!schedule) return;
    this.emit(schedule.owner, { kind: 'run', run: this.runToApi(run) });
    if (run.status !== 'queued' && run.status !== 'running') this.store.pruneRuns(schedule.id, this.options.config().history_per_schedule);
  }

  private onFinished(record: ScheduleRunRecord): void {
    const schedule = this.store.getSchedule(record.schedule_id);
    if (!schedule) return;
    const run = this.runToApi(this.store.getRun(record.id) ?? record);
    let secret: string | null = null;
    try {
      secret = schedule.webhook_secret ? this.options.ctx.secrets.open(schedule.webhook_secret) : null;
    } catch {
      secret = null;
    }
    const job = deliver(
      {
        ctx: this.options.ctx,
        runApi: (id) => {
          const found = this.store.getRun(id);
          return found ? this.runToApi(found) : null;
        },
        saveInApp: (notification) => {
          this.store.insertNotification(notification, this.options.config().notifications_per_owner);
          const { owner, ...visible } = notification;
          this.emit(owner, { kind: 'notification', notification: visible });
        },
        webhookTimeoutS: () => this.options.config().webhook_timeout_s,
        test: this.options.webhook,
      },
      schedule,
      run,
      secret,
    )
      .then((results) => {
        if (Object.keys(results).length === 0) return;
        this.store.setRunNotifications(run.id, results);
        const saved = this.store.getRun(run.id);
        if (saved) this.emit(schedule.owner, { kind: 'run', run: this.runToApi(saved) });
      })
      .catch((error: unknown) => this.options.ctx.log.warn({ err: errorMessage(error) }, 'schedules: notification failed'));
    this.pendingNotifications.add(job);
    void job.finally(() => this.pendingNotifications.delete(job));
  }

  /** Wait for notifications in flight (tests). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.pendingNotifications]);
  }

  // ---- API shapes ----

  toApi(row: ScheduleRow): Schedule {
    const timing = row.timing;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      owner: row.owner,
      enabled: row.enabled,
      status: !row.enabled ? 'paused' : row.next_run_at === null ? 'completed' : 'active',
      timezone: timing.timezone,
      trigger: timing.trigger,
      window: { start: timing.window?.start ?? null, end: timing.window?.end ?? null },
      max_runs: timing.max_runs ?? null,
      jitter_s: timing.jitter_s ?? 0,
      task: row.task,
      policies: row.policies,
      notify: {
        on: row.notify.on,
        in_app: row.notify.in_app,
        email: row.notify.email,
        webhook: row.notify.webhook ? { url: row.notify.webhook.url, has_secret: row.webhook_secret !== null } : null,
      },
      summary: describeTiming(timing),
      next_run_at: row.enabled ? row.next_run_at : null,
      next_fire_at: row.enabled ? row.next_fire_at : null,
      run_count: row.run_count,
      failure_streak: row.failure_streak,
      last_run: row.last_run ?? null,
      active_runs: this.store.runsInStatus(['queued', 'running'], row.id).length,
      session_id: row.session_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  runToApi(run: ScheduleRunRecord): ScheduleRun {
    const { fresh_project: _fresh, ...rest } = run as StoredRun;
    return {
      ...rest,
      links: {
        session: run.session_id ? `/agents/sessions/${run.session_id}` : null,
        run: `/agents/schedules/${run.schedule_id}?run=${run.id}`,
      },
    };
  }

  // ---- access ----

  require(principal: Principal, id: string): ScheduleRow {
    const row = ID_RE.test(id) ? this.store.getSchedule(id) : null;
    if (!row || (row.owner !== principalActor(principal) && !seesAll(principal))) throw notFound('no such schedule');
    return row;
  }

  requireRun(row: ScheduleRow, runId: string): StoredRun {
    const run = RUN_ID_RE.test(runId) ? this.store.getRun(runId) : null;
    if (!run || run.schedule_id !== row.id) throw notFound('no such run');
    return run;
  }

  /** Does `principal` see events of schedules owned by `owner`? */
  sees(principal: Principal, owner: string): boolean {
    return owner === principalActor(principal) || seesAll(principal);
  }

  list(principal: Principal): Schedule[] {
    const rows = seesAll(principal) ? this.store.listSchedules() : this.store.listSchedules(principalActor(principal));
    return rows.map((row) => this.toApi(row));
  }

  info(principal: Principal): SchedulesInfo {
    const config = this.options.config();
    return {
      enabled: config.enabled,
      server_timezone: systemTimeZone(),
      limits: { max_schedules: config.max_per_owner, min_interval_s: config.min_interval_s, max_concurrent_runs: config.max_concurrent_runs, max_preview: config.max_preview },
      owned: this.store.countSchedules(principalActor(principal)),
      modes: availableModes(),
      max_mode: maxModeFor(agentsConfig(this.options.ctx), principal),
      mail_configured: this.options.ctx.mailer.configured(),
      runner: this.mode,
    };
  }

  // ---- validation ----

  private checkTiming(timing: ScheduleTiming): ScheduleTiming {
    const now = this.nowMs();
    const filled = withDefaults(timing, now);
    const issues = [...windowIssues(filled.window), ...timingIssues(filled, { nowMs: now, minIntervalS: this.options.config().min_interval_s })];
    if (issues.length) throw badRequest([...new Set(issues)].join('; '), 'trigger');
    return filled;
  }

  /** The task must be one this credential could start by hand now: model, permission mode, tools, project. */
  private checkTask(principal: Principal, task: ScheduleRow['task']): void {
    // A recipe task: the recipe must be one this credential can see now (its steps are checked when it runs).
    if (task.recipe) {
      const recipes = recipeHooks(this.options.ctx).get();
      if (!recipes) throw new ApiError(503, 'model_unavailable', 'recipes are not available on this server');
      recipes.get(principal, task.recipe.id);
      return;
    }
    const services = this.options.agents();
    if (!services) throw new ApiError(503, 'model_unavailable', 'the agents module is turned off on this server');
    if (!availableModes().includes(task.agent_mode)) throw badRequest(`agent mode "${task.agent_mode}" is not available on this server`, 'task.agent_mode');
    services.sessions.resolveOptions(principal, sessionInput(task));
    if (task.project.mode === 'existing') services.projects.require(principal, task.project.project_id);
    else if (task.session === 'continue') throw badRequest('"continue the same session" needs an existing project; a fresh project per run starts a new session each time', 'task.session');
  }

  private sealSecret(secret: string | null | undefined): string | null {
    return secret ? this.options.ctx.secrets.seal(secret) : null;
  }

  // ---- changing ----

  create(principal: Principal, body: unknown): Schedule {
    const input = ScheduleCreateSchema.parse(body ?? {});
    const config = this.options.config();
    const owner = principalActor(principal);
    if (config.max_per_owner > 0 && !seesAll(principal) && this.store.countSchedules(owner) >= config.max_per_owner) {
      throw new ApiError(429, 'quota_exceeded', `this credential already has ${config.max_per_owner} schedules, the most it may have; delete one first`);
    }
    const timing = this.checkTiming({
      trigger: input.trigger,
      timezone: input.timezone ?? systemTimeZone(),
      window: { start: input.window?.start ?? null, end: input.window?.end ?? null },
      max_runs: input.max_runs ?? null,
      jitter_s: input.jitter_s ?? 0,
    });
    this.checkTask(principal, input.task);
    const now = nowS();
    const identity = identityOf(principal);
    const row: ScheduleRow = {
      id: `sch_${randomId(16)}`,
      owner: identity.owner,
      key_id: identity.key_id,
      user_id: identity.user_id,
      name: input.name,
      description: input.description ?? '',
      enabled: input.enabled,
      timing,
      task: input.task,
      policies: input.policies,
      notify: { on: input.notify.on, in_app: input.notify.in_app, email: input.notify.email, webhook: input.notify.webhook ? { url: input.notify.webhook.url } : null },
      webhook_secret: this.sealSecret(input.notify.webhook?.secret),
      next_run_at: null,
      next_fire_at: null,
      run_count: 0,
      failure_streak: 0,
      last_run: null,
      session_id: null,
      created_at: this.nowMs() / 1000,
      updated_at: now,
    };
    this.store.insertSchedule(row);
    this.runner.reschedule(row.id);
    return this.toApi(this.store.getSchedule(row.id) ?? row);
  }

  update(principal: Principal, row: ScheduleRow, body: unknown): Schedule {
    const patch = ScheduleUpdateSchema.parse(body ?? {});
    const next: ScheduleRow = { ...row, timing: { ...row.timing } };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    const timingChanged = patch.trigger !== undefined || patch.timezone !== undefined || patch.window !== undefined || patch.max_runs !== undefined || patch.jitter_s !== undefined;
    if (patch.trigger) next.timing.trigger = patch.trigger;
    if (patch.timezone) next.timing.timezone = patch.timezone;
    if (patch.window !== undefined) next.timing.window = { start: patch.window?.start ?? null, end: patch.window?.end ?? null };
    if (patch.max_runs !== undefined) next.timing.max_runs = patch.max_runs;
    if (patch.jitter_s !== undefined) next.timing.jitter_s = patch.jitter_s;
    if (timingChanged) next.timing = this.checkTiming(next.timing);
    if (patch.task) {
      this.checkTask(principal, patch.task);
      // Another project or session mode: the continued session no longer applies.
      if (patch.task.session !== 'continue' || JSON.stringify(patch.task.project) !== JSON.stringify(row.task.project)) next.session_id = null;
      next.task = patch.task;
    }
    if (patch.policies) next.policies = patch.policies;
    if (patch.notify) {
      const webhook = patch.notify.webhook;
      next.notify = { on: patch.notify.on, in_app: patch.notify.in_app, email: patch.notify.email, webhook: webhook ? { url: webhook.url } : null };
      if (!webhook || webhook.secret === null) next.webhook_secret = null;
      else if (webhook.secret !== undefined) next.webhook_secret = this.sealSecret(webhook.secret);
    }
    const resumed = patch.enabled === true && !row.enabled;
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    next.updated_at = nowS();
    this.store.saveDefinition(next);
    if (patch.enabled === false && row.enabled) this.runner.cancelSchedule(row.id, { reason: 'the schedule was paused' });
    if (timingChanged || resumed) this.runner.reschedule(row.id);
    else this.emitSchedule(row.id);
    return this.toApi(this.store.getSchedule(row.id) ?? next);
  }

  setEnabled(principal: Principal, row: ScheduleRow, enabled: boolean): Schedule {
    return this.update(principal, row, { enabled });
  }

  remove(row: ScheduleRow): void {
    this.runner.cancelSchedule(row.id, { running: true, reason: 'the schedule was deleted' });
    this.store.deleteSchedule(row.id);
    this.emit(row.owner, { kind: 'schedule_deleted', id: row.id });
  }

  runNow(row: ScheduleRow): ScheduleRun {
    if (this.mode !== 'leader') throw new ApiError(503, 'model_unavailable', 'the schedule runner is on standby in this process (another process holds the data directory)');
    const run = this.runner.runNow(row.id);
    if (!run) throw notFound('no such schedule');
    return this.runToApi(this.store.getRun(run.id) ?? run);
  }

  // ---- runs ----

  runs(row: ScheduleRow, query: { limit?: string; before?: string }): ScheduleRunList {
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const before = query.before !== undefined && Number.isFinite(Number(query.before)) ? Number(query.before) : undefined;
    const runs = this.store.listRuns(row.id, limit + 1, before);
    const page = runs.slice(0, limit);
    return { runs: page.map((run) => this.runToApi(run)), next_before: runs.length > limit ? (page.at(-1)?.queued_at ?? null) : null };
  }

  cancelRun(row: ScheduleRow, run: StoredRun): ScheduleRun {
    if (run.status !== 'queued' && run.status !== 'running') throw new ApiError(409, 'conflict', `the run is already ${run.status}`);
    this.runner.cancelRun(run.id);
    return this.runToApi(this.store.getRun(run.id) ?? run);
  }

  deleteRun(row: ScheduleRow, run: StoredRun): void {
    if (run.status === 'queued' || run.status === 'running') throw new ApiError(409, 'conflict', 'cancel the run before deleting it');
    this.store.deleteRun(run.id);
    void row;
  }

  preview(body: unknown): SchedulePreview {
    const parsed = SchedulePreviewSchema.parse((body ?? {}) as SchedulePreviewRequest);
    const config = this.options.config();
    const timing: ScheduleTiming = {
      trigger: parsed.trigger,
      timezone: parsed.timezone ?? systemTimeZone(),
      window: { start: parsed.window?.start ?? null, end: parsed.window?.end ?? null },
      max_runs: parsed.max_runs ?? null,
      jitter_s: parsed.jitter_s ?? 0,
    };
    const fromMs = parsed.from !== undefined ? parsed.from * 1000 : this.nowMs();
    const preview = previewTiming(timing, { fromMs, count: Math.min(parsed.count, config.max_preview), seed: parsed.seed, minIntervalS: config.min_interval_s });
    preview.issues = [...new Set([...windowIssues(timing.window), ...preview.issues])];
    return preview;
  }

  // ---- notifications ----

  notifications(principal: Principal, unreadOnly: boolean, limit: number): ScheduleNotificationList {
    const owner = principalActor(principal);
    const rows = this.store.listNotifications(owner, { unreadOnly, limit: Math.min(200, Math.max(1, limit)) });
    return { notifications: rows.map(({ owner: _owner, ...rest }) => rest as ScheduleNotification), unread: this.store.countUnread(owner) };
  }

  markRead(principal: Principal, ids: string[] | undefined): { marked: number; unread: number } {
    const owner = principalActor(principal);
    const marked = this.store.markRead(owner, ids, nowS());
    return { marked, unread: this.store.countUnread(owner) };
  }

  // ---- fresh projects ----

  private async pruneProjects(schedule: ScheduleRow): Promise<void> {
    const project = schedule.task.project;
    if (project.mode !== 'fresh' || project.keep === 0) return;
    const services = this.options.agents();
    if (!services) return;
    for (const id of this.store.freshProjects(schedule.id).slice(project.keep)) {
      const row = services.projects.get(id);
      if (row && row.deleted_at === null) await services.projects.trash(row).catch(() => undefined);
    }
  }

  // ---- monitor ----

  monitor(): MonitorSchedules {
    const now = this.nowMs() / 1000;
    const rows = this.store.listSchedules();
    const upcoming = rows
      .filter((row) => row.enabled && row.next_fire_at !== null && (row.next_fire_at as number) <= now + 86_400)
      .sort((a, b) => (a.next_fire_at as number) - (b.next_fire_at as number))
      .slice(0, 20)
      .map((row) => ({ id: row.id, name: row.name, owner: row.owner, at: row.next_fire_at as number, summary: describeTiming(row.timing) }));
    const names = new Map(rows.map((row) => [row.id, row.name]));
    const running = this.store.runsInStatus(['running']).map((run) => ({ id: run.id, schedule_id: run.schedule_id, name: names.get(run.schedule_id) ?? run.schedule_id, started_at: run.started_at, session_id: run.session_id }));
    const failures = this.store
      .recentRuns(now - 86_400)
      .filter((run) => run.status === 'failed' || run.status === 'timed_out')
      .slice(0, 10)
      .map((run) => ({ id: run.id, schedule_id: run.schedule_id, name: names.get(run.schedule_id) ?? run.schedule_id, finished_at: run.finished_at, error: run.error }));
    return {
      available: true,
      runner: this.mode,
      total: rows.length,
      active: rows.filter((row) => row.enabled && row.next_run_at !== null).length,
      paused: rows.filter((row) => !row.enabled).length,
      queued: this.store.runsInStatus(['queued']).length,
      running,
      upcoming,
      failures,
      failing: rows.filter((row) => row.failure_streak > 0).map((row) => ({ id: row.id, name: row.name, failure_streak: row.failure_streak, last_error: row.last_run?.error ?? null })),
    };
  }
}
