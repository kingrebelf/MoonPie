import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentConfig, ScheduleDraft } from '@moonpie/harness';
import type { RunnerClock, Schedule } from '@moonpie/shared';
import { cappedMode, desktopNotifier, desktopScheduler, forwardToChats, hasAgentsScope, type ChatDeps, type SchedulerDeps } from '../src/main/agent-notify';
import { LocalSchedules } from '../src/main/schedules';
import { scheduledAgentConfig } from '../src/main/schedules-exec';
import type { DesktopSchedule } from '../src/shared/schedules-api';

type Call = { url: string; init: RequestInit };

function chatDeps(options: { scopes?: string[] | null; enabled?: boolean; status?: number; delivered?: number; calls?: Call[] } = {}): ChatDeps {
  const calls = options.calls ?? [];
  return {
    auth: () => ({ url: 'https://moon.example', apiKey: 'k-test' }),
    scopes: () => (options.scopes === undefined ? ['agents'] : options.scopes),
    chatsEnabled: () => options.enabled ?? true,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ delivered: options.delivered ?? 1 }), { status: options.status ?? 200 });
    }) as unknown as typeof fetch,
  };
}

describe('notify_me in the desktop app', () => {
  it('needs the setting and a key with the agents scope', () => {
    expect(hasAgentsScope(['agents'])).toBe(true);
    expect(hasAgentsScope(['admin'])).toBe(true);
    expect(hasAgentsScope(['llm'])).toBe(false);
    expect(hasAgentsScope(null)).toBe(false);
    expect(desktopNotifier(chatDeps(), 'srv')).toBeDefined();
    expect(desktopNotifier(chatDeps({ enabled: false }), 'srv')).toBeUndefined();
    expect(desktopNotifier(chatDeps({ scopes: ['llm'] }), 'srv')).toBeUndefined();
  });

  it('posts to the server with the profile key', async () => {
    const calls: Call[] = [];
    const delivered = await desktopNotifier(chatDeps({ calls }), 'srv')!.notify({ title: 'Done', text: 'Build green', level: 'success' }, {});
    expect(delivered).toBe(1);
    expect(calls[0]!.url).toBe('https://moon.example/api/channels/notify');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer k-test');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ title: 'Done', text: 'Build green', level: 'success' });
  });
});

describe('forwarding local schedule results to chats', () => {
  const msg = { title: 'Digest finished', text: 'ok', level: 'success' as const };
  it('records sent, skipped or failed and never throws', async () => {
    expect(await forwardToChats(chatDeps(), 'srv', msg)).toBe('sent');
    expect(await forwardToChats(chatDeps({ delivered: 0 }), 'srv', msg)).toBe('skipped: no linked chat');
    expect(await forwardToChats(chatDeps({ enabled: false }), 'srv', msg)).toBe('skipped: turned off in Settings');
    expect(await forwardToChats(chatDeps({ scopes: null }), 'srv', msg)).toMatch(/^skipped: no server key/);
    expect(await forwardToChats(chatDeps({ status: 404 }), 'srv', msg)).toMatch(/^failed: .*no chat channels/);
  });

  describe('LocalSchedules', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'mp-notify-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('forwards a finished run and stores the answer on the run', async () => {
      let now = Date.parse('2026-06-01T10:00:00Z');
      const clock: RunnerClock = { now: () => now, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
      const forwarded: { serverId: string | null; title: string; level: string }[] = [];
      const s = await LocalSchedules.open({
        dataDir: dir,
        clock,
        execute: async () => ({ status: 'succeeded', final_text: 'all done' }),
        notify: () => true,
        forward: async (n) => (forwarded.push({ serverId: n.serverId, title: n.title, level: n.level }), 'sent'),
      });
      s.start();
      const made = desktopScheduler(
        { createLocal: (input) => s.create(input), createServer: async () => { throw new Error('no'); }, scopes: () => ['agents'] },
        { serverId: 'srv1', spec: { kind: 'local', cwd: dir }, mode: () => 'auto' },
      );
      const info = await made.create({ name: 'Digest', prompt: 'Write it.', trigger: { type: 'interval', every: 1, unit: 'hours' }, timezone: 'UTC', where: 'local', notify: 'always', permission_mode: 'auto' }, {});
      expect(info).toMatchObject({ where: 'local', name: 'Digest', description: 'Every hour (UTC)' });
      s.runNow(info.id);
      for (let i = 0; i < 50 && !s.runs(info.id).runs[0]?.notifications?.chat; i++) await new Promise((r) => setTimeout(r, 10));
      await s.forwarded();
      expect(forwarded).toEqual([{ serverId: 'srv1', title: 'Digest finished', level: 'success' }]);
      expect(s.runs(info.id).runs[0]!.notifications).toMatchObject({ desktop: 'sent', chat: 'sent' });
      now += 1000;
      await s.stop();
    });
  });
});

