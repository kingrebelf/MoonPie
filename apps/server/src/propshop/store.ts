import type { PropBuildSettings, PropBuildState, PropConceptState, PropFile, PropPackState } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * The `prop_packs` table. Created here (`CREATE TABLE IF NOT EXISTS`), like the watchdog's and the channels' tables,
 * so the core migrations stay untouched. `style`, `settings` and `items` are JSON; a pack holds at most a few dozen
 * props, so they live in the pack's row. `owner` is `user:<id>` or `key:<id>`.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS prop_packs (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    message TEXT,
    error TEXT,
    style TEXT NOT NULL,
    settings TEXT,
    items TEXT NOT NULL DEFAULT '[]',
    collection_id TEXT,
    starts_at REAL,
    build_started_at REAL,
    finished_at REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS prop_packs_owner ON prop_packs(owner, created_at);
  CREATE INDEX IF NOT EXISTS prop_packs_state ON prop_packs(state);
`;

/** One extra view of a prop (docs/MULTIVIEW-3D.md): the drawn picture and its cut-out. */
export interface StoredView {
  angle: string;
  image_job: string | null;
  cutout_job: string | null;
}

export interface StoredItem {
  /** Stable for the life of the item (positions change when props are added or removed). */
  key: string;
  name: string;
  description: string;
  height_m: number;
  approved: boolean;
  concept: { state: PropConceptState; job_id: string | null; attempt: number; error: string | null };
  build: {
    state: PropBuildState;
    message: string | null;
    error: string | null;
    cutout_job: string | null;
    model_job: string | null;
    views: StoredView[];
    files: PropFile[];
    faces: number | null;
  };
}

export interface StoredStyle {
  sentence: string;
  palette: string[];
  reference_job: string | null;
  reference_state: PropConceptState;
  /** The pack's base seed: concept seeds derive from it, so a pack can be drawn again the same way. */
  seed: number;
  /** A style the maker typed; the planner's own is used when empty. */
  given: string;
  /** How many props were asked for (the planner's target). */
  count: number;
  /** A list the maker typed instead of the planner's. */
  given_props: { name: string; description: string; height_m: number }[];
}

export interface PackRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  title: string;
  prompt: string;
  state: PropPackState;
  message: string | null;
  error: string | null;
  style: StoredStyle;
  settings: PropBuildSettings | null;
  items: StoredItem[];
  collection_id: string | null;
  starts_at: number | null;
  build_started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

type Raw = Record<string, unknown>;
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function parse<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const EMPTY_STYLE: StoredStyle = { sentence: '', palette: [], reference_job: null, reference_state: 'pending', seed: 1, given: '', count: 8, given_props: [] };

function toRow(raw: Raw): PackRow {
  return {
    id: String(raw.id),
    owner: String(raw.owner),
    key_id: str(raw.key_id),
    user_id: str(raw.user_id),
    title: String(raw.title),
    prompt: String(raw.prompt),
    state: String(raw.state) as PropPackState,
    message: str(raw.message),
    error: str(raw.error),
    style: { ...EMPTY_STYLE, ...parse<Partial<StoredStyle>>(raw.style, {}) },
    settings: parse<PropBuildSettings | null>(raw.settings, null),
    items: parse<StoredItem[]>(raw.items, []),
    collection_id: str(raw.collection_id),
    starts_at: num(raw.starts_at),
    build_started_at: num(raw.build_started_at),
    finished_at: num(raw.finished_at),
    created_at: Number(raw.created_at),
    updated_at: Number(raw.updated_at),
  };
}

export class PackStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  insert(row: PackRow): void {
    this.db.run(
      `INSERT INTO prop_packs (id, owner, key_id, user_id, title, prompt, state, message, error, style, settings, items, collection_id, starts_at,
        build_started_at, finished_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.id, row.owner, row.key_id, row.user_id, row.title, row.prompt, row.state, row.message, row.error, JSON.stringify(row.style),
      row.settings ? JSON.stringify(row.settings) : null, JSON.stringify(row.items), row.collection_id, row.starts_at, row.build_started_at, row.finished_at,
      row.created_at, row.updated_at,
    );
  }

  save(row: PackRow): void {
    this.db.run(
      `UPDATE prop_packs SET title = ?, state = ?, message = ?, error = ?, style = ?, settings = ?, items = ?, collection_id = ?, starts_at = ?,
        build_started_at = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
      row.title, row.state, row.message, row.error, JSON.stringify(row.style), row.settings ? JSON.stringify(row.settings) : null, JSON.stringify(row.items),
      row.collection_id, row.starts_at, row.build_started_at, row.finished_at, row.updated_at, row.id,
    );
  }

  get(id: string): PackRow | null {
    const raw = this.db.get('SELECT * FROM prop_packs WHERE id = ?', id);
    return raw ? toRow(raw) : null;
  }

  /** Packs of one owner (or of everybody when `owner` is null), newest first. */
  list(owner: string | null): PackRow[] {
    return (owner === null ? this.db.all('SELECT * FROM prop_packs ORDER BY created_at DESC LIMIT 500') : this.db.all('SELECT * FROM prop_packs WHERE owner = ? ORDER BY created_at DESC LIMIT 500', owner)).map(toRow);
  }

  count(owner: string): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM prop_packs WHERE owner = ?', owner)?.n ?? 0);
  }

  /** Packs with work to pick up after a restart. */
  unfinished(): PackRow[] {
    return this.db.all("SELECT * FROM prop_packs WHERE state IN ('planning', 'concepts', 'waiting', 'building') ORDER BY created_at").map(toRow);
  }

  remove(id: string): void {
    this.db.run('DELETE FROM prop_packs WHERE id = ?', id);
  }
}
