/** UI-F09: audit search/date range/server-side CSV; logs "all errors since…"; the queue's Undo bar. */
import { describe, expect, it } from 'vitest';
import { MoonPieErrorSchema } from '@moonpie/shared';
import { auditQuery, dayBound } from '../../src/pages/settings/sections/AuditSection';
import { errorsText, sinceSeconds } from '../../src/pages/logs/ErrorsSince';
import { pendingCancelText, undoLeft } from '../../src/pages/queue/model';
import { conforms, harness } from '../contract/harness';

describe('audit filters', () => {
  it('turns the day inputs into a range that includes the "to" day', () => {
    const from = dayBound('2026-12-01') as number;
    const to = dayBound('2026-12-01', true) as number;
    expect(to - from).toBe(86_400);
    expect(new Date(from * 1000).getHours()).toBe(0);
    expect(dayBound('')).toBeUndefined();
    expect(dayBound('yesterday')).toBeUndefined();
  });

  it('sends only the filters that are set', () => {
    expect(auditQuery({ area: '', actor: '', text: '  ', from: '', to: '', outcome: 'all' })).toEqual({});
    expect(auditQuery({ area: 'auth.', actor: 'user:u1', text: ' wrong password ', from: '', to: '', outcome: 'failed' })).toEqual({ action: 'auth.', actor: 'user:u1', q: 'wrong password', ok: 0 });
  });

  it('the mock searches, ranges and exports like the server', async () => {
    const h = harness();
    const page = await h.json<{ entries: { action: string; time: number; ok: boolean }[] }>('/api/audit?limit=500');
    expect(page.entries.length).toBeGreaterThan(2);
    const failed = await h.json<{ entries: { ok: boolean }[] }>('/api/audit?ok=0&limit=500');
    expect(failed.entries.every((e) => !e.ok)).toBe(true);
    const newest = page.entries[0] as { time: number; action: string };
    const ranged = await h.json<{ entries: { time: number }[] }>(`/api/audit?since=${newest.time}&limit=500`);
    expect(ranged.entries.every((e) => e.time >= newest.time)).toBe(true);
    const found = await h.json<{ entries: { action: string }[] }>(`/api/audit?q=${encodeURIComponent(newest.action)}&limit=500`);
    expect(found.entries.length).toBeGreaterThan(0);
    const csv = await h.call('GET', '/api/audit/export?ok=0');
    expect(csv.headers.get('content-type')).toMatch(/^text\/csv/);
    const text = await csv.text();
    expect(text.split('\n')[0]).toBe('id,time,actor,actor_label,action,target,ip,outcome,detail');
    expect(text.trim().split('\n').slice(1).every((line) => line.includes(',failed,'))).toBe(true);
  });
});

describe('all errors since', () => {
  it('reads the choices', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(sinceSeconds('1h', '', now)).toBe(now / 1000 - 3600);
    expect(sinceSeconds('7d', '', now)).toBe(now / 1000 - 7 * 86_400);
    expect(sinceSeconds('custom', '', now)).toBeNull();
    expect(sinceSeconds('custom', '2026-12-01T08:30', now)).toBe(Date.parse('2026-12-01T08:30') / 1000);
  });

  it('saves each line with its time and log', () => {
    expect(errorsText({ matches: [{ text: 'boom', level: 'error', log_id: 'worker-a', rotation: 1, time: 0 }] })).toBe('1970-01-01T00:00:00.000Z [worker-a.1] boom');
  });

  it('the mock lists errors of every log since a time', async () => {
    const h = harness();
    const r = await h.json<{ matches: { log_id: string; level: string; time: number }[] }>(`/api/log-errors?since=${Math.floor(Date.now() / 1000) - 86_400}`);
    expect(r.matches.length).toBeGreaterThan(0);
    expect(r.matches.every((m) => m.level === 'error')).toBe(true);
    expect(new Set(r.matches.map((m) => m.log_id)).size).toBeGreaterThan(1);
    conforms(MoonPieErrorSchema, await h.json('/api/log-errors', { status: 400 }), 'no since');
  });
});

describe('the queue Undo bar', () => {
  it('counts down and words what will happen', () => {
    expect(undoLeft({ at: 110 }, 101.2)).toBe(9);
    expect(undoLeft({ at: 110 }, 120)).toBe(0);
    expect(pendingCancelText({ ids: ['a', 'b', 'c'], what: 'for flux-dev' }, 8)).toBe('3 waiting jobs for flux-dev will be cancelled in 8 s');
    expect(pendingCancelText({ ids: ['a'], what: 'from alice' }, 0)).toBe('1 waiting job from alice is being cancelled');
  });
});
