import type { RecipeDoc, RecipeRunState, RecipeRunStep, RecipeTrigger, PriorityClass } from '@moonpie/shared';
import type { Database } from '../db/database.js';

/**
 * Recipes and their runs. The tables belong to this module (made here, like the schedules' and the agents'), so the
 * core migrations do not change. A run keeps its own copy of the recipe: editing a recipe never changes a run.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0,
    doc TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS recipes_owner ON recipes (owner);
  CREATE TABLE IF NOT EXISTS recipe_runs (
    id TEXT PRIMARY KEY,
    recipe_id TEXT,
    owner TEXT NOT NULL,
    key_id TEXT,
    user_id TEXT,
    state TEXT NOT NULL,
    trigger TEXT NOT NULL,
    priority TEXT NOT NULL,
    inputs TEXT NOT NULL,
    steps TEXT NOT NULL,
    doc TEXT NOT NULL,
    error TEXT,
    created_at REAL NOT NULL,
    finished_at REAL
  );
  CREATE INDEX IF NOT EXISTS recipe_runs_recipe ON recipe_runs (recipe_id, created_at);
  CREATE INDEX IF NOT EXISTS recipe_runs_owner ON recipe_runs (owner, created_at);
`;

export interface RecipeRow {
  id: string;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  name: string;
  shared: boolean;
  doc: RecipeDoc;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  recipe_id: string | null;
  owner: string;
  key_id: string | null;
  user_id: string | null;
  state: RecipeRunState;
  trigger: RecipeTrigger;
  priority: PriorityClass;
  inputs: Record<string, string>;
  steps: RecipeRunStep[];
  doc: RecipeDoc;
  error: string | null;
  created_at: number;
  finished_at: number | null;
}

type Raw = Record<string, unknown>;
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const json = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === 'string' ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
};

const toRecipe = (raw: Raw): RecipeRow => ({
  id: String(raw.id), owner: String(raw.owner), key_id: str(raw.key_id), user_id: str(raw.user_id), name: String(raw.name), shared: Number(raw.shared) === 1,
  doc: json<RecipeDoc>(raw.doc, { format: 'moonpie-recipe', version: 1, name: String(raw.name), description: '', blanks: [], steps: [] }), created_at: Number(raw.created_at), updated_at: Number(raw.updated_at),
});

const toRun = (raw: Raw): RunRow => ({
  id: String(raw.id), recipe_id: str(raw.recipe_id), owner: String(raw.owner), key_id: str(raw.key_id), user_id: str(raw.user_id), state: String(raw.state) as RecipeRunState,
  trigger: String(raw.trigger) as RecipeTrigger, priority: String(raw.priority) as PriorityClass, inputs: json<Record<string, string>>(raw.inputs, {}), steps: json<RecipeRunStep[]>(raw.steps, []),
  doc: json<RecipeDoc>(raw.doc, { format: 'moonpie-recipe', version: 1, name: '', description: '', blanks: [], steps: [] }), error: str(raw.error), created_at: Number(raw.created_at),
  finished_at: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
});

export class RecipeStore {
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
  }

  recipe(id: string): RecipeRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM recipes WHERE id = ?', id);
    return raw ? toRecipe(raw) : null;
  }

  /** The owner's recipes and the shared ones (`owner` null: every recipe). */
  recipes(owner: string | null): RecipeRow[] {
    const rows = owner === null ? this.db.all<Raw>('SELECT * FROM recipes ORDER BY name COLLATE NOCASE') : this.db.all<Raw>('SELECT * FROM recipes WHERE owner = ? OR shared = 1 ORDER BY name COLLATE NOCASE', owner);
    return rows.map(toRecipe);
  }

  countOf(owner: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recipes WHERE owner = ?', owner)?.n ?? 0;
  }

  insertRecipe(row: RecipeRow): void {
    this.db.run('INSERT INTO recipes (id, owner, key_id, user_id, name, shared, doc, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', row.id, row.owner, row.key_id, row.user_id, row.name, row.shared ? 1 : 0, JSON.stringify(row.doc), row.created_at, row.updated_at);
  }

  updateRecipe(row: RecipeRow): void {
    this.db.run('UPDATE recipes SET name = ?, shared = ?, doc = ?, updated_at = ? WHERE id = ?', row.name, row.shared ? 1 : 0, JSON.stringify(row.doc), row.updated_at, row.id);
  }

  deleteRecipe(id: string): void {
    this.db.run('DELETE FROM recipes WHERE id = ?', id);
  }

  runStats(): Map<string, { runs: number; last: number | null }> {
    const rows = this.db.all<{ recipe_id: string; n: number; last: number | null }>('SELECT recipe_id, COUNT(*) AS n, MAX(created_at) AS last FROM recipe_runs WHERE recipe_id IS NOT NULL GROUP BY recipe_id');
    return new Map(rows.map((row) => [row.recipe_id, { runs: row.n, last: row.last }]));
  }

  run(id: string): RunRow | null {
    const raw = this.db.get<Raw>('SELECT * FROM recipe_runs WHERE id = ?', id);
    return raw ? toRun(raw) : null;
  }

  runs(filter: { owner?: string | null; recipeId?: string; limit: number }): RunRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.owner) {
      where.push('owner = ?');
      args.push(filter.owner);
    }
    if (filter.recipeId) {
      where.push('recipe_id = ?');
      args.push(filter.recipeId);
    }
    return this.db.all<Raw>(`SELECT * FROM recipe_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, ...args, filter.limit).map(toRun);
  }

  unfinished(): RunRow[] {
    return this.db.all<Raw>("SELECT * FROM recipe_runs WHERE state IN ('running','awaiting_pick') ORDER BY created_at").map(toRun);
  }

  insertRun(row: RunRow): void {
    this.db.run(
      'INSERT INTO recipe_runs (id, recipe_id, owner, key_id, user_id, state, trigger, priority, inputs, steps, doc, error, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.recipe_id, row.owner, row.key_id, row.user_id, row.state, row.trigger, row.priority, JSON.stringify(row.inputs), JSON.stringify(row.steps), JSON.stringify(row.doc), row.error, row.created_at, row.finished_at,
    );
  }

  saveRun(row: RunRow): void {
    this.db.run('UPDATE recipe_runs SET state = ?, steps = ?, error = ?, finished_at = ? WHERE id = ?', row.state, JSON.stringify(row.steps), row.error, row.finished_at, row.id);
  }

  /** Forget the oldest finished runs of a recipe beyond `keep` (their results stay in the library). */
  pruneRuns(recipeId: string, keep: number): void {
    this.db.run("DELETE FROM recipe_runs WHERE recipe_id = ? AND state NOT IN ('running','awaiting_pick') AND id NOT IN (SELECT id FROM recipe_runs WHERE recipe_id = ? ORDER BY created_at DESC LIMIT ?)", recipeId, recipeId, keep);
  }

  /** Runs of a deleted recipe keep their record but no longer point at it. */
  orphanRuns(recipeId: string): void {
    this.db.run('UPDATE recipe_runs SET recipe_id = NULL WHERE recipe_id = ?', recipeId);
  }
}
