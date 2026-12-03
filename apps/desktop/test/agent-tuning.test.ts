import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { AgentTuningPatchSchema, changedTuningKeys, cleanHosts, defaultAgentTuning, isValidHostPattern, priorityLabel, TUNING_RANGES, tuningAgentConfig, tuningLlmOptions } from '../src/shared/agent-tuning';
import { parseRequest } from '../src/shared/api';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, app: {}, BrowserWindow: class {}, shell: {}, Notification: class {} }));

describe('agent tuning settings', () => {
  it('defaults equal the harness defaults and sit inside their ranges', () => {
    const d = defaultAgentTuning();
    expect(d).toMatchObject({ compactionThreshold: 0.75, keepRecentFraction: 0.3, keepRecentMessages: 8, maxOldToolResultChars: 1500, loopNudgeAfter: 2, loopAbortAfter: 6, toolConcurrency: 8, subagentMaxDepth: 2, subagentConcurrency: 4, llmMaxRetries: 4, llmIdleTimeoutSec: 300, askModeReadOnlyFree: true });
    for (const [key, r] of Object.entries(TUNING_RANGES)) {
      const v = d[key as keyof typeof d] as number | null;
      if (v === null) expect(r.nullable).toBe(true);
      else expect(v >= r.min && v <= r.max).toBe(true);
    }
    expect(defaultSettings().agentTuning).toEqual(d);
    expect(changedTuningKeys(d)).toEqual([]);
  });

  it('an old settings file without the section gets the defaults', () => {
    const r = migrateSettings({ version: 4, onboarded: true });
    expect(r.settings.agentTuning).toEqual(defaultAgentTuning());
  });

  it('a bad value falls back on its own and host lists are cleaned', () => {
    const r = migrateSettings({ version: 4, agentTuning: { toolConcurrency: 999, loopNudgeAfter: 3, compactionThreshold: 'x', webFetchAllowedHosts: ['Wiki.LAN', 'wiki.lan', 'http://bad/', '*.corp.example'] } });
    const t = r.settings.agentTuning;
    expect(t.toolConcurrency).toBe(8);
    expect(t.compactionThreshold).toBe(0.75);
    expect(t.loopNudgeAfter).toBe(3);
    expect(t.webFetchAllowedHosts).toEqual(['wiki.lan', '*.corp.example']);
    expect(changedTuningKeys(t).sort()).toEqual(['loopNudgeAfter', 'webFetchAllowedHosts']);
  });

  it('a patch changes one field and keeps the others', () => {
    const s = applySettingsPatch(defaultSettings(), { agentTuning: { toolConcurrency: 3 } });
    expect(s.agentTuning.toolConcurrency).toBe(3);
    expect(s.agentTuning.subagentConcurrency).toBe(4);
    const back = applySettingsPatch(s, { agentTuning: defaultAgentTuning() });
    expect(back.agentTuning).toEqual(defaultAgentTuning());
  });

  it('the IPC patch refuses values outside a range and bad hosts', () => {
    expect(() => parseRequest('settings.update', { agentTuning: { compactionThreshold: 0.9, maxToolOutputChars: null } })).not.toThrow();
    expect(() => parseRequest('settings.update', { agentTuning: { webFetchBlockedHosts: ['ads.example.com', '*.track.example'] } })).not.toThrow();
    for (const bad of [{ compactionThreshold: 0.99 }, { toolConcurrency: 0 }, { toolConcurrency: 1.5 }, { subagentMaxDepth: 9 }, { llmIdleTimeoutSec: 5 }, { webFetchAllowedHosts: ['http://x.com/path'] }, { webFetchMaxMb: null }, { unknown: 1 }]) {
      expect(() => parseRequest('settings.update', { agentTuning: bad }), JSON.stringify(bad)).toThrow(ZodError);
    }
    expect(AgentTuningPatchSchema.safeParse({ webFetchAllowedHosts: Array.from({ length: 101 }, (_, i) => `h${i}.example`) }).success).toBe(false);
  });

  it('host patterns', () => {
    for (const ok of ['example.com', 'a.b.example.com', '*.example.com', 'localhost', '10.0.0.5', 'my-wiki']) expect(isValidHostPattern(ok), ok).toBe(true);
    for (const bad of ['', 'http://x.com', 'x.com/a', 'x.com:80', '*', '*.', 'a..b', '-a.com', 'a b']) expect(isValidHostPattern(bad), bad).toBe(false);
    expect(cleanHosts([' A.com ', 'a.com', 'nope/'])).toEqual(['a.com']);
  });

  it('maps onto the harness config', () => {
    const t = { ...defaultAgentTuning(), loopNudgeAfter: 5, loopAbortAfter: 3, maxToolOutputChars: 50_000, subagentMaxTurns: 12, webFetchAllowedHosts: ['wiki.lan'], webFetchMaxMb: 2, webFetchTimeoutSec: 45, askModeReadOnlyFree: false, compactionEnabled: false };
    const c = tuningAgentConfig(t);
    expect(c.loopDetection).toEqual({ nudgeAfter: 5, abortAfter: 6 });
    expect(c.maxToolOutputChars).toBe(50_000);
    expect(c.subagents).toEqual({ maxDepth: 2, concurrency: 4, maxTurns: 12 });
    expect(c.webFetch).toEqual({ allowedHosts: ['wiki.lan'], maxBytes: 2 * 1024 * 1024, timeoutMs: 45_000 });
    expect(c.compaction).toMatchObject({ enabled: false, threshold: 0.75, keepRecentFraction: 0.3, keepRecentMessages: 8, maxOldToolResultChars: 1500 });
    expect(c.askModeAllowsReadOnlyCommands).toBe(false);
    // "Auto" leaves the harness to decide.
    const d = tuningAgentConfig(defaultAgentTuning());
    expect('maxToolOutputChars' in d).toBe(false);
    expect(d.subagents).toEqual({ maxDepth: 2, concurrency: 4 });
    expect(d.webFetch).toEqual({ maxBytes: 5 * 1024 * 1024, timeoutMs: 30_000 });
    expect(tuningLlmOptions({ ...defaultAgentTuning(), llmMaxRetries: 0, llmIdleTimeoutSec: 600 })).toEqual({ retry: { maxRetries: 0 }, idleTimeoutMs: 600_000 });
  });
});

