import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.js';

export type Row = Record<string, unknown>;
export type Param = SQLInputValue;

/**
 * A database file is 0600 whoever created it and under whatever umask (an installer step, a CLI command run from a
 * shell). SQLite gives the `-wal` and `-shm` files the mode of the main file, so this runs before WAL is switched on.
 */
export function makePrivate(file: string): void {
  try {
    if (statSync(file).mode & 0o077) chmodSync(file, 0o600);
  } catch {
    // A file that cannot be stat'ed or changed is reported by `doctor`; opening it is not refused for that.
  }
}

/** Thin wrapper over `node:sqlite` with a statement cache, transactions and migrations. */
export class Database {
  readonly raw: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(readonly file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    if (file !== ':memory:') makePrivate(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.raw.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
    const result = this.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  get<T extends Row = Row>(sql: string, ...params: Param[]): T | undefined {
    return this.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends Row = Row>(sql: string, ...params: Param[]): T[] {
    return this.prepare(sql).all(...params) as T[];
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Run `fn` in a transaction (a savepoint when nested). Rolls back when it throws. */
  transaction<T>(fn: () => T): T {
    const name = `sp_${this.depth}`;
    this.raw.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    this.depth += 1;
    try {
      const result = fn();
      this.depth -= 1;
      this.raw.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (error) {
      this.depth -= 1;
      this.raw.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }

  schemaVersion(): number {
    const row = this.get<{ user_version: number }>('PRAGMA user_version');
    return row?.user_version ?? 0;
  }

  /** Apply every migration newer than the stored version. Returns the versions applied. */
  migrate(): number[] {
    const applied: number[] = [];
    const current = this.schemaVersion();
    const latest = MIGRATIONS.length;
    if (current > latest) {
      throw new Error(`database schema version ${current} is newer than this server understands (${latest}); upgrade the server`);
    }
    for (let version = current + 1; version <= latest; version += 1) {
      const migration = MIGRATIONS[version - 1] as (typeof MIGRATIONS)[number];
      this.transaction(() => {
        if (typeof migration === 'string') this.raw.exec(migration);
        else migration(this);
        this.raw.exec(`PRAGMA user_version = ${version}`);
      });
      applied.push(version);
    }
    return applied;
  }

  /** Consistent copy of the live database into a new file. */
  backupTo(file: string): void {
    this.raw.prepare('VACUUM INTO ?').run(file);
  }

  close(): void {
    this.statements.clear();
    this.raw.close();
  }
}
