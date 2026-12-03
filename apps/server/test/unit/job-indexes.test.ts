// OPT-11: job lookups by JSON fields use an index, not a scan of the whole table.
import { describe, expect, it } from 'vitest';
import { Database } from '../../src/db/database.js';
import { JOB_NOT_HIDDEN, JOB_PARENT_ID } from '../../src/db/job-sql.js';
import { MIGRATIONS } from '../../src/db/migrations.js';

function filled(rows = 3000): Database {
  const db = new Database(':memory:');
  db.migrate();
  const insert = "INSERT INTO jobs (id, kind, model, state, user_id, params, created_at) VALUES (?, ?, 'm', ?, ?, ?, ?)";
  db.transaction(() => {
    for (let i = 0; i < rows; i += 1) {
      const child = i % 3 === 0;
      const meta = child ? { parent_id: `job_${i - 1}`, cache_key: `k${i % 7}`, hidden: true } : { name: `n${i}` };
      db.run(insert, `job_${i}`, i % 2 ? 'image' : 'voice', 'succeeded', `user_${i % 5}`, JSON.stringify({ op: 'x', spec: {}, meta }), 1_800_000_000 + i);
    }
  });
  db.exec('ANALYZE');
  return db;
}

const plan = (db: Database, sql: string, ...args: (string | number)[]): string =>
  db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((row) => row.detail).join(' | ');

describe('job indexes (OPT-11)', () => {
  it('the migration creates them and runs again without harm', () => {
    const db = new Database(':memory:');
    db.migrate();
    const names = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'").map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining(['jobs_parent', 'jobs_visible', 'jobs_user']));
    // An older database (before the step) upgrades; the step itself is idempotent for renumbering.
    const step = MIGRATIONS.find((migration) => typeof migration === 'string' && migration.includes('jobs_parent'));
    expect(step).toBeDefined();
    db.exec(step as string);
    db.close();
  });

  it('the cached-child lookup of every speech part searches jobs_parent (no SCAN)', () => {
    const db = filled();
    const sql = `SELECT * FROM jobs WHERE ${JOB_PARENT_ID} = ? AND json_extract(params, '$.meta.cache_key') = ? AND state IN ('succeeded','queued','loading','running') ORDER BY created_at DESC LIMIT 1`;
    const detail = plan(db, sql, 'job_299', 'k5');
    expect(detail).toContain('jobs_parent');
    expect(detail).not.toMatch(/\bSCAN\b/);
    db.close();
  });

  it('the library list without hidden jobs and the per-account count use their indexes', () => {
    const db = filled();
    const list = plan(db, `SELECT * FROM jobs WHERE kind IN (?) AND ${JOB_NOT_HIDDEN} ORDER BY created_at DESC, id DESC LIMIT 50`, 'image');
    expect(list).toMatch(/jobs_visible|jobs_kind/);
    expect(list).not.toMatch(/SCAN jobs\b(?! USING)/);
    const account = plan(db, 'SELECT COUNT(*) AS n FROM jobs WHERE user_id = ?', 'user_1');
    expect(account).toContain('jobs_user');
    db.close();
  });
});
