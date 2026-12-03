/**
 * Models → Health: the pure helpers, the mock routes through the real client (who may call them, a check round trip),
 * and a worker card rendered from a report.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPTIONAL_WORKERS, type InstallHealthWorker } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { mockState } from '../../src/api/mock/state';
import { stopWorld } from '../../src/api/mock/world';
import { WorkerCard } from '../../src/pages/models/HealthTab';
import { badgeKind, groupWorkers, healthStatus, orderedChecks, summarise } from '../../src/pages/models/health-logic';

function worker(over: Partial<InstallHealthWorker> = {}, install: Partial<InstallHealthWorker['install']> = {}): InstallHealthWorker {
  return {
    id: 'sound', title: 'Sound', kind: 'sound', optional: false, adds: null, configured: true, enabled: true, running: false, last: null, problem: null,
    install: { python: '/env/bin/python', python_found: true, entry_found: true, required_paths: 2, required_paths_missing: 0, optional_paths_missing: 0, missing: [], download_bytes: 9e9, installed: true, ...install },
    ...over,
  };
}
const run = (outcome: 'pass' | 'fail' | 'timeout' | 'error', checks: { name: string; ok: boolean; required: boolean; detail: string }[] = []) => ({
  outcome, started_at: 1_700_000_000, duration_ms: 1234, exit_code: outcome === 'pass' ? 0 : 1, python: '3.11', checks, error: outcome === 'timeout' ? 'no answer within 240 s: stopped' : null, stderr_tail: '',
});

describe('health helpers', () => {
  it('picks the state a card shows, most urgent first', () => {
    expect(healthStatus(worker())).toBe('unchecked');
    expect(healthStatus(worker({}, { installed: false }))).toBe('missing');
    expect(healthStatus(worker({ last: run('fail') }))).toBe('fail');
    expect(healthStatus(worker({ last: run('pass'), running: true }))).toBe('running');
  });

  it('summarises only the workers in use, so optional extras do not count against the server', () => {
    const s = summarise({
      timeout_s: 240, concurrency: 2,
      workers: [worker({ id: 'a', last: run('pass') }), worker({ id: 'b', last: run('timeout') }), worker({ id: 'c' }), worker({ id: 'x', configured: false, optional: true }, { installed: false })],
    });
    expect(s).toEqual({ total: 3, installed: 3, passed: 1, failed: 1, running: 0, unchecked: 1 });
    expect(summarise(undefined).total).toBe(0);
  });

  it('groups in use, optional extras and the rest', () => {
    const g = groupWorkers([worker({ id: 'a' }), worker({ id: 'b', configured: false, optional: true }), worker({ id: 'c', configured: true, enabled: false }), worker({ id: 'd', configured: false })]);
    expect([g.inUse, g.optional, g.other].map((list) => list.map((w) => w.id))).toEqual([['a'], ['b'], ['c', 'd']]);
  });

  it('shows failed required checks first and maps unknown kinds', () => {
    const w = worker({ last: run('fail', [{ name: 'ok', ok: true, required: true, detail: '' }, { name: 'soft', ok: false, required: false, detail: '' }, { name: 'hard', ok: false, required: true, detail: '' }]) });
    expect(orderedChecks(w).map((c) => c.name)).toEqual(['hard', 'soft', 'ok']);
    expect(badgeKind('voice')).toBe('voice');
    expect(badgeKind('whatever')).toBe('external');
  });
});

describe('the install health mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('is admin only, like the server', () => {
    for (const [m, p] of [['GET', '/api/pool/install-health'], ['POST', '/api/pool/install-health/check'], ['POST', '/api/pool/install-health/voice/check']] as const) expect(routeNeed(m, p)).toBe('admin');
  });

  it('lists the core workers and every optional extra with what it adds', async () => {
    const report = await api.installHealth.list();
    const ids = report.workers.map((w) => w.id);
    for (const id of Object.keys(OPTIONAL_WORKERS)) expect(ids).toContain(id);
    const sa3 = report.workers.find((w) => w.id === 'sound-sa3');
    expect(sa3).toMatchObject({ optional: true, configured: false, install: { installed: false, python_found: false } });
    expect(sa3?.adds).toBe(OPTIONAL_WORKERS['sound-sa3']?.adds);
  });

  it('runs a check and keeps its result; refuses a worker that does not exist', async () => {
    const voice = await api.installHealth.check('voice');
    expect(voice.last?.outcome).toBe('pass');
    expect(voice.last?.checks.find((c) => c.name === 'cuda')).toMatchObject({ ok: false, required: false });
    const indextts = await api.installHealth.check('voice-indextts');
    expect(indextts.last?.outcome).toBe('fail');
    const levo = await api.installHealth.check('music-levo');
    expect(levo.last).toMatchObject({ outcome: 'error', error: expect.stringMatching(/not installed/) });
    await expect(api.installHealth.check('nope')).rejects.toMatchObject({ status: 404 });
    expect((await api.installHealth.list()).workers.find((w) => w.id === 'voice')?.last?.outcome).toBe('pass');
  });

  it('refuses an operator', async () => {
    const owner = mockState.user;
    mockState.user = owner ? { ...owner, role: 'operator' } : owner;
    try {
      await expect(api.installHealth.list()).rejects.toMatchObject({ status: 403 });
    } finally {
      mockState.user = owner;
    }
  });
});

describe('the worker card', () => {
  const html = (w: InstallHealthWorker): string => renderToStaticMarkup(createElement(WorkerCard, { worker: w, onCheck: async () => undefined }));

  it('shows a passed check with its kind badge and run button', () => {
    const out = html(worker({ last: run('pass', [{ name: 'import:torch', ok: true, required: true, detail: '2.9' }]) }));
    expect(out).toContain('Passed');
    expect(out).toContain('mh-card--pass');
    expect(out).toContain('Check again');
    expect(out).toContain('mp-tile'); // the kind icon tile (visual kit)
  });

  it('lists what an optional extra still needs, and cannot be run without its Python', () => {
    const out = html(worker({ id: 'voice-cosyvoice', optional: true, configured: false, adds: 'Speech you describe in words.' }, { installed: false, python_found: false, missing: ['Python environment: /x/bin/python was not found'] }));
    expect(out).toContain('Not installed');
    expect(out).toContain('Still needed');
    expect(out).toContain('Python environment: /x/bin/python was not found');
    expect(out).toContain('workers/voice-cosyvoice/README.md');
    expect(out).toContain('Speech you describe in words.');
    expect(out).toMatch(/<button[^>]*disabled[^>]*data-testid="health-run-voice-cosyvoice"/);
  });

  it('says why a check did not finish', () => {
    expect(html(worker({ last: run('timeout') }))).toContain('no answer within 240 s: stopped');
  });
});
