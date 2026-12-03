import type {
  AgentUsage, RunnerSchedule, RunnerScheduleState, RunnerStore, ScheduleNotification, ScheduleNotifyOn, SchedulePolicies, ScheduleRunRecord,
  ScheduleRunStatus, ScheduleTask, ScheduleTiming, ScheduleTrigger,
} from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * Tables of the schedules module, created here (idempotently) like the agents module does, rather than in
 * `src/db/migrations.ts`. `schedule_schema` records the version so later changes can migrate.
 */
const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedule_schema (version INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    timezone TEXT NOT NULL,
    trigger TEXT NOT NULL,
    window TEXT NOT NULL DEFAULT '{}',
    max_runs INTEGER,
    jitter_s INTEGER NOT NULL DEFAULT 0,
    task TEXT NOT NULL,
    policies TEXT NOT NULL,
    notify TEXT NOT NULL,
    webhook_secret TEXT,
    next_run_at REAL,
    next_fire_at REAL,
    run_count INTEGER NOT NULL DEFAULT 0,
    failure_streak INTEGER NOT NULL DEFAULT 0,
    last_run TEXT,
    session_id TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS schedules_owner ON schedules(owner);
  CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_fire_at);

  CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    scheduled_for REAL,
    attempt INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    queued_at REAL NOT NULL,
    not_before REAL,
    started_at REAL,
    finished_at REAL,
    session_id TEXT,
    project_id TEXT,
    session_ids TEXT NOT NULL DEFAULT '[]',
    fresh_project INTEGER NOT NULL DEFAULT 0,
    usage TEXT,
    turns INTEGER NOT NULL DEFAULT 0,
    final_text TEXT NOT NULL DEFAULT '',
    error TEXT,
    notifications TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS schedule_runs_schedule ON schedule_runs(schedule_id, queued_at);
  CREATE INDEX IF NOT EXISTS schedule_runs_status ON schedule_runs(status);

  CREATE TABLE IF NOT EXISTS schedule_notifications (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    run_id TEXT,
    level TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    link TEXT NOT NULL,
    created_at REAL NOT NULL,
    read_at REAL
  );
  CREATE INDEX IF NOT EXISTS schedule_notifications_owner ON schedule_notifications(owner, created_at);
