/**
 * Local schedules: scheduled agent tasks that run inside this app, in "This computer" or an SSH environment, while
 * the app is open (the tray keeps it open when the window closes). The timing engine and the runner policies
 * (overlap, missed runs, retries, timeouts) are the server's own (`@moonpie/shared` schedules-runner.ts); this
 * module adds the JSON file they live in, the CRUD the IPC calls, and the notifications.
 *
 * Runs that fell due while the app was closed are handled by the missed-run policy when the runner starts; runs
 * the app was in the middle of when it closed are recorded as interrupted (and retried per policy).
 *
 * No Electron here: the executor, the native notification and the event channel are injected (tests fake them).
 */
import { randomBytes } from 'node:crypto';
import nodePath from 'node:path';
import {
  MemoryRunnerStore, ScheduleRunner, describeTiming, previewTiming, realClock, systemTimeZone, timingIssues, windowIssues, withDefaults,
  type ExecutionOutcome, type RunnerClock, type RunnerSchedule, type Schedule, type ScheduleCreateSchema, type ScheduleNotification,
  type ScheduleNotificationList, type ScheduleNotificationsReadResult, type ScheduleNotifyOn, type SchedulePreview, type SchedulePreviewSchema,
  type ScheduleRun, type ScheduleRunList, type ScheduleRunRecord, type ScheduleRunStatus, type ScheduleTask, type ScheduleTiming, type SchedulesInfo,
  type ScheduleUpdateSchema,
} from '@moonpie/shared';
import type { z } from 'zod';
import type { DesktopSchedule, LocalPlace } from '../shared/schedules-api.js';
import { AppError } from './context.js';
import { Debounced, readJson, writeJson } from './files.js';
import type { LocalExecutor } from './schedules-exec.js';

type CreateInput = z.output<typeof ScheduleCreateSchema>;
type UpdateInput = z.output<typeof ScheduleUpdateSchema>;
type PreviewInput = z.output<typeof SchedulePreviewSchema>;
type LocalEnv = LocalPlace['env'];

/** A local schedule as stored: the runner's fields plus what the UI and the executor need. */
export interface LocalScheduleRecord extends RunnerSchedule {
  name: string;
  description: string;
  env: LocalEnv;
  serverId: string | null;
  task: ScheduleTask;
  notify: Schedule['notify'];
  /** The kept session (`task.session` = `continue`). */
  session_id: string | null;
  updated_at: number;
  last_run?: Schedule['last_run'] | undefined;
}

export interface LocalLimits {
  maxSchedules: number;
  minIntervalS: number;
  maxConcurrent: number;
  missedGraceS: number;
  historyPerSchedule: number;
  notificationsKept: number;
}

export const LOCAL_LIMITS: LocalLimits = { maxSchedules: 100, minIntervalS: 60, maxConcurrent: 2, missedGraceS: 120, historyPerSchedule: 200, notificationsKept: 300 };

/** A native notification to show. `scheduleId` is where a click leads. */
export interface NativeNotice {
  title: string;
  body: string;
  level: 'success' | 'failure';
  scheduleId: string;
  runId: string;
  sessionId: string | null;
}

