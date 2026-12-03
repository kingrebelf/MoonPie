/**
 * Mock scheduled agent tasks (`/api/schedules*`): the same routes, status codes and shapes as the real server, with
 * run times from the shared trigger engine. Runs fire on the world clock, take a few seconds of "agent work",
 * notify by the schedule's rules and stream every change on `/api/schedules/events`.
 */
import {
  PERMISSION_MODE_RANK, ScheduleCreateSchema, ScheduleNotificationsReadSchema, SchedulePreviewSchema, ScheduleUpdateSchema, addDays, describeTiming, formatLocalDate,
  nextState, previewTiming, runsBetween, timingIssues, withDefaults, windowIssues, zonedParts,
} from '@moonpie/shared';
import type {
  AgentPermissionMode, AgentUsage, Schedule, ScheduleNotification, ScheduleNotificationList, ScheduleRun, ScheduleRunList, ScheduleRunStatus, ScheduleStreamEvent,
  ScheduleTiming, SchedulesInfo,
} from '@moonpie/shared';
import type { z } from 'zod';
import { err, json, sse } from './router';
import type { Ctx, Handler, MockFlags, Router } from './router';
import { makeRng } from './rng';
import { authMock } from './routes-auth';
import { FINAL_TEXTS, MOCK_SERVER_TZ, PATTERN_STATUS, RUN_ERRORS, SEED_SCHEDULES } from './seed-schedules';
import { mockState } from './state';
import type { World } from './world';

const SELF = '@me';
const LIMITS: SchedulesInfo['limits'] = { max_schedules: 50, min_interval_s: 60, max_concurrent_runs: 4, max_preview: 50 };
const MODES: SchedulesInfo['modes'] = ['single', 'swarm'];
/** Same cap as the agents mock (`routes-agents.ts`). */
const MAX_MODE: AgentPermissionMode = 'auto';
/** Seeded sessions of the agents mock that a run's "transcript" link can open. */
const SESSIONS = ['ses_demofinished', 'ses_demofailed', 'ses_demoidle', 'ses_demointerrupted'];
const OPEN: readonly ScheduleRunStatus[] = ['queued', 'running'];

interface SchedRec {
  row: Schedule;
  runs: ScheduleRun[];
  secret: string | null;
  flaky: boolean;
}
/** A run in progress and when its next step happens (world ms). */
interface Work {
  rec: SchedRec;
  run: ScheduleRun;
  startAt: number;
  endAt: number;
  outcome: ScheduleRunStatus;
}