`;

/** What is stored of the notification settings (the webhook secret lives sealed in its own column). */
export interface StoredNotify {
  on: ScheduleNotifyOn;
  in_app: boolean;
  email: boolean;
  webhook: { url: string } | null;
}

export interface ScheduleRow extends RunnerSchedule {
  key_id: string | null;
  user_id: string | null;
  name: string;
  description: string;
  task: ScheduleTask;
  notify: StoredNotify;
  /** Sealed with the server's master key. */
  webhook_secret: string | null;
  last_run: RunnerScheduleState['last_run'] | null;
  session_id: string | null;
  updated_at: number;
}

type Raw = Record<string, unknown>;

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function toSchedule(raw: Raw): ScheduleRow {
  const window = json<{ start?: string | null; end?: string | null }>(raw.window, {});
  const timing: ScheduleTiming = {
    trigger: json<ScheduleTrigger>(raw.trigger, { type: 'once', at: '1970-01-01T00:00' }),
    timezone: String(raw.timezone),
    window,
    max_runs: num(raw.max_runs),
    jitter_s: Number(raw.jitter_s ?? 0),
  };
  return {
    id: String(raw.id),
    owner: String(raw.owner),
    key_id: str(raw.key_id),
    user_id: str(raw.user_id),
    name: String(raw.name),
    description: String(raw.description ?? ''),
    enabled: Number(raw.enabled) === 1,
    timing,
    task: json<ScheduleTask>(raw.task, {} as ScheduleTask),
    policies: json<SchedulePolicies>(raw.policies, {} as SchedulePolicies),
    notify: json<StoredNotify>(raw.notify, { on: 'failure', in_app: true, email: false, webhook: null }),
    webhook_secret: str(raw.webhook_secret),
    next_run_at: num(raw.next_run_at),
    next_fire_at: num(raw.next_fire_at),
    run_count: Number(raw.run_count ?? 0),
    failure_streak: Number(raw.failure_streak ?? 0),
    last_run: json<ScheduleRow['last_run']>(raw.last_run, null),
    session_id: str(raw.session_id),
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
  };
}

export interface StoredRun extends ScheduleRunRecord {
  fresh_project: boolean;
}

function toRun(raw: Raw): StoredRun {
  return {
    id: String(raw.id),
    schedule_id: String(raw.schedule_id),
    reason: String(raw.reason) as StoredRun['reason'],
    scheduled_for: num(raw.scheduled_for),
    attempt: Number(raw.attempt ?? 1),
    status: String(raw.status) as ScheduleRunStatus,
    queued_at: Number(raw.queued_at),
    not_before: num(raw.not_before),
    started_at: num(raw.started_at),
    finished_at: num(raw.finished_at),
    session_id: str(raw.session_id),
    project_id: str(raw.project_id),
    session_ids: json<string[]>(raw.session_ids, []),
    fresh_project: Number(raw.fresh_project ?? 0) === 1,
    usage: json<AgentUsage | null>(raw.usage, null),
    turns: Number(raw.turns ?? 0),
    final_text: String(raw.final_text ?? ''),
    error: str(raw.error),
    notifications: json<Record<string, string>>(raw.notifications, {}),
  };
}

function toNotification(raw: Raw): ScheduleNotification & { owner: string } {
  return {
    id: String(raw.id),
    owner: String(raw.owner),
    schedule_id: String(raw.schedule_id),
    run_id: str(raw.run_id),
    level: String(raw.level) as ScheduleNotification['level'],
    title: String(raw.title),
    body: String(raw.body),
    link: String(raw.link),
    created_at: Number(raw.created_at),
    read_at: num(raw.read_at),
  };
}

/** SQLite storage of schedules, runs and in-app notifications. Implements the shared runner's `RunnerStore`. */
export class ScheduleStore implements RunnerStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    const row = db.get<{ version: number }>('SELECT version FROM schedule_schema LIMIT 1');
    if (!row) db.run('INSERT INTO schedule_schema (version) VALUES (?)', SCHEMA_VERSION);
  }

  // ---- schedules ----

  insertSchedule(row: ScheduleRow): void {
    this.db.run(
      `INSERT INTO schedules (id, owner, key_id, user_id, name, description, enabled, timezone, trigger, window, max_runs, jitter_s, task, policies, notify,
        webhook_secret, next_run_at, next_fire_at, run_count, failure_streak, last_run, session_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, row.owner, row.key_id, row.user_id, row.name, row.description, row.enabled ? 1 : 0, row.timing.timezone, JSON.stringify(row.timing.trigger),
      JSON.stringify(row.timing.window ?? {}), row.timing.max_runs ?? null, row.timing.jitter_s ?? 0, JSON.stringify(row.task), JSON.stringify(row.policies),
      JSON.stringify(row.notify), row.webhook_secret, row.next_run_at, row.next_fire_at, row.run_count, row.failure_streak,
      row.last_run ? JSON.stringify(row.last_run) : null, row.session_id, row.created_at, row.updated_at,
    );
  }

  /** Save the definition (not the runner's state). */
  saveDefinition(row: ScheduleRow): void {
    this.db.run(
      `UPDATE schedules SET name = ?, description = ?, enabled = ?, timezone = ?, trigger = ?, window = ?, max_runs = ?, jitter_s = ?, task = ?, policies = ?,
        notify = ?, webhook_secret = ?, session_id = ?, updated_at = ? WHERE id = ?`,
      row.name, row.description, row.enabled ? 1 : 0, row.timing.timezone, JSON.stringify(row.timing.trigger), JSON.stringify(row.timing.window ?? {}),
      row.timing.max_runs ?? null, row.timing.jitter_s ?? 0, JSON.stringify(row.task), JSON.stringify(row.policies), JSON.stringify(row.notify),
      row.webhook_secret, row.session_id, row.updated_at, row.id,
    );
  }

  setSessionId(id: string, sessionId: string | null): void {
    this.db.run('UPDATE schedules SET session_id = ? WHERE id = ?', sessionId, id);
  }

  deleteSchedule(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM schedule_runs WHERE schedule_id = ?', id);
      this.db.run('DELETE FROM schedule_notifications WHERE schedule_id = ?', id);
      this.db.run('DELETE FROM schedules WHERE id = ?', id);
    });
  }

  getSchedule(id: string): ScheduleRow | null {
    const raw = this.db.get('SELECT * FROM schedules WHERE id = ?', id);
    return raw ? toSchedule(raw) : null;
  }

  listSchedules(owner?: string): ScheduleRow[] {
    const rows = owner === undefined ? this.db.all('SELECT * FROM schedules ORDER BY created_at') : this.db.all('SELECT * FROM schedules WHERE owner = ? ORDER BY created_at', owner);
    return rows.map(toSchedule);
  }

  countSchedules(owner: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schedules WHERE owner = ?', owner)?.n ?? 0;
  }

  dueSchedules(nowS: number): ScheduleRow[] {
    return this.db.all('SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at', nowS).map(toSchedule);
  }

  saveScheduleState(id: string, state: RunnerScheduleState): void {
    if (state.last_run) {
      this.db.run(
        'UPDATE schedules SET next_run_at = ?, next_fire_at = ?, run_count = ?, failure_streak = ?, last_run = ? WHERE id = ?',
        state.next_run_at, state.next_fire_at, state.run_count, state.failure_streak, JSON.stringify(state.last_run), id,
      );
    } else {
      this.db.run('UPDATE schedules SET next_run_at = ?, next_fire_at = ?, run_count = ?, failure_streak = ? WHERE id = ?', state.next_run_at, state.next_fire_at, state.run_count, state.failure_streak, id);
    }
  }

  earliestFire(): number | null {
    return this.db.get<{ t: number | null }>('SELECT MIN(next_fire_at) AS t FROM schedules WHERE enabled = 1 AND next_fire_at IS NOT NULL')?.t ?? null;
  }

  // ---- runs ----

  insertRun(run: ScheduleRunRecord): void {
    const stored = run as StoredRun;
    this.db.run(
      `INSERT INTO schedule_runs (id, schedule_id, reason, scheduled_for, attempt, status, queued_at, not_before, started_at, finished_at, session_id,
        project_id, session_ids, fresh_project, usage, turns, final_text, error, notifications) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      run.id, run.schedule_id, run.reason, run.scheduled_for, run.attempt, run.status, run.queued_at, run.not_before, run.started_at, run.finished_at,
      run.session_id, run.project_id, JSON.stringify(run.session_ids), stored.fresh_project ? 1 : 0, run.usage ? JSON.stringify(run.usage) : null, run.turns,
      run.final_text, run.error, JSON.stringify(run.notifications),
    );
  }

  saveRun(run: ScheduleRunRecord): void {
    const stored = run as StoredRun;
    this.db.run(
      `UPDATE schedule_runs SET status = ?, not_before = ?, started_at = ?, finished_at = ?, session_id = ?, project_id = ?, session_ids = ?,
        fresh_project = MAX(fresh_project, ?), usage = ?, turns = ?, final_text = ?, error = ?, notifications = ? WHERE id = ?`,
      run.status, run.not_before, run.started_at, run.finished_at, run.session_id, run.project_id, JSON.stringify(run.session_ids), stored.fresh_project ? 1 : 0,
      run.usage ? JSON.stringify(run.usage) : null, run.turns, run.final_text, run.error, JSON.stringify(run.notifications), run.id,
    );
  }

  markFreshProject(runId: string): void {
    this.db.run('UPDATE schedule_runs SET fresh_project = 1 WHERE id = ?', runId);
  }

  setRunNotifications(runId: string, notifications: Record<string, string>): void {
    this.db.run('UPDATE schedule_runs SET notifications = ? WHERE id = ?', JSON.stringify(notifications), runId);
  }

  getRun(id: string): StoredRun | null {
    const raw = this.db.get('SELECT * FROM schedule_runs WHERE id = ?', id);
    return raw ? toRun(raw) : null;
  }

  runsInStatus(statuses: readonly ScheduleRunStatus[], scheduleId?: string): StoredRun[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => '?').join(',');
    const rows = scheduleId === undefined
      ? this.db.all(`SELECT * FROM schedule_runs WHERE status IN (${marks}) ORDER BY queued_at, id`, ...statuses)
      : this.db.all(`SELECT * FROM schedule_runs WHERE status IN (${marks}) AND schedule_id = ? ORDER BY queued_at, id`, ...statuses, scheduleId);
    return rows.map(toRun);
  }

  /** Newest first; `before` pages by `queued_at`. */
  listRuns(scheduleId: string, limit: number, before?: number): StoredRun[] {
    const rows = before === undefined
      ? this.db.all('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY queued_at DESC, id DESC LIMIT ?', scheduleId, limit)
      : this.db.all('SELECT * FROM schedule_runs WHERE schedule_id = ? AND queued_at < ? ORDER BY queued_at DESC, id DESC LIMIT ?', scheduleId, before, limit);
    return rows.map(toRun);
  }

  /** Recent finished runs of every schedule (monitor). */
  recentRuns(since: number): StoredRun[] {
    return this.db.all('SELECT * FROM schedule_runs WHERE finished_at >= ? ORDER BY finished_at DESC LIMIT 500', since).map(toRun);
  }

  deleteRun(id: string): void {
    this.db.run('DELETE FROM schedule_runs WHERE id = ?', id);
  }

  /** Keep the newest `keep` finished runs of a schedule. */
  pruneRuns(scheduleId: string, keep: number): void {
    this.db.run(
      `DELETE FROM schedule_runs WHERE schedule_id = ? AND status NOT IN ('queued', 'running') AND id NOT IN (
         SELECT id FROM schedule_runs WHERE schedule_id = ? AND status NOT IN ('queued', 'running') ORDER BY queued_at DESC, id DESC LIMIT ?)`,
      scheduleId, scheduleId, keep,
    );
  }

  /** Projects made fresh for runs of this schedule, newest first. */
  freshProjects(scheduleId: string): string[] {
    return this.db
      .all<{ project_id: string }>('SELECT project_id FROM schedule_runs WHERE schedule_id = ? AND fresh_project = 1 AND project_id IS NOT NULL ORDER BY queued_at DESC, id DESC', scheduleId)
      .map((row) => row.project_id);
  }

  // ---- notifications ----

  insertNotification(notification: ScheduleNotification & { owner: string }, keep: number): void {
    this.db.run(
      'INSERT INTO schedule_notifications (id, owner, schedule_id, run_id, level, title, body, link, created_at, read_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      notification.id, notification.owner, notification.schedule_id, notification.run_id, notification.level, notification.title, notification.body,
      notification.link, notification.created_at, notification.read_at,
    );
    this.db.run(
      'DELETE FROM schedule_notifications WHERE owner = ? AND id NOT IN (SELECT id FROM schedule_notifications WHERE owner = ? ORDER BY created_at DESC, id DESC LIMIT ?)',
      notification.owner, notification.owner, keep,
    );
  }

  listNotifications(owner: string | null, options: { unreadOnly?: boolean; limit: number }): (ScheduleNotification & { owner: string })[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (owner !== null) {
      where.push('owner = ?');
      params.push(owner);
    }
    if (options.unreadOnly) where.push('read_at IS NULL');
    const sql = `SELECT * FROM schedule_notifications ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.db.all(sql, ...params, options.limit).map(toNotification);
  }

  countUnread(owner: string | null): number {
    return owner === null
      ? (this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schedule_notifications WHERE read_at IS NULL')?.n ?? 0)
      : (this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schedule_notifications WHERE owner = ? AND read_at IS NULL', owner)?.n ?? 0);
  }

  markRead(owner: string | null, ids: string[] | undefined, at: number): number {
    const scope = owner === null ? '' : ' AND owner = ?';
    const ownerParams = owner === null ? [] : [owner];
    if (!ids) return this.db.run(`UPDATE schedule_notifications SET read_at = ? WHERE read_at IS NULL${scope}`, at, ...ownerParams).changes;
    let changed = 0;
    for (const id of ids) changed += this.db.run(`UPDATE schedule_notifications SET read_at = ? WHERE id = ? AND read_at IS NULL${scope}`, at, id, ...ownerParams).changes;
    return changed;
  }
}