export interface LocalSchedulesOptions {
  /** The app's data directory; the file is `<dataDir>/schedules.json`. */
  dataDir: string;
  execute: LocalExecutor;
  clock?: RunnerClock;
  limits?: Partial<LocalLimits>;
  /** Show a native notification. Returns whether it was shown. */
  notify?: (notice: NativeNotice) => boolean;
  /**
   * Forward a run's result to the chats linked to the schedule's server (main/agent-notify.ts `forwardToChats`).
   * Resolves to what the run record keeps under `notifications.chat`. Never rejects.
   */
  forward?: (notice: NativeNotice & { serverId: string | null }) => Promise<string>;
  /** Something changed (debounced): the renderer refreshes. */
  onChange?: (change: { scheduleId?: string; runId?: string; unread: number }) => void;
  envLabel?: (env: LocalEnv) => string;
  log?: (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => void;
  newId?: () => string;
}

interface FileShape {
  v: 1;
  schedules: LocalScheduleRecord[];
  runs: ScheduleRunRecord[];
  notifications: ScheduleNotification[];
}

const OPEN: readonly ScheduleRunStatus[] = ['queued', 'running'];

/** Which notification (if any) a finished run gets under a schedule's rule. */
export function notifyLevel(on: ScheduleNotifyOn, status: ScheduleRunStatus): 'success' | 'failure' | null {
  const level = status === 'succeeded' ? 'success' : status === 'failed' || status === 'timed_out' ? 'failure' : null;
  if (!level || on === 'never') return null;
  if (on === 'always') return level;
  return on === level ? level : null;
}

const STATUS_WORD: Record<ScheduleRunStatus, string> = { queued: 'is queued', running: 'is running', succeeded: 'finished', failed: 'failed', cancelled: 'was cancelled', skipped: 'was skipped', timed_out: 'timed out' };

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/** The timing the engine reads from a stored schedule. */
export function timingOfRecord(rec: Pick<LocalScheduleRecord, 'timing'>): ScheduleTiming {
  return rec.timing;
}

export class LocalSchedules {
  readonly file: string;
  readonly store: MemoryRunnerStore<LocalScheduleRecord>;
  readonly runner: ScheduleRunner;
  private notifications: ScheduleNotification[] = [];
  private readonly forwarding = new Set<Promise<void>>();
  private readonly clock: RunnerClock;
  private readonly limits: LocalLimits;
  private readonly saver: Debounced;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingChange: { scheduleId?: string; runId?: string } = {};

  private constructor(private readonly options: LocalSchedulesOptions, data: FileShape | null) {
    this.file = nodePath.join(options.dataDir, 'schedules.json');
    this.clock = options.clock ?? realClock;
    this.limits = { ...LOCAL_LIMITS, ...options.limits };
    const schedules = (data?.schedules ?? []).filter((s) => s && typeof s.id === 'string' && s.timing && s.task && s.env);
    const known = new Set(schedules.map((s) => s.id));
    this.store = new MemoryRunnerStore<LocalScheduleRecord>({ schedules, runs: (data?.runs ?? []).filter((r) => r && known.has(r.schedule_id)) });
    this.notifications = (data?.notifications ?? []).filter((n) => n && typeof n.id === 'string');
    this.saver = new Debounced(() => this.persist(), 250);
    this.store.onChange = () => this.changed();
    this.runner = new ScheduleRunner({
      store: this.store,
      clock: this.clock,
      stopReason: 'the app closed',
      limits: () => ({ maxConcurrent: this.limits.maxConcurrent, missedGraceS: this.limits.missedGraceS }),
      ...(options.newId ? { newId: options.newId } : {}),
      execute: (context) => {
        const rec = this.store.getSchedule(context.schedule.id);
        if (!rec) return Promise.resolve<ExecutionOutcome>({ status: 'cancelled', error: 'the schedule was deleted' });
        return options.execute(context, rec, {
          setScheduleSession: (sessionId) => {
            const current = this.store.getSchedule(rec.id);
            if (!current) return;
            current.session_id = sessionId;
            this.changed({ scheduleId: rec.id });
          },
        });
      },
      onRun: (run) => this.changed({ scheduleId: run.schedule_id, runId: run.id }),
      onSchedule: (scheduleId) => this.changed({ scheduleId }),
      onFinished: (run) => this.finished(run),
      ...(options.log ? { log: options.log } : {}),
    });
  }

  /** Read the file (a missing or unreadable one starts empty; an unreadable one is kept aside by `readJson`). */
  static async open(options: LocalSchedulesOptions): Promise<LocalSchedules> {
    const data = await readJson<FileShape>(nodePath.join(options.dataDir, 'schedules.json')).catch(() => null);
    return new LocalSchedules(options, data && data.v === 1 ? data : null);
  }

  private nowMs(): number {
    return this.clock.now();
  }

  private nowS(): number {
    return this.clock.now() / 1000;
  }

