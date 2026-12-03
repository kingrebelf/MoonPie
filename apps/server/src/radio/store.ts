import type { RadioHost, RadioStationInput } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * Tables of Pie Radio, created here (idempotently) like the schedules and agents modules do, so the core migrations
 * stay untouched. `radio_schema` records the version so later changes can migrate.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS radio_schema (version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS radio_stations (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    style TEXT NOT NULL,
    vocals TEXT NOT NULL DEFAULT 'instrumental',
    new_share REAL NOT NULL DEFAULT 0.5,
    jingle INTEGER NOT NULL DEFAULT 1,
    host TEXT NOT NULL DEFAULT '{}',
    color TEXT NOT NULL DEFAULT 'violet',
    jingle_job TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS radio_stations_owner ON radio_stations(owner, created_at);
  CREATE TABLE IF NOT EXISTS radio_votes (
    station_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    vote TEXT NOT NULL CHECK (vote IN ('up','down')),
    at REAL NOT NULL,
    PRIMARY KEY (station_id, job_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS radio_votes_job ON radio_votes(job_id);
  CREATE TABLE IF NOT EXISTS radio_plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    station_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    played_at REAL NOT NULL,
    skipped INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS radio_plays_station ON radio_plays(station_id, played_at);
  CREATE TABLE IF NOT EXISTS radio_composed (
    job_id TEXT PRIMARY KEY,
    station_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    request TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS radio_composed_owner ON radio_composed(owner, created_at);
`;

export interface StationRow extends RadioStationInput {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  jingle_job: string | null;
  created_at: number;
  updated_at: number;
}

interface RawStation {
  id: string; owner: string; key_id: string | null; user_id: string | null; name: string; style: string; vocals: string; new_share: number; jingle: number;
  host: string; color: string; jingle_job: string | null; created_at: number; updated_at: number;
  [key: string]: unknown;
}

const toRow = (raw: RawStation): StationRow => ({
  id: raw.id, owner: raw.owner, key_id: raw.key_id, user_id: raw.user_id, name: raw.name, style: raw.style, vocals: raw.vocals as StationRow['vocals'], new_share: raw.new_share,
  jingle: raw.jingle === 1, host: JSON.parse(raw.host) as RadioHost, color: raw.color as StationRow['color'], jingle_job: raw.jingle_job, created_at: raw.created_at, updated_at: raw.updated_at,
});

export class RadioStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    if (!db.get('SELECT version FROM radio_schema LIMIT 1')) db.run('INSERT INTO radio_schema (version) VALUES (1)');
  }

  insert(row: StationRow): void {
    this.db.run(
      'INSERT INTO radio_stations (id, owner, key_id, user_id, name, style, vocals, new_share, jingle, host, color, jingle_job, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.owner, row.key_id, row.user_id, row.name, row.style, row.vocals, row.new_share, row.jingle ? 1 : 0, JSON.stringify(row.host), row.color, row.jingle_job, row.created_at, row.updated_at,
    );
  }

  save(row: StationRow): void {
    this.db.run(
      'UPDATE radio_stations SET name = ?, style = ?, vocals = ?, new_share = ?, jingle = ?, host = ?, color = ?, jingle_job = ?, updated_at = ? WHERE id = ?',
      row.name, row.style, row.vocals, row.new_share, row.jingle ? 1 : 0, JSON.stringify(row.host), row.color, row.jingle_job, row.updated_at, row.id,
    );
  }

  get(id: string): StationRow | null {
    const raw = this.db.get<RawStation>('SELECT * FROM radio_stations WHERE id = ?', id);
    return raw ? toRow(raw) : null;
  }

  list(owner?: string): StationRow[] {
    const rows = owner === undefined ? this.db.all<RawStation>('SELECT * FROM radio_stations ORDER BY created_at') : this.db.all<RawStation>('SELECT * FROM radio_stations WHERE owner = ? ORDER BY created_at', owner);
    return rows.map(toRow);
  }

  count(owner: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM radio_stations WHERE owner = ?', owner)?.n ?? 0;
  }

  remove(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM radio_votes WHERE station_id = ?', id);
      this.db.run('DELETE FROM radio_plays WHERE station_id = ?', id);
      this.db.run('DELETE FROM radio_stations WHERE id = ?', id);
    });
  }

  // ---- votes ----

  setVote(stationId: string, jobId: string, vote: 'up' | 'down' | null, at: number): void {
    if (vote === null) this.db.run('DELETE FROM radio_votes WHERE station_id = ? AND job_id = ?', stationId, jobId);
    else this.db.run('INSERT INTO radio_votes (station_id, job_id, vote, at) VALUES (?,?,?,?) ON CONFLICT(station_id, job_id) DO UPDATE SET vote = excluded.vote, at = excluded.at', stationId, jobId, vote, at);
  }

  votes(stationId: string): Map<string, 'up' | 'down'> {
    return new Map(this.db.all<{ job_id: string; vote: 'up' | 'down' }>('SELECT job_id, vote FROM radio_votes WHERE station_id = ?', stationId).map((row) => [row.job_id, row.vote]));
  }

  /** Is the song liked on any station? (A liked song is never expired.) */
  likedAnywhere(jobId: string): boolean {
    return this.db.get("SELECT 1 AS x FROM radio_votes WHERE job_id = ? AND vote = 'up' LIMIT 1", jobId) !== undefined;
  }

  // ---- plays ----

  addPlay(stationId: string, jobId: string, at: number, skipped: boolean): void {
    this.db.run('INSERT INTO radio_plays (station_id, job_id, played_at, skipped) VALUES (?,?,?,?)', stationId, jobId, at, skipped ? 1 : 0);
    // A station's history is for "do not repeat yourself": the last 2000 plays are plenty.
    this.db.run('DELETE FROM radio_plays WHERE station_id = ? AND id <= (SELECT id FROM radio_plays WHERE station_id = ? ORDER BY id DESC LIMIT 1 OFFSET 2000)', stationId, stationId);
  }

  /** Per song: how often it played on the station and when last. */
  plays(stationId: string): Map<string, { plays: number; last: number }> {
    return new Map(this.db.all<{ job_id: string; n: number; last: number }>('SELECT job_id, COUNT(*) AS n, MAX(played_at) AS last FROM radio_plays WHERE station_id = ? GROUP BY job_id', stationId).map((row) => [row.job_id, { plays: row.n, last: row.last }]));
  }

  playCount(stationId: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM radio_plays WHERE station_id = ?', stationId)?.n ?? 0;
  }

  // ---- composed songs ----

  addComposed(jobId: string, stationId: string, owner: string, title: string, request: string, at: number): void {
    this.db.run('INSERT OR REPLACE INTO radio_composed (job_id, station_id, owner, title, request, created_at) VALUES (?,?,?,?,?,?)', jobId, stationId, owner, title, request, at);
  }

  composedSince(owner: string, since: number): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM radio_composed WHERE owner = ? AND created_at >= ?', owner, since)?.n ?? 0;
  }

  composedOf(stationId: string): { job_id: string; title: string; request: string; created_at: number }[] {
    return this.db.all<{ job_id: string; title: string; request: string; created_at: number }>('SELECT job_id, title, request, created_at FROM radio_composed WHERE station_id = ? ORDER BY created_at DESC LIMIT 500', stationId);
  }

  /** Composed songs older than `before`, oldest first: candidates for expiry. */
  composedBefore(before: number, limit = 200): { job_id: string; station_id: string }[] {
    return this.db.all<{ job_id: string; station_id: string }>('SELECT job_id, station_id FROM radio_composed WHERE created_at < ? ORDER BY created_at LIMIT ?', before, limit);
  }

  forgetComposed(jobId: string): void {
    this.db.run('DELETE FROM radio_composed WHERE job_id = ?', jobId);
  }
}
