import type { TrayVerdict, WishEstimate, WishRequest, WishSource, WishState } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * Moonlight Shift's own tables (made here, like the schedules' and the recipes'): the wish list, what each night
 * made (one row per result, with the judge's pick and the person's keep or toss), the nights themselves, and each
 * account's "Surprise me" switch.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS moonlight_wishes (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    text TEXT NOT NULL,
    note TEXT,
    request TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT NOT NULL,
    estimate TEXT NOT NULL,
    night TEXT,
    job_ids TEXT NOT NULL DEFAULT '[]',
    message TEXT,
    created_at REAL NOT NULL,
    finished_at REAL
  );
  CREATE INDEX IF NOT EXISTS moonlight_wishes_owner ON moonlight_wishes (owner, state);
  CREATE TABLE IF NOT EXISTS moonlight_items (
    job_id TEXT PRIMARY KEY,
    wish_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    night TEXT NOT NULL,
    top_pick INTEGER NOT NULL DEFAULT 0,
    pick_reason TEXT,
    verdict TEXT,
    created_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS moonlight_items_owner ON moonlight_items (owner, night);
  CREATE TABLE IF NOT EXISTS moonlight_nights (
    night TEXT PRIMARY KEY,
    started_at REAL NOT NULL,
    finished_at REAL,
    jobs_started INTEGER NOT NULL DEFAULT 0,
    gpu_s REAL NOT NULL DEFAULT 0,
    collections TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS moonlight_prefs (
    owner TEXT PRIMARY KEY,
    key_id TEXT,
    user_id TEXT,
    surprise_me INTEGER NOT NULL DEFAULT 0
  );
`;

export interface WishRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  text: string;
  note: string | null;
  request: WishRequest;
  source: WishSource;
  state: WishState;
  estimate: WishEstimate;
  night: string | null;
  job_ids: string[];
  message: string | null;
  created_at: number;
  finished_at: number | null;
}

export interface ItemRow {
  job_id: string;
  wish_id: string;
  owner: string;
  night: string;
  top_pick: boolean;
  pick_reason: string | null;
  verdict: TrayVerdict;
  created_at: number;
}

export interface NightRow {
  night: string;
  started_at: number;
  finished_at: number | null;
  jobs_started: number;
  gpu_s: number;
  /** Owner → the dated library collection of that night. */
  collections: Record<string, string>;
}

type Raw = Record<string, unknown>;
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const json = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === 'string' ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
};

const toWish = (raw: Raw): WishRow => ({
  id: String(raw.id), owner: String(raw.owner), key_id: str(raw.key_id), user_id: str(raw.user_id), text: String(raw.text), note: str(raw.note),
  request: json<WishRequest>(raw.request, { type: 'text' }), source: String(raw.source) as WishSource, state: String(raw.state) as WishState,
  estimate: json<WishEstimate>(raw.estimate, { jobs: 0, gpu_s: 0, kwh: 0, disk_mb: 0, basis: 'default' }), night: str(raw.night), job_ids: json<string[]>(raw.job_ids, []),
  message: str(raw.message), created_at: Number(raw.created_at), finished_at: num(raw.finished_at),
});
const toItem = (raw: Raw): ItemRow => ({
  job_id: String(raw.job_id), wish_id: String(raw.wish_id), owner: String(raw.owner), night: String(raw.night), top_pick: Number(raw.top_pick) === 1, pick_reason: str(raw.pick_reason),
  verdict: (str(raw.verdict) as TrayVerdict) ?? null, created_at: Number(raw.created_at),
});
const toNight = (raw: Raw): NightRow => ({
  night: String(raw.night), started_at: Number(raw.started_at), finished_at: num(raw.finished_at), jobs_started: Number(raw.jobs_started), gpu_s: Number(raw.gpu_s), collections: json<Record<string, string>>(raw.collections, {}),
});

/** Wish columns without the stored request (a studio request can hold megabytes of uploads). */
const LIGHT = "id, owner, key_id, user_id, text, note, CASE WHEN length(request) > 4000 THEN json_object('type', json_extract(request, '$.type'), 'kind', json_extract(request, '$.kind'), 'body', json_object()) ELSE request END AS request, source, state, estimate, night, job_ids, message, created_at, finished_at";

export class MoonlightStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  // ---- wishes ----

  insertWish(row: WishRow): void {
    this.db.run(
      'INSERT INTO moonlight_wishes (id, owner, key_id, user_id, text, note, request, source, state, estimate, night, job_ids, message, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.owner, row.key_id, row.user_id, row.text, row.note, JSON.stringify(row.request), row.source, row.state, JSON.stringify(row.estimate), row.night, JSON.stringify(row.job_ids), row.message, row.created_at, row.finished_at,
    );
  }

  /** A wish with its whole request (the runner needs the studio request's body). */
  wish(id: string): WishRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM moonlight_wishes WHERE id = ?', id);
    return raw ? toWish(raw) : null;
  }

  /** Wishes for lists: the request's body is left out when it is large. `owner` null: everyone's. */
  wishes(owner: string | null, states: readonly WishState[], limit = 200): WishRow[] {
    const marks = states.map(() => '?').join(',');
    const rows = owner === null
      ? this.db.all<Raw>(`SELECT ${LIGHT} FROM moonlight_wishes WHERE state IN (${marks}) ORDER BY created_at LIMIT ?`, ...states, limit)
      : this.db.all<Raw>(`SELECT ${LIGHT} FROM moonlight_wishes WHERE owner = ? AND state IN (${marks}) ORDER BY created_at LIMIT ?`, owner, ...states, limit);
    return rows.map(toWish);
  }

  wishesOfNight(owner: string, night: string): WishRow[] {
    return this.db.all<Raw>(`SELECT ${LIGHT} FROM moonlight_wishes WHERE owner = ? AND night = ? ORDER BY created_at`, owner, night).map(toWish);
  }

  countWaiting(owner: string): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM moonlight_wishes WHERE owner = ? AND state = 'waiting'", owner)?.n ?? 0;
  }

  updateWish(id: string, patch: Partial<Pick<WishRow, 'state' | 'night' | 'job_ids' | 'message' | 'finished_at' | 'estimate'>>): void {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch)) {
      sets.push(`${key} = ?`);
      args.push(key === 'job_ids' || key === 'estimate' ? JSON.stringify(value) : (value as string | number | null));
    }
    if (sets.length) this.db.run(`UPDATE moonlight_wishes SET ${sets.join(', ')} WHERE id = ?`, ...args, id);
  }

  deleteWish(id: string): void {
    this.db.run('DELETE FROM moonlight_wishes WHERE id = ?', id);
  }

  /** Finished wishes older than `before` whose results are all gone from the tray. */
  pruneWishes(before: number): void {
    this.db.run("DELETE FROM moonlight_wishes WHERE state IN ('done','failed','cancelled') AND COALESCE(finished_at, created_at) < ? AND id NOT IN (SELECT wish_id FROM moonlight_items)", before);
  }

  // ---- items ----

  addItem(row: ItemRow): void {
    this.db.run('INSERT OR IGNORE INTO moonlight_items (job_id, wish_id, owner, night, top_pick, pick_reason, verdict, created_at) VALUES (?,?,?,?,?,?,?,?)', row.job_id, row.wish_id, row.owner, row.night, row.top_pick ? 1 : 0, row.pick_reason, row.verdict, row.created_at);
  }

  item(jobId: string): ItemRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM moonlight_items WHERE job_id = ?', jobId);
    return raw ? toItem(raw) : null;
  }

  items(owner: string, night?: string): ItemRow[] {
    return (night ? this.db.all<Raw>('SELECT * FROM moonlight_items WHERE owner = ? AND night = ? ORDER BY created_at', owner, night) : this.db.all<Raw>('SELECT * FROM moonlight_items WHERE owner = ? ORDER BY created_at', owner)).map(toItem);
  }

  itemsOfNight(night: string): ItemRow[] {
    return this.db.all<Raw>('SELECT * FROM moonlight_items WHERE night = ? ORDER BY created_at', night).map(toItem);
  }

  nightsOf(owner: string, limit: number): string[] {
    return this.db.all<{ night: string }>('SELECT night FROM (SELECT night FROM moonlight_items WHERE owner = ? UNION SELECT night FROM moonlight_wishes WHERE owner = ? AND night IS NOT NULL) ORDER BY night DESC LIMIT ?', owner, owner, limit).map((row) => row.night);
  }

  setPick(jobId: string, reason: string | null): void {
    this.db.run('UPDATE moonlight_items SET top_pick = 1, pick_reason = ? WHERE job_id = ?', reason, jobId);
  }

  setVerdict(jobId: string, verdict: TrayVerdict): void {
    this.db.run('UPDATE moonlight_items SET verdict = ? WHERE job_id = ?', verdict, jobId);
  }

  deleteItem(jobId: string): void {
    this.db.run('DELETE FROM moonlight_items WHERE job_id = ?', jobId);
  }

  /** Results nobody decided about, made before `before`. */
  undecidedBefore(before: number): ItemRow[] {
    return this.db.all<Raw>('SELECT * FROM moonlight_items WHERE verdict IS NULL AND created_at < ? ORDER BY created_at LIMIT 500', before).map(toItem);
  }

  // ---- nights ----

  night(night: string): NightRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM moonlight_nights WHERE night = ?', night);
    return raw ? toNight(raw) : null;
  }

  openNight(): NightRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM moonlight_nights WHERE finished_at IS NULL ORDER BY started_at DESC LIMIT 1');
    return raw ? toNight(raw) : null;
  }

  saveNight(row: NightRow): void {
    this.db.run(
      'INSERT INTO moonlight_nights (night, started_at, finished_at, jobs_started, gpu_s, collections) VALUES (?,?,?,?,?,?) ON CONFLICT(night) DO UPDATE SET finished_at = excluded.finished_at, jobs_started = excluded.jobs_started, gpu_s = excluded.gpu_s, collections = excluded.collections',
      row.night, row.started_at, row.finished_at, row.jobs_started, row.gpu_s, JSON.stringify(row.collections),
    );
  }

  // ---- prefs ----

  surprise(owner: string): boolean {
    return this.db.get<{ surprise_me: number }>('SELECT surprise_me FROM moonlight_prefs WHERE owner = ?', owner)?.surprise_me === 1;
  }

  setSurprise(identity: { owner: string; key_id: string | null; user_id: string | null }, on: boolean): void {
    this.db.run('INSERT INTO moonlight_prefs (owner, key_id, user_id, surprise_me) VALUES (?,?,?,?) ON CONFLICT(owner) DO UPDATE SET surprise_me = excluded.surprise_me', identity.owner, identity.key_id, identity.user_id, on ? 1 : 0);
  }

  surpriseOwners(): { owner: string; key_id: string | null; user_id: string | null }[] {
    return this.db.all<Raw>('SELECT owner, key_id, user_id FROM moonlight_prefs WHERE surprise_me = 1').map((raw) => ({ owner: String(raw.owner), key_id: str(raw.key_id), user_id: str(raw.user_id) }));
  }
}
