import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatPlanAnswer as sharedFormat, parsePlanAnswer as sharedParse, PLAN_OPTIONS as SHARED_OPTIONS } from '@moonpie/shared';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { PermissionEngine, type PermissionQuery } from '../src/permissions/engine.js';
import { PLAN_OPTIONS, clampMode, formatPlanAnswer, parsePlanAnswer, type PlanDecision } from '../src/plan/index.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { exists, read, tmpDir, waitFor, write } from './helpers/tmp.js';

const ROOT = '/work/proj';
const engine = (extra: Partial<ConstructorParameters<typeof PermissionEngine>[0]> = {}) =>
  new PermissionEngine({ mode: 'plan', workspaceRoots: [ROOT], home: '/home/dev', os: 'linux', ...extra });
const bash = (command: string): PermissionQuery => ({ tool: 'bash', risk: 'exec', command, cwd: ROOT });

describe('plan mode: permission engine', () => {
  it('allows reads and read-only commands', () => {
    const e = engine();
    expect(e.check({ tool: 'read', risk: 'read', path: `${ROOT}/src/a.ts` }).behavior).toBe('allow');
    expect(e.check({ tool: 'grep', risk: 'read', path: ROOT }).behavior).toBe('allow');
    expect(e.check(bash('ls -la && cat package.json')).behavior).toBe('allow');
    expect(e.check(bash('git status')).behavior).toBe('allow');
    // Stopping its own background command changes nothing.
    expect(e.check({ tool: 'kill_bash', risk: 'exec', internal: true }).behavior).toBe('allow');
  });

  it('refuses writes, changing commands and computer control, even with allow rules', () => {
    const e = engine({ rules: { allow: ['edit', 'write(**)', 'bash(npm test:*)', 'bash(rm:*)'] } });
    for (const q of [
      { tool: 'edit', risk: 'write', path: `${ROOT}/src/a.ts` },
      { tool: 'write', risk: 'write', path: `${ROOT}/new.txt` },
      bash('npm test'),
      bash('rm -rf build'),
      bash('echo hi > out.txt'),
      { tool: 'computer', risk: 'computer', key: 'click' },
      { tool: 'memory', risk: 'write', internal: true },
      { tool: 'mcp__db__exec', risk: 'exec', external: true },
    ] as PermissionQuery[]) {
      const v = e.check(q);
      expect(v.behavior, q.command ?? q.tool).toBe('deny');
      expect(v.reason).toMatch(/Plan mode is read-only.*exit_plan/);
    }
  });

  it('keeps ask-mode answers for what it lets through, and deny rules still win', () => {
    const e = engine({ rules: { deny: ['read(secret/**)'] } });
    expect(e.check({ tool: 'read', risk: 'read', path: '/etc/hosts' }).behavior).toBe('ask');
    expect(e.check({ tool: 'web_fetch', risk: 'network', url: 'https://example.com' }).behavior).toBe('ask');
    expect(e.check({ tool: 'read', risk: 'read', path: `${ROOT}/secret/x` }).behavior).toBe('deny');
    expect(e.check({ tool: 'todo_write', risk: 'read', internal: true }).behavior).toBe('allow');
  });

  it('leaving plan mode restores the normal answers', () => {
    const e = engine();
    e.setMode('auto');
    expect(e.check({ tool: 'edit', risk: 'write', path: `${ROOT}/src/a.ts` }).behavior).toBe('allow');
  });
});

describe('plan mode: answer protocol', () => {
  it('round-trips every decision', () => {
    const cases: PlanDecision[] = [
      { decision: 'approve', mode: 'auto', editedPlan: null },
      { decision: 'approve', mode: 'ask', editedPlan: '1. Do it\n2. Check it' },
      { decision: 'revise', feedback: 'Use sqlite instead' },
    ];
    for (const c of cases) expect(parsePlanAnswer(formatPlanAnswer(c))).toEqual(c);
    expect(parsePlanAnswer('', false)).toEqual({ decision: 'dismissed' });
    expect(parsePlanAnswer('approve:auto', true)).toEqual({ decision: 'dismissed' });
  });

  it('reads option labels and free text leniently', () => {
    expect(parsePlanAnswer(PLAN_OPTIONS[0])).toMatchObject({ decision: 'approve', mode: 'auto' });
    expect(parsePlanAnswer(PLAN_OPTIONS[1])).toMatchObject({ decision: 'approve', mode: 'ask' });
    expect(parsePlanAnswer(PLAN_OPTIONS[2])).toEqual({ decision: 'revise', feedback: '' });
    expect(parsePlanAnswer('please also update the docs')).toEqual({ decision: 'revise', feedback: 'please also update the docs' });
  });

  it('matches the copy in @moonpie/shared used by the web and desktop apps', () => {
    expect([...SHARED_OPTIONS]).toEqual([...PLAN_OPTIONS]);
    const d: PlanDecision = { decision: 'approve', mode: 'ask', editedPlan: 'edited' };
    expect(sharedFormat(d)).toBe(formatPlanAnswer(d));
    expect(parsePlanAnswer(sharedFormat({ decision: 'revise', feedback: 'x' }))).toEqual(sharedParse('revise\nx'));
  });

  it('clamps the approved mode to the host cap', () => {
    expect(clampMode('auto', undefined)).toBe('auto');
    expect(clampMode('auto', 'ask')).toBe('ask');
    expect(clampMode('ask', 'bypass')).toBe('ask');
    expect(clampMode('auto', 'plan')).toBe('plan');
  });
});

// ---------------------------------------------------------------------------------------------- agent loop

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