describe('fleet control channels', () => {
  const local = { kind: 'local', cwd: '/tmp/x' };
  it('validates mode, priority and per-task priority on create', () => {
    expect(() => parseRequest('fleet.setPermissionMode', { fleetId: 'f', mode: 'auto' })).not.toThrow();
    expect(() => parseRequest('fleet.setPermissionMode', { fleetId: 'f', taskId: 't001', mode: 'bypass', confirmBypass: true })).not.toThrow();
    expect(() => parseRequest('fleet.setPermissionMode', { fleetId: 'f', mode: 'yolo' })).toThrow(ZodError);
    expect(() => parseRequest('fleet.setPriority', { fleetId: 'f', taskId: 't001', priority: 2 })).not.toThrow();
    for (const priority of [11, -11, 1.5, '2']) expect(() => parseRequest('fleet.setPriority', { fleetId: 'f', taskId: 't001', priority })).toThrow(ZodError);
    expect(() => parseRequest('fleet.create', { name: 'f', tasks: [{ label: 'a', prompt: 'do', env: local, priority: 1 }], concurrency: 1, model: 'm', permissionMode: 'ask' })).not.toThrow();
    expect(() => parseRequest('fleet.create', { name: 'f', tasks: [{ label: 'a', prompt: 'do', env: local, priority: 50 }], concurrency: 1, model: 'm', permissionMode: 'ask' })).toThrow(ZodError);
    expect(priorityLabel(2)).toBe('Urgent');
    expect(priorityLabel(5)).toBe('High (+5)');
    expect(priorityLabel(-3)).toBe('Low (-3)');
  });
});

describe('FleetManager live controls', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function setup() {
    dir = await mkdtemp(nodePath.join(os.tmpdir(), 'mp-fleet-tune-'));
    const { FleetManager } = await import('../src/main/fleets');
    const settings = { value: defaultSettings() };
    const events: { type: string }[] = [];
    const ctx = { paths: { fleets: dir }, settings, emit: (e: { type: string }) => events.push(e), log: () => {} };
    const configCalls: { taskMode: string; cwd: string }[] = [];
    // Agents never get a config: they stay "starting", so the queue can be inspected without a model.
    const runtime = { config: (req: { mode: string; spec: { cwd: string } }) => (configCalls.push({ taskMode: req.mode, cwd: req.spec.cwd }), new Promise(() => {})) };
    const envs = { acquire: async () => ({ env: {}, release: async () => {} }), label: (e: { cwd: string }) => e.cwd };
    const approvals = { add: () => {}, settled: () => {}, dropPrefix: () => {}, list: () => [] };
    const fleets = new FleetManager(ctx as never, envs as never, runtime as never, approvals as never, {} as never, {} as never);
    return { fleets, configCalls, events };
  }

  it('changes priority and permission mode of queued agents', async () => {
    const { fleets, configCalls } = await setup();
    const tasks = ['a', 'b', 'c'].map((n) => ({ label: n, prompt: `do ${n}`, env: { kind: 'local' as const, cwd: `/w/${n}` } }));
    const info = await fleets.create({ name: 'F', tasks, concurrency: 1, model: 'm', permissionMode: 'ask' });
    await vi.waitFor(() => expect(configCalls.length).toBe(1));
    expect(configCalls[0]).toEqual({ taskMode: 'ask', cwd: '/w/a' });

    // c jumps the queue; b gets its own mode.
    let next = fleets.setPriority(info.id, 't003', 2);
    expect(next.tasks.find((t) => t.id === 't003')?.priority).toBe(2);
    expect(() => fleets.setPermissionMode(info.id, 'bypass', { taskId: 't002' })).toThrow(/confirmation/);
    next = fleets.setPermissionMode(info.id, 'auto', { taskId: 't002' });
    expect(next.tasks.find((t) => t.id === 't002')?.permissionMode).toBe('auto');
    expect(next.permissionMode).toBe('ask');
    const queued = fleets.get(info.id).agents.filter((a) => a.state === 'queued').sort((x, y) => (x.queuePosition ?? 0) - (y.queuePosition ?? 0));
    expect(queued.map((a) => a.id)).toEqual(['t003', 't002']);

    fleets.setConcurrency(info.id, 3);
    await vi.waitFor(() => expect(configCalls.length).toBe(3));
    expect(configCalls.slice(1)).toEqual([
      { taskMode: 'ask', cwd: '/w/c' },
      { taskMode: 'auto', cwd: '/w/b' },
    ]);

    // The whole fleet: clears per-task modes.
    next = fleets.setPermissionMode(info.id, 'bypass', { confirmBypass: true });
    expect(next.permissionMode).toBe('bypass');
    expect(next.tasks.every((t) => !t.permissionMode)).toBe(true);
    expect(() => fleets.setPriority(info.id, 'nope', 1)).toThrow(/not part/);
    await fleets.dispose();
  });
});