  private changed(change: { scheduleId?: string; runId?: string } = {}): void {
    this.saver.schedule();
    if (!this.options.onChange) return;
    this.pendingChange = { ...this.pendingChange, ...change };
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const pending = this.pendingChange;
      this.pendingChange = {};
      this.options.onChange?.({ ...pending, unread: this.unread() });
    }, 120);
  }

  private async persist(): Promise<void> {
    this.store.prune(this.limits.historyPerSchedule);
    const snap = this.store.snapshot();
    const known = new Set(snap.schedules.map((s) => s.id));
    const data: FileShape = { v: 1, schedules: snap.schedules, runs: snap.runs.filter((r) => known.has(r.schedule_id)), notifications: this.notifications.slice(-this.limits.notificationsKept) };
    await writeJson(this.file, data);
  }

  /** Write pending changes now. */
  async flush(): Promise<void> {
    await this.saver.flush();
  }

  /** Start the timer: interrupted runs are closed, missed runs handled per policy, then it sleeps to the next one. */
  start(): void {
    this.runner.start();
  }

  /** Stop: running runs are aborted (recorded as interrupted because the app closed) and the file is written. */
  async stop(): Promise<void> {
    await this.runner.stop();
    // A chat forward in flight gets a moment to record its answer; quitting does not wait longer for the network.
    await Promise.race([this.forwarded(), new Promise((resolve) => setTimeout(resolve, 3000).unref?.())]);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    await this.flush();
  }

  /* ---------------------------------------------------------------- views */

  private label(env: LocalEnv): string {
    return this.options.envLabel?.(env) ?? (env.kind === 'local' ? env.cwd : `${env.hostId}:${env.cwd}`);
  }

  view(rec: LocalScheduleRecord): DesktopSchedule {
    const status: Schedule['status'] = !rec.enabled ? 'paused' : rec.next_run_at === null ? 'completed' : 'active';
    let summary = '';
    try {
      summary = describeTiming(rec.timing);
    } catch {
      summary = '';
    }
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      owner: rec.owner,
      enabled: rec.enabled,
      status,
      timezone: rec.timing.timezone,
      trigger: rec.timing.trigger,
      window: { start: rec.timing.window?.start ?? null, end: rec.timing.window?.end ?? null },
      max_runs: rec.timing.max_runs ?? null,
      jitter_s: rec.timing.jitter_s ?? 0,
      task: rec.task,
      policies: rec.policies,
      notify: rec.notify,
      summary,
      next_run_at: rec.enabled ? rec.next_run_at : null,
      next_fire_at: rec.enabled ? rec.next_fire_at : null,
      run_count: rec.run_count,
      failure_streak: rec.failure_streak,
      last_run: rec.last_run ?? null,
      active_runs: this.store.runsInStatus(OPEN, rec.id).length,
      session_id: rec.session_id,
      created_at: rec.created_at,
      updated_at: rec.updated_at,
      local: { env: rec.env, envLabel: this.label(rec.env), serverId: rec.serverId },
    };
  }

  static runView(run: ScheduleRunRecord): ScheduleRun {
    return { ...run, links: { session: run.session_id, run: run.id } };
  }

  private record(id: string): LocalScheduleRecord {
    const rec = this.store.getSchedule(id);
    if (!rec) throw new AppError('not_found', 'That schedule no longer exists.');
    return rec;
  }

  list(): DesktopSchedule[] {
    return [...this.store.schedules.values()].sort((a, b) => a.created_at - b.created_at).map((rec) => this.view(rec));
  }

  get(id: string): DesktopSchedule {
    return this.view(this.record(id));
  }

  info(): SchedulesInfo {
    return {
      enabled: true,
      server_timezone: systemTimeZone(),
      limits: { max_schedules: this.limits.maxSchedules, min_interval_s: this.limits.minIntervalS, max_concurrent_runs: this.limits.maxConcurrent, max_preview: 50 },
      owned: this.store.schedules.size,
      modes: ['single'],
      max_mode: 'bypass',
      mail_configured: false,
      runner: this.runner.isRunning ? 'leader' : 'off',
    };
  }

  /** Keep the app in the tray when its window closes: something is scheduled or running. */
  keepAlive(): boolean {
    for (const rec of this.store.schedules.values()) if (rec.enabled && rec.next_run_at !== null) return true;
    return this.store.runsInStatus(OPEN).length > 0;
  }

  /** The session belongs to a scheduled run that is going now (its own notifications cover it). */
  ownsSession(sessionId: string): boolean {
    return this.store.runsInStatus(['running']).some((run) => run.session_id === sessionId);
  }

  /* ------------------------------------------------------------- checking */

  private checkTiming(timing: ScheduleTiming): void {
    const issues = [...windowIssues(timing.window), ...timingIssues(timing, { nowMs: this.nowMs(), minIntervalS: this.limits.minIntervalS })];
    if (issues.length) throw new AppError('invalid_request', `When: ${issues[0]}.`);
  }

  private checkTask(task: ScheduleTask, confirmBypass: boolean | undefined): void {
    if (task.agent_mode !== 'single') throw new AppError('invalid_request', 'Local schedules run one agent; swarm and orchestrator modes are for server schedules.');
    if (task.permission_mode === 'bypass' && !confirmBypass) throw new AppError('confirm_required', "Don't ask mode needs an explicit confirmation.");
  }

  /* ----------------------------------------------------------------- CRUD */

  create(input: { schedule: CreateInput; env: LocalEnv; serverId: string | null; confirmBypass?: boolean }): DesktopSchedule {
    const s = input.schedule;
    if (this.store.schedules.size >= this.limits.maxSchedules) throw new AppError('quota_exceeded', `At most ${this.limits.maxSchedules} local schedules.`);
    const nowMs = this.nowMs();
    const timing = withDefaults(
      {
        trigger: s.trigger,
        timezone: s.timezone ?? systemTimeZone(),
        ...(s.window ? { window: { start: s.window.start ?? null, end: s.window.end ?? null } } : {}),
        ...(s.max_runs ? { max_runs: s.max_runs } : {}),
        ...(s.jitter_s ? { jitter_s: s.jitter_s } : {}),
      },
      nowMs,
    );
    this.checkTiming(timing);
    this.checkTask(s.task, input.confirmBypass);
    const nowS = nowMs / 1000;
    const rec: LocalScheduleRecord = {
      id: this.options.newId?.() ?? `sch_${hex(8)}`,
      owner: 'local',
      name: s.name,
      description: s.description ?? '',
      enabled: s.enabled,
      timing,
      policies: s.policies,
      task: s.task,
      notify: { on: s.notify.on, in_app: s.notify.in_app, email: false, webhook: null },
      env: input.env,
      serverId: input.serverId,
      next_run_at: null,
      next_fire_at: null,
      run_count: 0,
      failure_streak: 0,
      session_id: null,
      created_at: nowS,
      updated_at: nowS,
    };
    this.store.putSchedule(rec);
    if (rec.enabled) this.runner.reschedule(rec.id);
    return this.get(rec.id);
  }

  update(id: string, input: { patch: UpdateInput; env?: LocalEnv; serverId?: string | null; confirmBypass?: boolean }): DesktopSchedule {
    const rec = this.record(id);
    const p = input.patch;
    const timingChanged = p.trigger !== undefined || p.timezone !== undefined || p.window !== undefined || p.max_runs !== undefined || p.jitter_s !== undefined;
    let timing = rec.timing;
    if (timingChanged) {
      timing = withDefaults(
        {
          trigger: p.trigger ?? rec.timing.trigger,
          timezone: p.timezone ?? rec.timing.timezone,
          ...(p.window !== undefined ? (p.window ? { window: { start: p.window.start ?? null, end: p.window.end ?? null } } : {}) : rec.timing.window ? { window: rec.timing.window } : {}),
          ...(p.max_runs !== undefined ? (p.max_runs ? { max_runs: p.max_runs } : {}) : rec.timing.max_runs ? { max_runs: rec.timing.max_runs } : {}),
          ...((p.jitter_s ?? rec.timing.jitter_s) ? { jitter_s: p.jitter_s ?? rec.timing.jitter_s } : {}),
        },
        this.nowMs(),
      );
      this.checkTiming(timing);
    }
    if (p.task) this.checkTask(p.task, input.confirmBypass || (p.task.permission_mode === 'bypass' && rec.task.permission_mode === 'bypass'));
    if (p.name !== undefined) rec.name = p.name;
    if (p.description !== undefined) rec.description = p.description;
    if (p.task) {
      // A different place or a new-session task drops the kept session.
      if (p.task.session !== 'continue') rec.session_id = null;
      rec.task = p.task;
    }
    if (p.policies) rec.policies = p.policies;
    if (p.notify) rec.notify = { on: p.notify.on, in_app: p.notify.in_app, email: false, webhook: null };
    if (input.env) {
      if (JSON.stringify(input.env) !== JSON.stringify(rec.env)) rec.session_id = null;
      rec.env = input.env;
    }
    if (input.serverId !== undefined) rec.serverId = input.serverId;
    rec.timing = timing;
    rec.updated_at = this.nowS();
    if (timingChanged) {
      // A new timing is a fresh start for "stop after N runs".
      rec.run_count = 0;
    }
    if (p.enabled !== undefined && p.enabled !== rec.enabled) {
      this.store.putSchedule(rec);
      return p.enabled ? this.resume(id) : this.pause(id);
    }
    this.store.putSchedule(rec);
    if (rec.enabled && timingChanged) this.runner.reschedule(id);
    return this.get(id);
  }

  pause(id: string): DesktopSchedule {
    const rec = this.record(id);
    rec.enabled = false;
    rec.updated_at = this.nowS();
    this.store.saveScheduleState(id, { next_run_at: null, next_fire_at: null, run_count: rec.run_count, failure_streak: rec.failure_streak });
    this.runner.cancelSchedule(id, { reason: 'the schedule was paused' });
    this.runner.wake();
    return this.get(id);
  }

  resume(id: string): DesktopSchedule {
    const rec = this.record(id);
    rec.enabled = true;
    rec.updated_at = this.nowS();
    this.store.putSchedule(rec);
    this.runner.reschedule(id);
    return this.get(id);
  }

  remove(id: string): void {
    this.record(id);
    this.runner.cancelSchedule(id, { running: true, reason: 'the schedule was deleted' });
    this.store.deleteSchedule(id);
    this.notifications = this.notifications.filter((n) => n.schedule_id !== id);
    this.runner.wake();
    this.changed({ scheduleId: id });
  }

  runNow(id: string): ScheduleRun {
    this.record(id);
    const run = this.runner.runNow(id);
    if (!run) throw new AppError('not_found', 'That schedule no longer exists.');
    return LocalSchedules.runView(this.store.getRun(run.id) ?? run);
  }

  /* ----------------------------------------------------------------- runs */

  runs(id: string, limit = 50, before?: number): ScheduleRunList {
    this.record(id);
    const all = this.store.runsOf(id, Number.MAX_SAFE_INTEGER).filter((run) => before === undefined || run.queued_at < before);
    const page = all.slice(0, limit);
    return { runs: page.map(LocalSchedules.runView), next_before: all.length > limit ? (page.at(-1)?.queued_at ?? null) : null };
  }

  private runRecord(id: string, runId: string): ScheduleRunRecord {
    const run = this.store.getRun(runId);
    if (!run || run.schedule_id !== id) throw new AppError('not_found', 'That run no longer exists.');
    return run;
  }

  run(id: string, runId: string): ScheduleRun {
    return LocalSchedules.runView(this.runRecord(id, runId));
  }

  deleteRun(id: string, runId: string): void {
    const run = this.runRecord(id, runId);
    if (OPEN.includes(run.status)) throw new AppError('conflict', 'Cancel the run first.');
    this.store.runs.delete(runId);
    this.changed({ scheduleId: id, runId });
  }

  cancelRun(id: string, runId: string): ScheduleRun {
    const run = this.runRecord(id, runId);
    if (!this.runner.cancelRun(run.id)) throw new AppError('conflict', 'That run is not queued or running.');
    return this.run(id, runId);
  }

  preview(input: PreviewInput): SchedulePreview {
    const timing = withDefaults(
      {
        trigger: input.trigger,
        timezone: input.timezone ?? systemTimeZone(),
        ...(input.window ? { window: { start: input.window.start ?? null, end: input.window.end ?? null } } : {}),
        ...(input.max_runs ? { max_runs: input.max_runs } : {}),
        ...(input.jitter_s ? { jitter_s: input.jitter_s } : {}),
      },
      this.nowMs(),
    );
    const rec = input.seed ? this.store.getSchedule(input.seed) : null;
    return previewTiming(timing, {
      fromMs: input.from !== undefined ? input.from * 1000 : this.nowMs(),
      count: input.count,
      minIntervalS: this.limits.minIntervalS,
      ...(input.seed ? { seed: input.seed } : {}),
      ...(rec ? { createdAtMs: rec.created_at * 1000, runsSoFar: rec.run_count } : {}),
    });
  }

  /* -------------------------------------------------------- notifications */

  private unread(): number {
    return this.notifications.filter((n) => n.read_at === null).length;
  }

  notificationList(): ScheduleNotificationList {
    return { notifications: [...this.notifications].reverse().slice(0, 200), unread: this.unread() };
  }

  markRead(ids?: string[]): ScheduleNotificationsReadResult {
    const want = ids ? new Set(ids) : null;
    const nowS = this.nowS();
    let marked = 0;
    for (const n of this.notifications) {
      if (n.read_at !== null || (want && !want.has(n.id))) continue;
      n.read_at = nowS;
      marked += 1;
    }
    if (marked) this.changed();
    return { marked, unread: this.unread() };
  }

  /** A run reached its final state: notify per the schedule's rule (in the app and natively). */
  private finished(run: ScheduleRunRecord): void {
    const rec = this.store.getSchedule(run.schedule_id);
    if (!rec) return;
    const level = notifyLevel(rec.notify.on, run.status);
    if (!level) return;
    const title = `${rec.name} ${STATUS_WORD[run.status]}`;
    const body = (run.status === 'succeeded' ? run.final_text : run.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || (run.status === 'succeeded' ? 'The run finished.' : 'The run did not finish.');
    const channels: Record<string, string> = {};
    if (rec.notify.in_app) {
      this.notifications.push({ id: `ntf_${hex(8)}`, schedule_id: rec.id, run_id: run.id, level, title, body, link: run.session_id ?? '', created_at: this.nowS(), read_at: null });
      if (this.notifications.length > this.limits.notificationsKept) this.notifications.splice(0, this.notifications.length - this.limits.notificationsKept);
      channels.in_app = 'sent';
    } else channels.in_app = 'skipped: turned off';
    let shown = false;
    try {
      shown = this.options.notify?.({ title, body, level, scheduleId: rec.id, runId: run.id, sessionId: run.session_id }) ?? false;
    } catch {
      shown = false;
    }
    channels.desktop = shown ? 'sent' : 'skipped: notifications are off or not supported';
    const saved = this.store.getRun(run.id);
    if (saved) this.store.saveRun({ ...saved, notifications: channels });
    this.changed({ scheduleId: rec.id, runId: run.id });
    if (this.options.forward) {
      // Like server schedules, the result also goes to the linked chats; the answer lands on the run when it comes.
      const pending = this.options
        .forward({ title, body, level, scheduleId: rec.id, runId: run.id, sessionId: run.session_id, serverId: rec.serverId })
        .catch((err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`)
        .then((chat) => {
          const latest = this.store.getRun(run.id);
          if (latest) this.store.saveRun({ ...latest, notifications: { ...(latest.notifications ?? {}), chat } });
          this.changed({ scheduleId: rec.id, runId: run.id });
        })
        .finally(() => this.forwarding.delete(pending));
      this.forwarding.add(pending);
    }
  }

  /** Chat forwards still on their way (tests and shutdown wait for them). */
  async forwarded(): Promise<void> {
    await Promise.all([...this.forwarding]);
  }
}
