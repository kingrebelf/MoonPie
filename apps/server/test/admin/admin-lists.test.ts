/** UI-F09: audit search, date range and server-side CSV; logs "all errors since…". */
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditCsvRow } from '../../src/auth/audit.js';
import { lineTime } from '../../src/admin/logs.js';
import { startTestServer, type TestServer } from '../helpers.js';

describe('audit search and export', () => {
  let server: TestServer;
  let admin: string;
  beforeAll(async () => {
    server = await startTestServer();
    admin = server.createKey({ name: 'owner', scopes: ['admin'] }).key;
    const db = server.app.ctx.db;
    const add = (time: number, action: string, target: string | null, ok: number, detail: object) =>
      db.run('INSERT INTO audit_log (time, actor, actor_label, action, target, ip, ok, detail) VALUES (?,?,?,?,?,?,?,?)', time, 'user:u1', 'alice', action, target, '10.0.0.7', ok, JSON.stringify(detail));
    add(1_000, 'key.create', 'k_100%', 1, { name: 'ci runner' });
    add(2_000, 'auth.login', null, 0, { reason: 'wrong_password' });
    add(3_000, 'settings.update', 'settings.queue.max_length', 1, { settings: ['settings.queue.max_length'] });
    add(4_000, 'key.delete', '=cmd|calc', 1, {});
  });
  afterAll(() => server.close());

  it('filters by words, dates and outcome on the server', async () => {
    const page = async (q: string) => (await server.call(`/api/audit?${q}`, { key: admin })).json.entries.map((e: { action: string }) => e.action);
    expect(await page('q=runner')).toEqual(['key.create']);
    expect(await page('q=QUEUE%20max')).toEqual(['settings.update']);
    // LIKE wildcards are literal.
    expect(await page('q=100%25')).toEqual(['key.create']);
    expect(await page('q=r_n')).toEqual([]);
    expect(await page('since=1500&until=3500')).toEqual(['settings.update', 'auth.login']);
    expect(await page('ok=0')).toEqual(['auth.login']);
    expect(await page('action=key.&since=2000')).toEqual(['key.delete']);
    expect((await server.call('/api/audit?since=yesterday', { key: admin })).status).toBe(400);
    expect((await server.call('/api/audit?ok=maybe', { key: admin })).status).toBe(400);
  });

  it('exports every matching entry as CSV, safe for spreadsheets, and audits the export', async () => {
    const res = await server.call('/api/audit/export?action=key.', { key: admin });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="moonpie-audit-.*\.csv"/);
    const rows = res.text.trim().split('\n');
    expect(rows[0]).toBe('id,time,actor,actor_label,action,target,ip,outcome,detail');
    expect(rows.slice(1).map((r) => r.split(',')[4])).toEqual(['key.delete', 'key.create']);
    // A cell that starts like a formula is defused.
    expect(rows[1]).toContain(",'=cmd|calc,");
    const exported = server.app.ctx.db.get<{ action: string }>("SELECT action FROM audit_log WHERE action = 'audit.export'");
    expect(exported?.action).toBe('audit.export');
    // Not for a key without admin.
    const user = server.createKey({ name: 'u', scopes: ['llm'] }).key;
    expect((await server.call('/api/audit/export', { key: user })).status).toBe(403);
  });

  it('caps an export and says what was left out', () => {
    const lines = [...server.app.ctx.audit.csv({ action: 'key.' }, 1)];
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(/^# 1 older matching entries were left out/);
  });

  it('quotes commas, quotes and newlines', () => {
    const row = auditCsvRow({ id: 1, time: 0, actor: 'system', actor_label: null, action: 'a.b', target: 'x,"y"\nz', ip: null, ok: false, detail: {} });
    expect(row).toBe('1,1970-01-01T00:00:00.000Z,system,,a.b,"x,""y""\nz",,failed,{}');
  });
});

describe('every error since a time, over all logs', () => {
  let server: TestServer;
  let admin: string;
  beforeAll(async () => {
    server = await startTestServer();
    admin = server.createKey({ name: 'owner', scopes: ['admin'] }).key;
    const dir = server.app.ctx.paths.logs;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'worker-image-gpu1.log'), [
      '[moonpie 2026-12-01T10:00:00.000Z] starting: python -m worker',
      '2026-12-01 10:00:05,120Z ERROR old failure before the window',
      '2026-12-01 12:00:00,000Z INFO fine',
      '2026-12-01 12:00:01,000Z ERROR job img_1 failed: CUDA out of memory',
      'Traceback (most recent call last):',
      '  File "engine.py", line 1, in run',
      'torch.OutOfMemoryError: CUDA out of memory',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'llm-qwen-gpu0.log'), 'error: something before any time\n[moonpie 2026-12-01T12:30:00.000Z] starting\nsrv error: model failed to load\n');
    writeFileSync(join(dir, 'old.log'), '2026-11-01 00:00:00Z ERROR long ago\n');
    utimesSync(join(dir, 'old.log'), new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z'));
    appendFileSync(join(dir, 'server.log'), `${JSON.stringify({ level: 50, time: '2026-12-01T11:00:00.000Z', msg: 'replica failed' })}\n`);
  });
  afterAll(() => server.close());

  it('reads the time of the usual line shapes', () => {
    expect(lineTime('{"level":50,"time":"2026-12-01T11:00:00.000Z","msg":"x"}')).toBe(Date.parse('2026-12-01T11:00:00Z') / 1000);
    expect(lineTime('{"level":50,"time":1764586800000,"msg":"x"}')).toBe(1764586800);
    expect(lineTime('[moonpie 2026-12-01T12:30:00.000Z] exited')).toBe(Date.parse('2026-12-01T12:30:00Z') / 1000);
    expect(lineTime('2026-12-02T04:22:46Z INF Registered tunnel')).toBe(Date.parse('2026-12-02T04:22:46Z') / 1000);
    expect(lineTime('2026-12-01 12:00:01,250+0100 ERROR x')).toBe(Date.parse('2026-12-01T12:00:01.250+01:00') / 1000);
    expect(lineTime('  File "engine.py", line 1')).toBeNull();
  });

  it('lists the errors since then, oldest first, tracebacks with their record', async () => {
    const since = Date.parse('2026-12-01T10:30:00Z') / 1000;
    const res = await server.call(`/api/log-errors?since=${since}`, { key: admin });
    expect(res.status).toBe(200);
    const texts = res.json.matches.map((m: { log_id: string; text: string }) => `${m.log_id}: ${m.text}`);
    expect(texts).toEqual([
      'server: {"level":50,"time":"2026-12-01T11:00:00.000Z","msg":"replica failed"}',
      'worker-image-gpu1: 2026-12-01 12:00:01,000Z ERROR job img_1 failed: CUDA out of memory',
      'worker-image-gpu1: Traceback (most recent call last):',
      'worker-image-gpu1:   File "engine.py", line 1, in run',
      'worker-image-gpu1: torch.OutOfMemoryError: CUDA out of memory',
      'llm-qwen-gpu0: srv error: model failed to load',
    ]);
    expect(res.json.undated).toBe(1);
    // Only some logs.
    const one = await server.call(`/api/log-errors?since=${since}&ids=llm-qwen-gpu0`, { key: admin });
    expect(one.json.matches).toHaveLength(1);
    expect((await server.call('/api/log-errors', { key: admin })).status).toBe(400);
    const user = server.createKey({ name: 'u', scopes: ['llm'] }).key;
    expect((await server.call(`/api/log-errors?since=${since}`, { key: user })).status).toBe(403);
  });
});
