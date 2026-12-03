import { describe, expect, it } from 'vitest';
import type { AdminQueueJob, AdminQueueSnapshot } from '@moonpie/shared';
import { DEFAULT_FILTER, cancelInParts, cancelSummary, keepShown, jobTitle, kindCounts, lanes, matches, ownerText, prune, shortAge, toggleAll } from '../../src/pages/queue/model';

const job = (over: Partial<AdminQueueJob>): AdminQueueJob => ({
  id: 'img_aaaaaaaaaaaa', kind: 'image', model: 'flux', op: 'generate', state: 'queued', class: 'standard', position: 1, movable: true, cancelling: false, progress: 0, message: null,
  owner: { kind: 'key', id: 'k1', name: 'alice' }, label: 'A lighthouse', gpu: null, replica: null, created_at: 100, started_at: null, age_s: 10, waiting_reason: null, hidden: false, incognito: false,
  ...over,
});

const snap = (jobs: AdminQueueJob[]): AdminQueueSnapshot => ({
  jobs,
  models: [{ model: 'flux', waiting: 2, running: 1, capacity: 1, free_slots: 0, oldest_wait_s: 30 }],
  totals: { queued: 2, loading: 0, running: 1 },
  generated_at: 200,
});

describe('admin queue page model', () => {
  const run = job({ id: 'img_run', state: 'running', position: null, movable: false, progress: 0.5, started_at: 150, gpu: 2 });
  const w1 = job({ id: 'img_w1', position: 1 });
  const w2 = job({ id: 'img_w2', position: 2, owner: { kind: 'user', id: 'u1', name: 'bob' }, label: 'Rain' });
  const snd = job({ id: 'snd_1', kind: 'sound', model: 'moss', position: 1, hidden: true, label: null, op: 'make_peaks' });
  const all = snap([run, w2, w1, snd]);

  it('groups jobs per model, running first, waiting in line order, busiest model first', () => {
    const result = lanes(all, DEFAULT_FILTER);
    expect(result.map((l) => l.model)).toEqual(['flux', 'moss']);
    expect(result[0]?.running.map((j) => j.id)).toEqual(['img_run']);
    expect(result[0]?.waiting.map((j) => j.id)).toEqual(['img_w1', 'img_w2']);
    expect(result[0]?.stats?.capacity).toBe(1);
    expect(result[1]?.stats).toBeNull();
  });

  it('filters by state, kind, helper jobs and words', () => {
    expect(lanes(all, { ...DEFAULT_FILTER, state: 'running' }).flatMap((l) => l.running.concat(l.waiting)).map((j) => j.id)).toEqual(['img_run']);
    expect(lanes(all, { ...DEFAULT_FILTER, kinds: ['sound'] }).map((l) => l.model)).toEqual(['moss']);
    expect(lanes(all, { ...DEFAULT_FILTER, helpers: false }).map((l) => l.model)).toEqual(['flux']);
    expect(matches(w2, { ...DEFAULT_FILTER, text: 'bob rain' })).toBe(true);
    expect(matches(w2, { ...DEFAULT_FILTER, text: 'alice' })).toBe(false);
    // An incognito job's label is never searched.
    expect(matches(job({ incognito: true, label: 'secret' }), { ...DEFAULT_FILTER, text: 'secret' })).toBe(false);
  });

  it('names jobs and owners in plain words', () => {
    expect(jobTitle(w1)).toBe('A lighthouse');
    expect(jobTitle(snd)).toBe('make peaks job');
    expect(jobTitle(job({ incognito: true, label: null }))).toBe('Private job (incognito)');
    expect(ownerText(w2)).toBe('bob');
    expect(ownerText(job({ owner: { kind: 'system', id: null, name: null } }))).toBe('Server');
    expect(ownerText(job({ owner: { kind: 'key', id: 'k9', name: null } }))).toBe('key k9');
  });

  it('counts kinds, keeps the selection to live jobs and toggles groups', () => {
    expect(kindCounts(all)).toEqual([{ kind: 'image', count: 3 }, { kind: 'sound', count: 1 }]);
    const selected = new Set(['img_w1', 'gone']);
    expect([...prune(selected, all)]).toEqual(['img_w1']);
    const same = new Set(['img_w1']);
    expect(prune(same, all)).toBe(same);
    expect([...toggleAll(new Set(['img_w1']), ['img_w1', 'img_w2'])].sort()).toEqual(['img_w1', 'img_w2']);
    expect([...toggleAll(new Set(['img_w1', 'img_w2']), ['img_w1', 'img_w2'])]).toEqual([]);
    expect([...toggleAll(new Set(), [])]).toEqual([]);
  });

  it('formats ages and bulk results', () => {
    expect(shortAge(5.7)).toBe('5 s');
    expect(shortAge(125)).toBe('2 min');
    expect(shortAge(3600)).toBe('1 h');
    expect(shortAge(3900)).toBe('1 h 5 min');
    expect(shortAge(-3)).toBe('0 s');
    expect(cancelSummary([{ ok: true }])).toEqual({ title: 'Job cancelled', ok: true });
    expect(cancelSummary([{ ok: true }, { ok: true }])).toEqual({ title: '2 jobs cancelled', ok: true });
    expect(cancelSummary([{ ok: true }, { ok: false }])).toEqual({ title: '1 cancelled, 1 could not be', ok: false });
    expect(cancelSummary([{ ok: false }, { ok: false }])).toEqual({ title: 'None of the 2 jobs could be cancelled', ok: false });
  });
});

describe('the selection follows what is shown (UI-32)', () => {
  it('drops selected jobs a filter or search now hides, and keeps the set when nothing changes', () => {
    const sel = new Set(['a', 'b', 'c']);
    expect([...keepShown(sel, ['a', 'c', 'x'])]).toEqual(['a', 'c']);
    expect(keepShown(sel, ['a', 'b', 'c', 'd'])).toBe(sel);
    expect(keepShown(sel, []).size).toBe(0);
  });

  it('a part that fails as a whole does not hide the parts already cancelled', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `j${i}`);
    let call = 0;
    const rows = await cancelInParts(ids, 2, async (part) => {
      call += 1;
      if (call === 2) throw new Error('server error');
      return { results: part.map((id) => ({ id, ok: true, state: 'cancelled', error: null })) };
    }, (e) => (e as Error).message);
    expect(rows.map((r) => [r.id, r.ok])).toEqual([['j0', true], ['j1', true], ['j2', false], ['j3', false], ['j4', true]]);
    expect(rows.find((r) => !r.ok)?.error).toBe('server error');
    expect(cancelSummary(rows)).toEqual({ title: '3 cancelled, 2 could not be', ok: false });
  });
});