async function rig(config: Partial<AgentConfig> = {}) {
  const dir = await tmpDir('mp-plan-');
  await write(dir, 'notes.txt', 'hello\n');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: 'plan',
    memory: false,
    skills: false,
    contextWindow: 32_000,
    ...config,
  });
  agent.on((e) => events.push(e));
  const of = <T extends HarnessEventType>(type: T): HarnessEventOf<T>[] => events.filter((e): e is any => e.type === type);
  return { agent, dir, events, of };
}

const toolNames = (i: number) => server.requests[i]!.body.tools.map((t: any) => t.function.name) as string[];

describe('plan mode: agent loop', () => {
  it('offers exit_plan only in plan mode and tells the model it is read-only', async () => {
    const r = await rig();
    server.enqueue({ content: 'Looking.' });
    await r.agent.run('look');
    expect(toolNames(0)).toContain('exit_plan');
    expect(server.requests[0]!.body.messages[0].content).toMatch(/Permission mode: plan/);

    const r2 = await rig({ permissionMode: 'auto' });
    server.enqueue({ content: 'ok' });
    await r2.agent.run('go');
    expect(toolNames(1)).not.toContain('exit_plan');
  });

  it('refuses edits, then switches to the approved mode and carries the plan out', async () => {
    const r = await rig({ onAskUser: async (req) => ({ answer: req.kind === 'plan' ? formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: null }) : '' }) });
    server.enqueue(
      { toolCalls: [{ name: 'write', arguments: { path: 'out.txt', content: 'x' } }] },
      { toolCalls: [{ name: 'read', arguments: { path: 'notes.txt' } }] },
      { toolCalls: [{ name: 'exit_plan', arguments: { plan: '# Plan\n1. Write out.txt' } }] },
      { toolCalls: [{ name: 'write', arguments: { path: 'out.txt', content: 'x' } }] },
      { content: 'Done.' },
    );
    const result = await r.agent.run('make out.txt');
    expect(result.status).toBe('completed');
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/Permission denied: Changing files is not allowed/);
    expect(toolResults(server.requests[3]!)[2]!.content).toMatch(/approved the plan.*permission mode is now auto/s);
    expect(await read(r.dir, 'out.txt')).toBe('x');
    expect(r.of('ask_user')[0]).toMatchObject({ kind: 'plan', question: '# Plan\n1. Write out.txt', options: [...PLAN_OPTIONS] });
    expect(r.of('permission_mode_changed').map((e) => e.mode)).toEqual(['auto']);
    expect(r.agent.getPermissionMode()).toBe('auto');
    expect(r.of('tool_call_finished').find((e) => e.name === 'exit_plan')!.meta).toMatchObject({ decision: 'approved', mode: 'auto', edited: false });
    // exit_plan is gone once the mode changed.
    expect(toolNames(4)).not.toContain('exit_plan');
  });

  it('passes an edited plan back to the model and respects the host cap', async () => {
    const r = await rig({
      plan: { maxMode: 'ask' },
      onAskUser: async () => ({ answer: formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: '1. Only touch notes.txt' }) }),
    });
    server.enqueue({ toolCalls: [{ name: 'exit_plan', arguments: { plan: '1. Rewrite everything' } }] }, { content: 'ok' });
    await r.agent.run('plan it');
    const out = toolResults(server.requests[1]!)[0]!.content;
    expect(out).toMatch(/permission mode is now ask/);
    expect(out).toContain('Approved plan:\n1. Only touch notes.txt');
    expect(r.agent.getPermissionMode()).toBe('ask');
  });

  it('stays in plan mode when the user asks for changes or dismisses the plan', async () => {
    const r = await rig();
    server.enqueue({ toolCalls: [{ name: 'exit_plan', arguments: { plan: 'v1' } }] }, { toolCalls: [{ name: 'exit_plan', arguments: { plan: 'v2' } }] }, { content: 'Waiting.' });
    const run = r.agent.run('plan');
    await waitFor(() => r.of('ask_user').length === 1);
    r.agent.resolveAskUser(r.of('ask_user')[0]!.requestId, { answer: formatPlanAnswer({ decision: 'revise', feedback: 'add tests' }) });
    await waitFor(() => r.of('ask_user').length === 2);
    r.agent.resolveAskUser(r.of('ask_user')[1]!.requestId, { answer: '', cancelled: true });
    await run;
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/wants changes[\s\S]*add tests[\s\S]*still in plan mode/);
    expect(toolResults(server.requests[2]!)[1]!.content).toMatch(/closed the plan without approving/);
    expect(r.agent.getPermissionMode()).toBe('plan');
    expect(await exists(`${r.dir}/out.txt`)).toBe(false);
  });

  it('gives the plan as the final answer when nobody can approve it', async () => {
    const r = await rig({ plan: { approval: false } });
    server.enqueue({ toolCalls: [{ name: 'exit_plan', arguments: { plan: 'p' } }] }, { content: 'p' });
    await r.agent.run('plan');
    expect(r.of('ask_user')).toHaveLength(0);
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/Nobody is available to approve/);
  });

  it('sub-agents never get exit_plan and share the read-only engine', async () => {
    const r = await rig();
    server.enqueue(
      { toolCalls: [{ name: 'agent', arguments: { description: 'look', prompt: 'write a file' } }] },
      { toolCalls: [{ name: 'write', arguments: { path: 'sub.txt', content: 'x' } }] },
      { content: 'could not write' },
      { content: 'done' },
    );
    await r.agent.run('go');
    expect(toolNames(1)).not.toContain('exit_plan');
    expect(server.requests[1]!.body.messages[0].content).toMatch(/plan \(read-only\)/);
    expect(await exists(`${r.dir}/sub.txt`)).toBe(false);
  });
});
