import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent } from '../src/events.js';
import { LlmClient } from '../src/llm/client.js';
import { createDefaultRegistry } from '../src/tools/index.js';
import { WorkerHub } from '../src/swarm/hub.js';
import { guardWriteTools, WriteLocks } from '../src/swarm/locks.js';
import { layers, planTask, validatePlan } from '../src/swarm/plan.js';
import { Swarm } from '../src/swarm/swarm.js';
import { Worktrees } from '../src/swarm/worktree.js';
import { makeCtx } from './helpers/ctx.js';
import { FakeLlmServer, toolResults, type RecordedRequest, type ScriptedResponse } from './helpers/fake-llm.js';
import { read, tmpDir, waitFor, write } from './helpers/tmp.js';

let server: FakeLlmServer;
let env: LocalEnvironment;
let dir: string;
beforeEach(async () => {
  server = await new FakeLlmServer().start();
  dir = await tmpDir('mp-swarm-');
  env = new LocalEnvironment({ cwd: dir });
});
afterEach(async () => {
  await server.close();
  await env.dispose();
});

const config = (extra: Partial<AgentConfig> = {}): AgentConfig => ({
  llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 0 } },
  env,
  permissionMode: 'bypass',
  memory: false,
  skills: false,
  ...extra,
});

const subtask = (id: string, writes: string[], dependsOn: string[] = []) => ({ id, title: `part ${id}`, goal: `write ${writes.join(', ')}`, writes, depends_on: dependsOn, size: 'small' });

const firstUser = (req: RecordedRequest): string => {
  const user = (req.body.messages as { role: string; content: unknown }[]).find((m) => m.role === 'user');
  return typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content ?? '');
};

/** Planner / worker / integrator responder: each worker writes its files, then reports. */
function team(plan: unknown, options: { workerDelayMs?: number; integrator?: string; onWorker?: (id: string) => void } = {}) {
  return async (req: RecordedRequest): Promise<ScriptedResponse> => {
    if (req.system.includes('You split software')) return { content: typeof plan === 'string' ? plan : JSON.stringify(plan) };
    const first = firstUser(req);
    if (first.startsWith('You integrate the work')) return { content: options.integrator ?? 'INTEGRATED: all parts done' };
    const match = /## Your part \(worker ([\w-]+)\)/.exec(first);
    if (!match) return { content: 'single agent answer' };
    const id = match[1]!;
    const files = /Files you may change: (.+?)\. Other files/.exec(first)?.[1]?.split(', ') ?? [];
    if (toolResults(req).length === 0) {
      options.onWorker?.(id);
      return { delayMs: options.workerDelayMs ?? 0, toolCalls: files.map((file, i) => ({ id: `c-${id}-${i}`, name: 'write', arguments: { path: file, content: `by ${id}\n` } })), usage: { prompt_tokens: 50, completion_tokens: 10 } };
    }
    return { content: `report of ${id}: wrote ${files.join(', ')}`, usage: { prompt_tokens: 60, completion_tokens: 5 } };
  };
}