describe('schedule_task in the desktop app', () => {
  const draft: ScheduleDraft = { name: 'Digest', prompt: 'p', trigger: { type: 'daily', times: ['09:00'] }, timezone: 'UTC', where: 'local', notify: 'failure', permission_mode: 'auto' };
  const localMade = (calls: unknown[]): SchedulerDeps['createLocal'] => (input) => (calls.push(input), { id: 'sch_l', name: input.schedule.name, summary: 'Every day at 09:00 (UTC)', next_run_at: 1 } as unknown as DesktopSchedule);

  it('caps the mode at the session and never above auto', () => {
    expect(cappedMode('auto', 'ask')).toBe('ask');
    expect(cappedMode('auto', 'bypass')).toBe('auto');
  });

  it('a folder session makes local schedules in that folder', async () => {
    const calls: { schedule: { task: { permission_mode: string }; notify: { on: string } }; env: unknown; serverId: string | null }[] = [];
    const s = desktopScheduler({ createLocal: localMade(calls), createServer: async () => { throw new Error('no'); }, scopes: () => ['agents'] }, { serverId: 'srv', spec: { kind: 'local', cwd: '/work' }, mode: () => 'ask' });
    expect(s.places()).toEqual(['local']);
    const info = await s.create(draft, {});
    expect(info).toMatchObject({ id: 'sch_l', where: 'local' });
    expect(calls[0]).toMatchObject({ env: { kind: 'local', cwd: '/work' }, serverId: 'srv', schedule: { task: { permission_mode: 'ask' }, notify: { on: 'failure' } } });
    await expect(s.create({ ...draft, where: 'server' }, {})).rejects.toThrow(/cannot make a server schedule/);
  });

  it('a container session offers no schedule places and makes none', async () => {
    const calls: { schedule: { task: { permission_mode: string }; notify: { on: string } }; env: unknown; serverId: string | null }[] = [];
    const s = desktopScheduler({ createLocal: localMade(calls), createServer: async () => { throw new Error('no'); }, scopes: () => ['agents'] }, { serverId: 'srv', spec: { kind: 'container', cwd: '/work', image: 'node:22', network: false }, mode: () => 'ask' });
    expect(s.places()).toEqual([]);
    await expect(s.create(draft, {})).rejects.toThrow(/cannot make a local schedule/);
    expect(calls).toHaveLength(0);
  });

  it('a server-project session makes server schedules in that project', async () => {
    const bodies: unknown[] = [];
    const deps: SchedulerDeps = {
      createLocal: localMade([]),
      createServer: async (serverId, body) => (bodies.push({ serverId, body }), { id: 'sch_s', name: body.name, summary: 'Every day at 09:00 (UTC)', next_run_at: 2 } as Schedule),
      scopes: () => ['agents'],
    };
    const s = desktopScheduler(deps, { serverId: 'srv', spec: { kind: 'project', serverId: 'srv', projectId: 'prj_1', projectName: 'P' }, mode: () => 'auto' });
    expect(s.places()).toEqual(['server']);
    expect(await s.create({ ...draft, where: 'server' }, {})).toMatchObject({ id: 'sch_s', where: 'server' });
    expect(bodies[0]).toMatchObject({ serverId: 'srv', body: { task: { project: { mode: 'existing', project_id: 'prj_1' }, permission_mode: 'auto' } } });
    const noScope = desktopScheduler({ ...deps, scopes: () => ['llm'] }, { serverId: 'srv', spec: { kind: 'project', serverId: 'srv', projectId: 'prj_1', projectName: 'P' }, mode: () => 'auto' });
    expect(noScope.places()).toEqual([]);
  });

  it('uses the session mode as it is now and the session model', async () => {
    const calls: { schedule: { task: { permission_mode: string; model?: string } } }[] = [];
    let mode: 'ask' | 'auto' = 'auto';
    const s = desktopScheduler({ createLocal: localMade(calls), createServer: async () => { throw new Error('no'); }, scopes: () => ['agents'] }, { serverId: 'srv', spec: { kind: 'local', cwd: '/work' }, model: 'qwen-coder', mode: () => mode });
    mode = 'ask';
    await s.create(draft, {});
    expect(calls[0]!.schedule.task).toMatchObject({ permission_mode: 'ask', model: 'qwen-coder' });
  });

  it('a scheduled run never drafts more schedules', () => {
    const base = { llm: { baseUrl: 'http://x', model: 'm' }, disabledTools: ['computer'], scheduler: { places: () => [], create: async () => { throw new Error('x'); } } } as unknown as AgentConfig;
    const out = scheduledAgentConfig(base, { scheduleId: 'sch_1', tools: ['read', 'schedule_task', 'notify_me'] });
    expect(out.scheduler).toBeUndefined();
    expect(out.disabledTools).toContain('schedule_task');
    expect(out.disabledTools).toContain('computer');
    expect(out.disabledTools).not.toContain('notify_me');
    expect(scheduledAgentConfig(base, undefined)).toBe(base);
  });
});
