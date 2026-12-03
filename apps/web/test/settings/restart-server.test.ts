/** UI-F02: the owner's "Restart server": what it interrupts, waiting for /health, the mock's answers. */
import { describe, expect, it } from 'vitest';
import { MoonPieErrorSchema, RestartAcceptedSchema, RestartPreviewSchema } from '@moonpie/shared';
import { restartImpact, waitForRestart } from '../../src/pages/settings/RestartServer';
import { conforms, harness } from '../contract/harness';

describe('what a restart interrupts', () => {
  it('words each kind of work, busy or not', () => {
    const idle = restartImpact({ jobs: { running: 0, queued: 0 }, llm_requests: { running: 0, waiting: 0 }, services: [], agent_sessions: 0 });
    expect(idle.every((l) => !l.busy)).toBe(true);
    const busy = restartImpact({ jobs: { running: 1, queued: 2 }, llm_requests: { running: 3, waiting: 0 }, services: [{ id: 'llm-qwen-gpu0', kind: 'llm', state: 'running' }, { id: 'cloudflared', kind: 'tunnel', state: 'running' }], agent_sessions: 1 });
    expect(busy.find((l) => l.key === 'jobs')?.text).toMatch(/^1 job runs now .* 2 jobs wait/);
    expect(busy.find((l) => l.key === 'models')?.text).toContain('llm-qwen-gpu0');
    expect(busy.find((l) => l.key === 'other')?.text).toMatch(/1 other service/);
    expect(busy.find((l) => l.key === 'agents')?.busy).toBe(true);
  });
});

describe('waiting for the server to come back', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it('waits for it to go away, then to answer again', async () => {
    const answers = [true, false, false, true];
    const c = clock();
    expect(await waitForRestart(async () => answers.shift() ?? true, { ...c, intervalMs: 1000, downMs: 60_000 })).toBe(true);
    expect(answers).toEqual([]);
  });

  it('accepts a server that was back before the first look, after a while', async () => {
    const c = clock();
    expect(await waitForRestart(async () => true, { ...c, intervalMs: 1000, downMs: 5000 })).toBe(true);
    expect(c.now()).toBe(5000);
  });

  it('gives up after the timeout', async () => {
    const c = clock();
    expect(await waitForRestart(async () => { throw new Error('down'); }, { ...c, intervalMs: 1000, timeoutMs: 10_000 })).toBe(false);
  });
});

describe('the mock server', () => {
  it('previews, refuses while the setting is off, and restarts with it on', async () => {
    const h = harness({ role: 'owner' });
    const preview = conforms(RestartPreviewSchema, await h.json('/api/system/restart'), 'preview');
    expect(preview).toMatchObject({ allowed: false, setting_on: false });
    conforms(MoonPieErrorSchema, await h.json('/api/system/restart', { body: { current_password: 'secret-pass' }, status: 403 }), 'off');
    await h.json('/api/settings', { method: 'PATCH', body: { settings: { server: { allow_ui_restart: true } } } });
    expect(conforms(RestartPreviewSchema, await h.json('/api/system/restart'), 'on').allowed).toBe(true);
    conforms(MoonPieErrorSchema, await h.json('/api/system/restart', { body: { current_password: 'wrong-one' }, status: 403 }), 'wrong password');
    conforms(RestartAcceptedSchema, await h.json('/api/system/restart', { body: { current_password: 'secret-pass' }, status: 202 }), 'accepted');
  });
});