describe('plans', () => {
  it('validates, normalises and orders a plan', () => {
    const ok = validatePlan({ split: true, reason: 'r', shared_context: 's', subtasks: [subtask('a', ['a.ts']), subtask('b', ['b.ts']), subtask('c', ['c.ts'], ['a', 'b'])] }, { maxSubtasks: 8 });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.plan.sharedContext).toBe('s');
    expect(layers(ok.plan.subtasks)).toEqual([['a', 'b'], ['c']]);
  });

  it('names the problems a model can fix: cycles, unknown dependencies, clashing write scopes, a split of one', () => {
    const cycle = validatePlan({ split: true, subtasks: [subtask('a', ['a.ts'], ['b']), subtask('b', ['b.ts'], ['a'])] }, { maxSubtasks: 8 });
    expect(cycle).toMatchObject({ ok: false });
    expect(JSON.stringify(cycle)).toMatch(/cycle/);
    expect(JSON.stringify(validatePlan({ split: true, subtasks: [subtask('a', ['a.ts'], ['zzz']), subtask('b', ['b.ts'])] }, { maxSubtasks: 8 }))).toMatch(/not in the plan/);
    expect(JSON.stringify(validatePlan({ split: true, subtasks: [subtask('a', ['src/**']), subtask('b', ['src/x.ts'])] }, { maxSubtasks: 8 }))).toMatch(/both write/);
    // The same file is fine when one depends on the other.
    expect(validatePlan({ split: true, subtasks: [subtask('a', ['x.ts']), subtask('b', ['x.ts'], ['a'])] }, { maxSubtasks: 8 }).ok).toBe(true);
    expect(JSON.stringify(validatePlan({ split: true, subtasks: [subtask('a', ['x.ts'])] }, { maxSubtasks: 8 }))).toMatch(/fewer than 2/);
    expect(validatePlan({ split: 'no', reason: 'small' }, { maxSubtasks: 8 })).toMatchObject({ ok: true, plan: { split: false, subtasks: [] } });
  });

  it('sends the problems back and accepts the repaired plan', async () => {
    let n = 0;
    server.responder = () => {
      n += 1;
      if (n === 1) return { content: 'Sure! {"split": true, "subtasks": [{"id": "a", "title": "A", "goal": "g", "writes": "a.ts"}' };
      if (n === 2) return { content: '```json\n{"split": true, "subtasks": [{"id": "a", "title": "A", "goal": "g", "writes": "a.ts", "depends_on": ["b"]}, {"id": "b", "title": "B", "goal": "g", "writes": "b.ts", "depends_on": ["a"]}]}\n```' };
      return { content: '{"split": true, "reason": "two files", "subtasks": [{"id": "a", "title": "A", "goal": "g", "writes": "a.ts"}, {"id": "b", "title": "B", "goal": "g", "writes": ["b.ts"], "depends_on": "a"}]}' };
    };
    const result = await planTask({ task: 't', mode: 'auto', maxSubtasks: 6, workspace: '', llm: new LlmClient({ baseUrl: server.url, model: 'fake', retry: { maxRetries: 0 } }) });
    expect(result.attempts).toBe(3);
    expect(result.plan.split).toBe(true);
    expect(result.plan.subtasks.map((s) => [s.id, s.dependsOn])).toEqual([['a', []], ['b', ['a']]]);
    expect(server.requests[2]!.lastUser).toMatch(/cycle/);
  });
});

describe('write locks', () => {
  it('a second writer waits for the file, then gets a message it can act on', async () => {
    const events: string[] = [];
    const locks = new WriteLocks((e) => events.push(`${e.owner}:${e.action}:${e.path}`));
    const base = createDefaultRegistry();
    const a = guardWriteTools(base, { locks, owner: 'a', root: dir, writes: ['shared.ts'], waitMs: 50 });
    const b = guardWriteTools(base, { locks, owner: 'b', root: dir, writes: ['shared.ts', 'own.ts'], waitMs: 50, nameOf: (o) => o.toUpperCase() });
    const ctx = makeCtx(env);
    expect((await a.get('write')!.execute({ path: 'shared.ts', content: 'a' }, ctx)).isError).toBeFalsy();
    const refused = await b.get('write')!.execute({ path: 'shared.ts', content: 'b' }, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content).toMatch(/being edited by worker A/);
    expect(await read(dir, 'shared.ts')).toBe('a');
    expect((await b.get('write')!.execute({ path: 'own.ts', content: 'b' }, ctx)).isError).toBeFalsy();
    // Once A is done, B gets it.
    const later = b.get('edit')!.execute({ path: 'shared.ts', old_string: 'a', new_string: 'ab' }, { ...ctx });
    locks.releaseAll('a');
    expect((await later).isError).toBeFalsy();
    expect(await read(dir, 'shared.ts')).toBe('ab');
    expect(events).toContain('b:conflict:shared.ts');
    expect(events).toContain('a:released:shared.ts');
  });

  it('strict scope refuses files outside the declared write scope', async () => {
    const guarded = guardWriteTools(createDefaultRegistry(), { locks: new WriteLocks(), owner: 'a', root: dir, writes: ['src/a/**'], scope: 'strict' });
    const res = await guarded.get('write')!.execute({ path: 'src/b/x.ts', content: 'x' }, makeCtx(env));
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/outside your write scope/);
  });
});