export function registerSchedules(router: Router, world: World, flags: MockFlags): void {
  const schedules = new Map<string, SchedRec>();
  const notifications: ScheduleNotification[] = [];
  const work = new Map<string, Work>();
  const subs = new Set<(ev: ScheduleStreamEvent) => void>();
  const rng = makeRng('schedules');
  let seq = 0;
  const nid = (prefix: string): string => `${prefix}_${(++seq).toString(36).padStart(3, '0')}${rng.id(9)}`;
  const secs = (ms: number): number => Math.round(ms) / 1000;
  const me = (): string => `user:${mockState.user?.id ?? 'usr_mock_owner'}`;
  const role = (): string => mockState.user?.role ?? flags.role;

  // ---------------------------------------------------------------- shapes

  const timingOf = (row: Pick<Schedule, 'trigger' | 'timezone' | 'window' | 'max_runs' | 'jitter_s'>): ScheduleTiming => ({
    trigger: row.trigger, timezone: row.timezone, window: row.window, max_runs: row.max_runs, jitter_s: row.jitter_s,
  });
  const scheduleOut = (rec: SchedRec): Schedule => ({
    ...structuredClone(rec.row),
    owner: rec.row.owner === SELF ? me() : rec.row.owner,
    active_runs: rec.runs.filter((r) => OPEN.includes(r.status)).length,
  });
  const runOut = (run: ScheduleRun): ScheduleRun => structuredClone(run);
  const emit = (ev: ScheduleStreamEvent): void => {
    for (const fn of [...subs]) fn(ev);
  };
  const emitSchedule = (rec: SchedRec): void => emit({ kind: 'schedule', schedule: scheduleOut(rec) });
  const emitRun = (run: ScheduleRun): void => emit({ kind: 'run', run: runOut(run) });

  /** Recompute the next run from `afterMs` and the status that follows from it. */
  function refresh(rec: SchedRec, afterMs = world.now): void {
    const row = rec.row;
    const next = nextState({ id: row.id, timing: timingOf(row), created_at: row.created_at }, afterMs, row.run_count);
    row.next_run_at = next.next_run_at;
    row.next_fire_at = next.next_fire_at;
    row.summary = describeTiming(timingOf(row));
    row.status = !row.enabled ? 'paused' : next.next_run_at === null ? 'completed' : 'active';
    if (row.status !== 'active') {
      row.next_run_at = null;
      row.next_fire_at = null;
    }
  }

  const zero = (): AgentUsage => ({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0 });
  function usageFor(turns: number): AgentUsage {
    const prompt = Math.round(turns * rng.range(2400, 6800));
    const completion = Math.round(turns * rng.range(180, 650));
    const cached = Math.round(prompt * rng.range(0.4, 0.8));
    return { prompt_tokens: prompt, completion_tokens: completion, cached_tokens: cached, total_tokens: prompt + completion, requests: turns };
  }

  function newRun(rec: SchedRec, reason: ScheduleRun['reason'], o: { scheduledFor?: number | null; atMs?: number; attempt?: number; notBefore?: number | null } = {}): ScheduleRun {
    const id = `run_${rng.id(20)}`;
    const project = rec.row.task.project;
    return {
      id, schedule_id: rec.row.id, reason, scheduled_for: o.scheduledFor ?? null, attempt: o.attempt ?? 1, status: 'queued', queued_at: secs(o.atMs ?? world.now),
      not_before: o.notBefore ?? null, started_at: null, finished_at: null, session_id: null, project_id: project.mode === 'existing' ? project.project_id : null,
      session_ids: [], usage: null, turns: 0, final_text: '', error: null, notifications: {}, links: { session: null, run: `/agents/schedules/${rec.row.id}?run=${id}` },
    };
  }

  function attachSession(rec: SchedRec, run: ScheduleRun): void {
    const session = rec.row.task.session === 'continue' ? (rec.row.session_id ??= rng.pick(SESSIONS)) : rng.pick(SESSIONS);
    run.session_id = session;
    run.links.session = `/agents/sessions/${session}`;
    if (rec.row.task.agent_mode !== 'single') run.session_ids = [rng.pick(SESSIONS), rng.pick(SESSIONS)].filter((s) => s !== session);
    if (rec.row.task.project.mode === 'fresh') run.project_id = 'prj_scratch';
  }

  function finishFields(rec: SchedRec, run: ScheduleRun, status: ScheduleRunStatus, endMs: number): void {
    run.status = status;
    run.finished_at = secs(endMs);
    if (status === 'skipped') {
      run.error = 'skipped: the previous run was still going (overlap: skip)';
      return;
    }
    const turns = status === 'cancelled' ? rng.int(1, 3) : rng.int(3, 14);
    run.turns = turns;
    run.usage = usageFor(turns);
    if (status === 'succeeded') run.final_text = rng.pick(FINAL_TEXTS[run.reason === 'manual' && rng.chance(0.3) ? 'manual' : rec.row.id] ?? FINAL_TEXTS['manual'] as string[]);
    else if (status === 'failed') run.error = rng.pick(RUN_ERRORS);
    else if (status === 'timed_out') run.error = `the run took longer than its timeout (${Math.round(rec.row.policies.timeout_s / 60)} min) and was stopped`;
    else if (status === 'cancelled') run.error = 'cancelled by you';
  }

  /** Channels by the schedule's notify rules; adds the in-app notification. Returns it when one was made. */
  function notify(rec: SchedRec, run: ScheduleRun, atMs: number, silent = false): ScheduleNotification | null {
    const n = rec.row.notify;
    const ok = run.status === 'succeeded';
    const wants = n.on === 'always' || (n.on === 'failure' && !ok) || (n.on === 'success' && ok);
    if (run.status === 'skipped' || run.status === 'cancelled') return null;
    if (!wants) {
      if (n.on !== 'never') run.notifications = { in_app: `skipped: notify on ${n.on}` };
      return null;
    }
    const mail = mailConfigured();
    run.notifications = {
      ...(n.in_app ? { in_app: 'sent' } : {}),
      ...(n.email ? { email: mail ? 'sent' : 'skipped: outgoing mail is not set up' } : {}),
      ...(n.webhook ? { webhook: rng.chance(0.9) ? 'sent' : 'failed: 502 Bad Gateway' } : {}),
    };
    if (!n.in_app) return null;
    const label = { succeeded: 'finished', failed: 'failed', timed_out: 'timed out' }[run.status as 'succeeded' | 'failed' | 'timed_out'] ?? run.status;
    const note: ScheduleNotification = {
      id: nid('snt'),
      schedule_id: rec.row.id,
      run_id: run.id,
      level: ok ? 'success' : 'failure',
      title: `${rec.row.name} ${label}`,
      body: ok ? (run.final_text.split('\n').find((line) => line.trim() && !line.startsWith('#')) ?? 'The run finished.').replace(/^[-*]\s+/, '').slice(0, 240) : (run.error ?? 'The run failed.'),
      link: run.links.run,
      created_at: secs(atMs),
      read_at: null,
    };
    notifications.unshift(note);
    if (notifications.length > 500) notifications.length = 500;
    if (!silent) emit({ kind: 'notification', notification: structuredClone(note) });
    return note;
  }

  const mailConfigured = (): boolean => {
    const mail = authMock.mail() as { host?: string } | null;
    return !!mail?.host;
  };

  /** `final`: count a failure towards the streak even with retries left (seeded history has no retries). */
  function settle(rec: SchedRec, run: ScheduleRun, final = false): void {
    const row = rec.row;
    if (run.status === 'cancelled' || run.status === 'skipped') return;
    if (run.status === 'succeeded') row.failure_streak = 0;
    else if (final || run.attempt > row.policies.retries) row.failure_streak += 1;
    row.last_run = { id: run.id, status: run.status, finished_at: run.finished_at, error: run.error };
  }

  // ---------------------------------------------------------------- seeding

  function addSchedule(input: z.output<typeof ScheduleCreateSchema>, o: { id?: string; createdMs?: number; secret?: string | null; flaky?: boolean } = {}): SchedRec {
    const createdMs = o.createdMs ?? world.now;
    const timing = withDefaults({ trigger: input.trigger, timezone: input.timezone ?? MOCK_SERVER_TZ, window: input.window, max_runs: input.max_runs ?? null, jitter_s: input.jitter_s ?? 0 }, createdMs);
    const webhook = input.notify.webhook ? { url: input.notify.webhook.url, has_secret: !!(input.notify.webhook.secret ?? o.secret) } : null;
    const row: Schedule = {
      id: o.id ?? nid('sch'), name: input.name, description: input.description ?? '', owner: SELF, enabled: input.enabled, status: 'active', timezone: timing.timezone,
      trigger: timing.trigger, window: { start: timing.window?.start ?? null, end: timing.window?.end ?? null }, max_runs: timing.max_runs ?? null, jitter_s: timing.jitter_s ?? 0,
      task: input.task, policies: input.policies, notify: { on: input.notify.on, in_app: input.notify.in_app, email: input.notify.email, webhook },
      summary: '', next_run_at: null, next_fire_at: null, run_count: 0, failure_streak: 0, last_run: null, active_runs: 0, session_id: null,
      created_at: secs(createdMs), updated_at: secs(createdMs),
    };
    const rec: SchedRec = { row, runs: [], secret: input.notify.webhook?.secret ?? o.secret ?? null, flaky: o.flaky ?? false };
    schedules.set(row.id, rec);
    refresh(rec);
    return rec;
  }

  function seed(): void {
    for (const s of SEED_SCHEDULES) {
      const body = structuredClone(s.body);
      if (body.trigger.type === 'once') {
        const today = zonedParts(world.now, MOCK_SERVER_TZ);
        body.trigger = { type: 'once', at: `${formatLocalDate(addDays(today, 2))}T16:00` };
      }
      const input = ScheduleCreateSchema.parse(body);
      const createdMs = world.now - s.createdDays * 86_400_000;
      const rec = addSchedule(input, { id: s.id, createdMs, secret: s.secret ? 'mock-webhook-secret' : null, ...(s.flaky ? { flaky: true } : {}) });
      const row = rec.row;
      // The history: nominal times between creation and now, the last `history` of them.
      const timing = timingOf(row);
      const all = runsBetween(timing, createdMs, world.now - 60_000, 5000, { createdAtMs: createdMs });
      row.run_count = all.length;
      const past = all.slice(-s.history);
      past.forEach((ms, i) => {
        const fromEnd = past.length - i;
        const letter = s.streak && fromEnd <= s.streak ? 'f' : s.pattern[i % Math.max(1, s.pattern.length)] ?? 's';
        const status = PATTERN_STATUS[letter] ?? 'succeeded';
        const run = newRun(rec, 'scheduled', { scheduledFor: ms / 1000, atMs: ms });
        const startMs = ms + rng.range(400, 4000);
        if (status !== 'skipped') {
          run.started_at = secs(startMs);
          attachSession(rec, run);
        }
        finishFields(rec, run, status, status === 'skipped' ? ms + 200 : startMs + rng.range(25, s.id === 'sch_health' ? 90 : 900) * 1000);
        notify(rec, run, (run.finished_at ?? 0) * 1000, true);
        settle(rec, run, true);
        rec.runs.unshift(run);
      });
      // A manual run a while back, so the history shows the reason column doing something.
      if (s.id === 'sch_digest') {
        const at = world.now - 5 * 3_600_000;
        const run = newRun(rec, 'manual', { atMs: at });
        run.started_at = secs(at + 1500);
        attachSession(rec, run);
        finishFields(rec, run, 'succeeded', at + 190_000);
        rec.runs.push(run);
        rec.runs.sort((a, b) => b.queued_at - a.queued_at);
      }
      if (s.running) {
        const run = newRun(rec, 'scheduled', { scheduledFor: secs(world.now - 25_000), atMs: world.now - 25_000 });
        run.status = 'running';
        run.started_at = secs(world.now - 23_000);
        attachSession(rec, run);
        rec.runs.unshift(run);
        work.set(run.id, { rec, run, startAt: world.now - 23_000, endAt: world.now + 20_000, outcome: 'succeeded' });
      }
      refresh(rec);
    }
    // Read the older notifications; the newest two stay unread.
    notifications.sort((a, b) => b.created_at - a.created_at);
    notifications.forEach((n, i) => {
      if (i >= 2) n.read_at = n.created_at + 600;
    });
    if (notifications.length > 40) notifications.length = 40;
  }

  if (!flags.empty) seed();

  // ---------------------------------------------------------------- the clock

  function fire(rec: SchedRec, reason: ScheduleRun['reason'], scheduledFor: number | null, o: { attempt?: number; notBefore?: number | null } = {}): ScheduleRun {
    const open = rec.runs.filter((r) => OPEN.includes(r.status));
    const run = newRun(rec, reason, { scheduledFor, ...o });
    rec.runs.unshift(run);
    if (rec.runs.length > 500) rec.runs.length = 500;
    const p = rec.row.policies;
    const blocked = reason !== 'manual' && reason !== 'retry' && open.length > 0 && (p.overlap === 'skip' || (p.overlap === 'parallel' && open.length >= p.max_parallel));
    if (blocked) {
      finishFields(rec, run, 'skipped', world.now);
      emitRun(run);
      return run;
    }
    const startAt = Math.max(world.now + rng.range(1200, 3500), (o.notBefore ?? 0) * 1000);
    const failChance = rec.flaky ? 0.2 : 1 / 12;
    const outcome: ScheduleRunStatus = rng.chance(failChance) ? 'failed' : 'succeeded';
    work.set(run.id, { rec, run, startAt, endAt: startAt + rng.range(9, 32) * 1000, outcome });
    emitRun(run);
    return run;
  }

  let last = world.now;
  world.onTick(() => {
    const now = world.now;
    if (now - last < 900) return;
    last = now;
    for (const rec of schedules.values()) {
      const row = rec.row;
      if (row.status !== 'active' || row.next_fire_at === null || row.next_fire_at * 1000 > now) continue;
      const nominal = row.next_run_at;
      row.run_count += 1;
      fire(rec, 'scheduled', nominal);
      refresh(rec, Math.max(now, (nominal ?? 0) * 1000));
      row.updated_at = secs(now);
      emitSchedule(rec);
    }
    for (const [id, w] of [...work]) {
      const { rec, run } = w;
      if (run.status === 'queued' && now >= w.startAt) {
        run.status = 'running';
        run.started_at = secs(now);
        attachSession(rec, run);
        emitRun(run);
        emitSchedule(rec);
      } else if (run.status === 'running' && now >= w.endAt) {
        work.delete(id);
        finishFields(rec, run, w.outcome, now);
        notify(rec, run, now);
        settle(rec, run);
        emitRun(run);
        // Retries: a failed attempt queues the next one after the backoff (doubling each time).
        if (w.outcome === 'failed' && run.attempt <= rec.row.policies.retries) {
          const wait = Math.min(3600, rec.row.policies.retry_backoff_s * 2 ** (run.attempt - 1));
          fire(rec, 'retry', run.scheduled_for, { attempt: run.attempt + 1, notBefore: secs(now + wait * 1000) });
        }
        emitSchedule(rec);
      }
    }
  });

  // ---------------------------------------------------------------- route helpers

  const G = (handler: Handler): Handler => (ctx) => (role() === 'viewer' ? err(403, 'scope_denied', 'your role does not have the agents scope') : handler(ctx));
  const noSchedule = (): Response => err(404, 'not_found', 'no such schedule');
  const noRun = (): Response => err(404, 'not_found', 'no such run');
  const recOf = (ctx: Ctx): SchedRec | null => schedules.get(ctx.params['id'] ?? '') ?? null;

  function parse<S extends z.ZodType>(schema: S, body: unknown): { ok: true; data: z.output<S> } | { ok: false; res: Response } {
    const result = schema.safeParse(body);
    if (result.success) return { ok: true, data: result.data };
    const issue = result.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    return { ok: false, res: json({ error: { code: 'invalid_request', message: `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`, ...(where ? { param: where } : {}) } }, 400) };
  }

  /** Timing checks a valid shape can still fail (a time in the past, runs closer than the server allows, ...). */
  function refuseTiming(timing: ScheduleTiming): Response | null {
    const issues = [...windowIssues(timing.window), ...timingIssues(timing, { nowMs: world.now, minIntervalS: LIMITS.min_interval_s })];
    return issues.length ? err(400, 'invalid_request', issues[0] as string, undefined, 'trigger') : null;
  }
  /** Task checks: the permission mode cap, the agent modes on offer, a kept session. */
  function refuseTask(task: Schedule['task']): Response | null {
    if (PERMISSION_MODE_RANK[task.permission_mode] > PERMISSION_MODE_RANK[MAX_MODE]) {
      return err(403, 'forbidden', `permission mode "${task.permission_mode}" is not allowed for this credential; the highest it may use is "${MAX_MODE}"`);
    }
    if (!MODES.includes(task.agent_mode)) return err(400, 'invalid_request', `agent mode "${task.agent_mode}" is not available on this server`, undefined, 'task.agent_mode');
    if (task.session === 'continue' && task.project.mode !== 'existing') return err(400, 'invalid_request', 'session "continue" needs an existing project', undefined, 'task.session');
    return null;
  }

  // ---------------------------------------------------------------- routes

  router.get('/api/schedules/info', G(() => {
    const info: SchedulesInfo = {
      enabled: true, server_timezone: MOCK_SERVER_TZ, limits: { ...LIMITS }, owned: schedules.size, modes: [...MODES], max_mode: MAX_MODE, mail_configured: mailConfigured(), runner: 'leader',
    };
    return json(info);
  }));

  router.get('/api/schedules', G(() => json({ schedules: [...schedules.values()].sort((a, b) => a.row.created_at - b.row.created_at).map(scheduleOut) })));

  router.post('/api/schedules', G((ctx) => {
    const parsed = parse(ScheduleCreateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const input = parsed.data;
    if (schedules.size >= LIMITS.max_schedules) return err(429, 'quota_exceeded', `you already have ${LIMITS.max_schedules} schedules, the most this server allows`);
    const timing = withDefaults({ trigger: input.trigger, timezone: input.timezone ?? MOCK_SERVER_TZ, window: input.window, max_runs: input.max_runs ?? null, jitter_s: input.jitter_s ?? 0 }, world.now);
    const refused = refuseTiming(timing) ?? refuseTask(input.task);
    if (refused) return refused;
    const rec = addSchedule(input);
    emitSchedule(rec);
    return json(scheduleOut(rec), 201);
  }));

  router.post('/api/schedules/preview', G((ctx) => {
    const parsed = parse(SchedulePreviewSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const p = parsed.data;
    if (p.count > LIMITS.max_preview) return err(400, 'invalid_request', `count: at most ${LIMITS.max_preview}`, undefined, 'count');
    const timing: ScheduleTiming = { trigger: p.trigger, timezone: p.timezone ?? MOCK_SERVER_TZ, window: p.window, max_runs: p.max_runs ?? null, jitter_s: p.jitter_s ?? 0 };
    const preview = previewTiming(timing, { fromMs: p.from !== undefined ? p.from * 1000 : world.now, count: p.count, minIntervalS: LIMITS.min_interval_s, ...(p.seed ? { seed: p.seed } : {}) });
    const extra = windowIssues(timing.window).filter((issue) => !preview.issues.includes(issue));
    return json({ ...preview, issues: [...extra, ...preview.issues] });
  }));

  router.get('/api/schedules/events', G((ctx) =>
    sse(ctx, async (sink, onClose) => {
      const fn = (ev: ScheduleStreamEvent): void => sink.send(ev, ev.kind);
      subs.add(fn);
      onClose(() => subs.delete(fn));
      sink.comment('connected');
      sink.send({ kind: 'hello', time: Date.now() / 1000 } satisfies ScheduleStreamEvent, 'hello');
      while (!sink.closed) {
        await sink.sleep(15_000);
        if (!sink.closed) sink.comment('keep-alive');
      }
    }),
  ));

  router.get('/api/schedules/notifications', G(() => {
    const list: ScheduleNotificationList = { notifications: notifications.slice(0, 100).map((n) => structuredClone(n)), unread: notifications.filter((n) => n.read_at === null).length };
    return json(list);
  }));

  router.post('/api/schedules/notifications/read', G((ctx) => {
    const parsed = parse(ScheduleNotificationsReadSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const ids = parsed.data.ids ? new Set(parsed.data.ids) : null;
    let marked = 0;
    for (const n of notifications) {
      if (n.read_at !== null || (ids && !ids.has(n.id))) continue;
      n.read_at = secs(world.now);
      marked += 1;
    }
    return json({ marked, unread: notifications.filter((n) => n.read_at === null).length });
  }));

  router.get('/api/schedules/:id', G((ctx) => {
    const rec = recOf(ctx);
    return rec ? json(scheduleOut(rec)) : noSchedule();
  }));

  router.patch('/api/schedules/:id', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const parsed = parse(ScheduleUpdateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const u = parsed.data;
    const row = rec.row;
    const timing = withDefaults({
      trigger: u.trigger ?? row.trigger,
      timezone: u.timezone ?? row.timezone,
      window: u.window === undefined ? row.window : { start: u.window.start ?? null, end: u.window.end ?? null },
      max_runs: u.max_runs === undefined ? row.max_runs : u.max_runs,
      jitter_s: u.jitter_s ?? row.jitter_s,
    }, world.now);
    const timingChanged = u.trigger !== undefined || u.timezone !== undefined || u.window !== undefined || u.max_runs !== undefined || u.jitter_s !== undefined;
    const refused = (timingChanged ? refuseTiming(timing) : null) ?? (u.task ? refuseTask(u.task) : null);
    if (refused) return refused;
    if (u.name !== undefined) row.name = u.name;
    if (u.description !== undefined) row.description = u.description;
    if (u.enabled !== undefined) row.enabled = u.enabled;
    row.trigger = timing.trigger;
    row.timezone = timing.timezone;
    row.window = { start: timing.window?.start ?? null, end: timing.window?.end ?? null };
    row.max_runs = timing.max_runs ?? null;
    row.jitter_s = timing.jitter_s ?? 0;
    if (u.task) {
      if (u.task.session === 'new' || u.task.project.mode !== 'existing' || (row.task.project.mode === 'existing' && u.task.project.project_id !== row.task.project.project_id)) row.session_id = null;
      row.task = u.task;
    }
    if (u.policies) row.policies = u.policies;
    if (u.notify) {
      const hook = u.notify.webhook;
      if (!hook) rec.secret = null;
      else if (hook.secret === null) rec.secret = null;
      else if (typeof hook.secret === 'string') rec.secret = hook.secret;
      row.notify = { on: u.notify.on, in_app: u.notify.in_app, email: u.notify.email, webhook: hook ? { url: hook.url, has_secret: rec.secret !== null } : null };
    }
    row.updated_at = secs(world.now);
    refresh(rec);
    emitSchedule(rec);
    return json(scheduleOut(rec));
  }));

  router.delete('/api/schedules/:id', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    for (const run of rec.runs) {
      if (!OPEN.includes(run.status)) continue;
      work.delete(run.id);
      finishFields(rec, run, 'cancelled', world.now);
    }
    schedules.delete(rec.row.id);
    emit({ kind: 'schedule_deleted', id: rec.row.id });
    return json({ deleted: true });
  }));

  router.post('/api/schedules/:id/run', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const run = fire(rec, 'manual', null);
    emitSchedule(rec);
    return json(runOut(run), 202);
  }));

  const setEnabled = (enabled: boolean): Handler => G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    rec.row.enabled = enabled;
    rec.row.updated_at = secs(world.now);
    refresh(rec);
    emitSchedule(rec);
    return json(scheduleOut(rec));
  });
  router.post('/api/schedules/:id/pause', setEnabled(false));
  router.post('/api/schedules/:id/resume', setEnabled(true));

  router.get('/api/schedules/:id/runs', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const limit = Math.max(1, Math.min(200, Number(ctx.query.get('limit') ?? 50) || 50));
    const before = ctx.query.get('before');
    const all = [...rec.runs].sort((a, b) => b.queued_at - a.queued_at).filter((r) => before === null || r.queued_at < Number(before));
    const page = all.slice(0, limit);
    const list: ScheduleRunList = { runs: page.map(runOut), next_before: all.length > limit ? (page.at(-1)?.queued_at ?? null) : null };
    return json(list);
  }));

  const runOf = (rec: SchedRec, ctx: Ctx): ScheduleRun | null => rec.runs.find((r) => r.id === ctx.params['runId']) ?? null;

  router.get('/api/schedules/:id/runs/:runId', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const run = runOf(rec, ctx);
    return run ? json(runOut(run)) : noRun();
  }));

  router.post('/api/schedules/:id/runs/:runId/cancel', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const run = runOf(rec, ctx);
    if (!run) return noRun();
    if (!OPEN.includes(run.status)) return err(409, 'conflict', `the run has already ended (${run.status})`);
    work.delete(run.id);
    finishFields(rec, run, 'cancelled', world.now);
    if (!run.usage) run.usage = zero();
    emitRun(run);
    emitSchedule(rec);
    return json(runOut(run));
  }));

  router.delete('/api/schedules/:id/runs/:runId', G((ctx) => {
    const rec = recOf(ctx);
    if (!rec) return noSchedule();
    const run = runOf(rec, ctx);
    if (!run) return noRun();
    if (OPEN.includes(run.status)) return err(409, 'conflict', 'the run is still going; cancel it first');
    rec.runs = rec.runs.filter((r) => r !== run);
    return json({ deleted: true });
  }));
}