describe('Swarm', () => {
  it('runs a small task as one agent and says so', async () => {
    server.responder = team({ split: false, reason: 'a one-line change' });
    const events: HarnessEvent[] = [];
    const swarm = new Swarm({ agentConfig: config(), mode: 'auto', capacity: false, onEvent: (e) => events.push(e) });
    const result = await swarm.run('fix a typo');
    expect(result.status).toBe('single');
    expect(result.finalText).toBe('single agent answer');
    expect(events.find((e) => e.type === 'swarm_decision')).toMatchObject({ split: false, reason: 'a one-line change' });
    expect(events.at(-1)).toMatchObject({ type: 'swarm_finished', status: 'single' });
  });

  it('splits, runs the DAG in parallel with a shared prefix, integrates, and reports', async () => {
    const plan = { split: true, reason: 'three files', shared_context: 'Use 2 spaces.', subtasks: [subtask('t1', ['a.txt']), subtask('t2', ['b.txt']), subtask('t3', ['c.txt'], ['t1', 't2'])], integration: 'cat the files' };
    const order: string[] = [];
    server.responder = team(plan, { workerDelayMs: 60, onWorker: (id) => order.push(id) });
    const events: HarnessEvent[] = [];
    let running = 0;
    let maxRunning = 0;
    const swarm = new Swarm({
      agentConfig: config(),
      mode: 'auto',
      maxParallel: 8,
      capacity: async () => ({ swarm: { enabled: true, max_sessions: 16, gpus: null }, models: [{ id: 'fake', replicas: 1, slots_per_replica: 4, slots_free: 4, can_add_now: 2, can_add_max: 2, parallel_now: 4, parallel_max: 12, ctx_per_slot: 32768, max_request_ctx: 32768 }] }),
      onEvent: (e) => {
        events.push(e);
        if (e.type === 'worker_updated' && e.worker.id !== 'integrator') {
          running = new Set(events.filter((x): x is Extract<HarnessEvent, { type: 'worker_updated' }> => x.type === 'worker_updated' && x.worker.id !== 'integrator').reverse().filter((x, i, all) => all.findIndex((y) => y.worker.id === x.worker.id) === i && x.worker.state === 'running').map((x) => x.worker.id)).size;
          maxRunning = Math.max(maxRunning, running);
        }
      },
    });
    const result = await swarm.run('write three files');
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('INTEGRATED: all parts done');
    expect(await read(dir, 'a.txt')).toBe('by t1\n');
    expect(await read(dir, 'c.txt')).toBe('by t3\n');
    // t3 starts only after t1 and t2.
    expect(order.indexOf('t3')).toBe(2);
    expect(maxRunning).toBe(2);
    // Concurrency = min(owner 8, plan width 2, server 12).
    expect(events.find((e) => e.type === 'swarm_capacity')).toMatchObject({ concurrency: 2, serverParallel: 12, planWidth: 2 });
    // Every worker's first message starts with the same shared prefix; its own part comes last.
    const firsts = server.requests.filter((r) => /## Your part/.test(firstUser(r)) && toolResults(r).length === 0).map(firstUser);
    const prefixes = firsts.map((text) => text.slice(0, text.indexOf('---\n## Your part')));
    expect(new Set(prefixes).size).toBe(1);
    expect(prefixes[0]).toContain('Use 2 spaces.');
    // The swarm headers reach the server; the dependant got its dependencies' reports.
    const workerReq = server.requests.find((r) => /## Your part/.test(firstUser(r)))!;
    expect(workerReq.headers['x-moonpie-swarm']).toBe(swarm.id);
    expect(workerReq.headers['x-moonpie-swarm-size']).toBe('2');
    expect(firsts.find((t) => t.includes('worker t3'))).toContain('report of t1');
    // Events for the live board.
    const types = new Set(events.map((e) => e.type));
    for (const type of ['swarm_started', 'swarm_decision', 'swarm_capacity', 'worker_updated', 'worker_event', 'worker_context', 'orchestrator_message', 'swarm_lock', 'swarm_finished']) expect(types).toContain(type);
    expect(events.filter((e) => e.type === 'orchestrator_message' && e.kind === 'brief').map((e) => (e as { to: string }).to)).toEqual(['t1', 't2', 't3', 'integrator']);
  });

  it('cancels everything cleanly', async () => {
    const plan = { split: true, reason: 'r', subtasks: [subtask('a', ['a.txt']), subtask('b', ['b.txt'])] };
    server.responder = team(plan, { workerDelayMs: 5000 });
    const swarm = new Swarm({ agentConfig: config(), mode: 'always', capacity: false });
    const done = swarm.run('two files');
    await waitFor(() => swarm.workers().some((w) => w.state === 'running'), 3000);
    const t0 = Date.now();
    swarm.cancel();
    const result = await done;
    expect(result.status).toBe('cancelled');
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(result.workers.every((w) => w.state === 'cancelled' || w.state === 'failed')).toBe(true);
  });

  it('stops at the token budget', async () => {
    const plan = { split: true, reason: 'r', subtasks: [subtask('a', ['a.txt']), subtask('b', ['b.txt']), subtask('c', ['c.txt'], ['a'])] };
    server.responder = team(plan, { workerDelayMs: 50 });
    const swarm = new Swarm({ agentConfig: config(), mode: 'auto', capacity: false, budget: { maxTokens: 100 } });
    const result = await swarm.run('three files');
    expect(result.status).toBe('budget');
    expect(result.detail).toMatch(/token budget/);
  });

  it('falls back to one agent when no valid plan comes back', async () => {
    server.responder = team('this is not json at all');
    const events: HarnessEvent[] = [];
    const result = await new Swarm({ agentConfig: config(), mode: 'auto', capacity: false, onEvent: (e) => events.push(e) }).run('do it');
    expect(result.status).toBe('single');
    expect(events.find((e) => e.type === 'swarm_decision')).toMatchObject({ split: false, attempts: 3 });
  });
});

describe('git worktrees', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  async function repo(): Promise<void> {
    git(dir, 'init', '-q');
    await write(dir, 'base.txt', 'base\n');
    await write(dir, 'shared.txt', 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
  }

  it('gives each worker its own tree and merges the results back', async () => {
    await repo();
    await write(dir, 'base.txt', 'base, edited but not committed\n');
    const plan = { split: true, reason: 'r', subtasks: [subtask('a', ['a.txt']), subtask('b', ['b.txt']), subtask('c', ['c.txt'], ['a'])] };
    const cwds: string[] = [];
    server.responder = team(plan, {});
    const swarm = new Swarm({ agentConfig: config(), mode: 'auto', capacity: false, isolation: 'worktrees', onEvent: (e) => {
      if (e.type === 'worker_updated' && e.worker.worktree) cwds.push(e.worker.worktree);
    } });
    const result = await swarm.run('three files');
    expect(result.status).toBe('completed');
    expect(await read(dir, 'a.txt')).toBe('by a\n');
    expect(await read(dir, 'b.txt')).toBe('by b\n');
    expect(await read(dir, 'c.txt')).toBe('by c\n');
    // Workers did not write into the main tree directly, and the uncommitted edit survived.
    expect(new Set(cwds).size).toBe(3);
    expect(cwds.every((cwd) => cwd.includes('.git/moonpie-swarm/'))).toBe(true);
    expect(await read(dir, 'base.txt')).toBe('base, edited but not committed\n');
    // Cleaned up: no worktrees or branches left.
    expect(git(dir, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(git(dir, 'branch', '--list', 'moonpie/*').trim()).toBe('');
  });

  it('keeps a change that conflicts as a patch for the integrator', async () => {
    await repo();
    const trees = await Worktrees.open(env, dir, 'conf');
    expect(trees).not.toBeNull();
    const a = await trees!.create('a');
    const b = await trees!.create('b');
    await write(a.path, 'shared.txt', 'from a\n');
    await write(b.path, 'shared.txt', 'from b\n');
    expect(await trees!.merge('a')).toMatchObject({ ok: true, files: ['shared.txt'] });
    const second = await trees!.merge('b');
    expect(second.ok).toBe(false);
    expect(second.conflict).toBeTruthy();
    expect(await read(second.patchFile!.replace(/\/[^/]+$/, ''), second.patchFile!.split('/').pop()!)).toContain('+from b');
    expect(await read(dir, 'shared.txt')).toBe('from a\n');
    await trees!.cleanup();
  });

  it('is not used outside a git repository', async () => {
    expect(await Worktrees.open(env, dir, 'x')).toBeNull();
  });
});

describe('WorkerHub', () => {
  it('resolves workers by name, waits for them and records what passed between them', async () => {
    server.responder = (req) => (toolResults(req).length === 0 && /alpha/.test(firstUser(req)) ? { content: 'alpha done', delayMs: 30 } : { content: 'ok' });
    const events: HarnessEvent[] = [];
    const hub = new WorkerHub({
      swarmId: 'h1', workerConfig: config(), workerModel: 'fake', concurrency: 2, isolation: 'locks', worktrees: null, root: dir,
      sharedPrefix: () => 'PREFIX', workerSystem: 'W', questionTarget: 'orchestrator',
      emit: (p) => events.push({ id: 'x', seq: 0, ts: 0, agentId: 'h', rootAgentId: 'h', ...p } as HarnessEvent),
    });
    hub.spawn({ name: 'alpha', title: 'alpha part', brief: 'do alpha' });
    const waited = await hub.wait({ ids: ['ALPHA'], timeoutMs: 3000 });
    expect(waited.settled.map((w) => w.name)).toEqual(['alpha']);
    expect(hub.summaryOf('alpha')).toContain('alpha done');
    hub.message('alpha', 'one more thing', 'orchestrator');
    await hub.wait({ ids: ['alpha'], timeoutMs: 3000 });
    const kinds = events.filter((e) => e.type === 'orchestrator_message').map((e) => `${(e as { from: string }).from}>${(e as { to: string }).to}:${(e as { kind: string }).kind}`);
    expect(kinds).toEqual(['orchestrator>alpha:brief', 'alpha>orchestrator:summary', 'orchestrator>alpha:relay', 'alpha>orchestrator:summary']);
    expect(() => hub.message('nobody', 'x', 'orchestrator')).toThrow(/no worker "nobody"/);
    await hub.dispose();
  });
});
