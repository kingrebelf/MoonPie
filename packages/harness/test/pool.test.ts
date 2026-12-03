import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import { AgentPool, type PoolEvent, type PoolTask } from '../src/orchestrator/pool.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { read, tmpDir, waitFor } from './helpers/tmp.js';

let server: FakeLlmServer;
let env: LocalEnvironment;
let dir: string;
beforeEach(async () => {
  server = await new FakeLlmServer().start();
  dir = await tmpDir('mp-pool-');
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

/** Responder where each task's prompt is `name:delayMs` and the answer echoes the name. */
function echoResponder(log: string[] = []) {
  return async (req: { lastUser: string; system: string }) => {
    const m = /^(\w+):(\d+)/.exec(req.lastUser);
    if (!m) return { content: 'unexpected' };
    log.push(`start:${m[1]}`);
    return { content: `result-${m[1]}`, delayMs: Number(m[2]), usage: { prompt_tokens: 100, completion_tokens: 10 } };
  };
}

describe('AgentPool scheduling', () => {
  it('runs tasks with a global concurrency limit and returns batch results in order', async () => {
    server.responder = echoResponder();
    const pool = new AgentPool({ concurrency: 3, agentConfig: config() });
    const tasks: PoolTask[] = [['a', 120], ['b', 20], ['c', 80], ['d', 10], ['e', 60], ['f', 5], ['g', 40]].map(([n, d]) => ({ id: String(n), prompt: `${n}:${d}` }));
    const results = await pool.runBatch(tasks);
    expect(results.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(results.map((r) => r.text)).toEqual(['result-a', 'result-b', 'result-c', 'result-d', 'result-e', 'result-f', 'result-g']);
    expect(results.every((r) => r.state === 'done' && r.result?.status === 'completed')).toBe(true);
    expect(server.maxActive).toBe(3);
    const stats = pool.stats();
    expect(stats).toMatchObject({ total: 7, done: 7, queued: 0, running: 0, failed: 0, cancelled: 0, concurrency: 3 });
    expect(stats.usage).toMatchObject({ promptTokens: 700, completionTokens: 70, requests: 7 });
    expect(pool.isIdle()).toBe(true);
  });

  it('a per-batch concurrency caps that batch below the global limit', async () => {
    server.responder = echoResponder();
    const pool = new AgentPool({ concurrency: 8, agentConfig: config() });
    await pool.runBatch(Array.from({ length: 6 }, (_, i) => ({ prompt: `t${i}:40` })), { concurrency: 2 });
    expect(server.maxActive).toBe(2);
  });

  it('starts tasks FIFO within a group and by priority when given', async () => {
    const log: string[] = [];
    server.responder = echoResponder(log);
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const handles = [
      pool.submit({ id: 'first', prompt: 'first:10' }),
      pool.submit({ id: 'second', prompt: 'second:10' }),
      pool.submit({ id: 'urgent', prompt: 'urgent:10', priority: 5 }),
      pool.submit({ id: 'third', prompt: 'third:10' }),
    ];
    await Promise.all(handles.map((h) => h.done));
    // `first` was already picked when `urgent` arrived only if scheduling ran in between; submission is synchronous, so priority wins.
    expect(log).toEqual(['start:urgent', 'start:first', 'start:second', 'start:third']);
  });

  it('setPriority moves a queued task and keeps arrival order among equals', async () => {
    const log: string[] = [];
    server.responder = echoResponder(log);
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const handles = ['a', 'b', 'c', 'd'].map((n) => pool.submit({ id: n, prompt: `${n}:10` }));
    expect(pool.setPriority('c', 3)).toBe(true);
    expect(pool.setPriority('d', 3)).toBe(true);
    expect(pool.setPriority('b', -1)).toBe(true);
    expect(pool.get('c')?.priority).toBe(3);
    expect(pool.snapshot().filter((s) => s.state === 'queued').sort((x, y) => x.queuePosition! - y.queuePosition!).map((s) => s.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(pool.setPriority('nope', 1)).toBe(false);
    await Promise.all(handles.map((h) => h.done));
    expect(log).toEqual(['start:c', 'start:d', 'start:a', 'start:b']);
    // A finished task cannot change any more.
    expect(pool.setPriority('a', 2)).toBe(false);
  });

  it('serves groups round-robin so one large batch cannot starve another group', async () => {
    const log: string[] = [];
    server.responder = echoResponder(log);
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const big = Array.from({ length: 5 }, (_, i) => pool.submit({ id: `big${i}`, prompt: `big${i}:5`, group: 'team-a' }));
    const small = [pool.submit({ id: 'small0', prompt: 'small0:5', group: 'team-b' }), pool.submit({ id: 'small1', prompt: 'small1:5', group: 'team-b' })];
    // Queue positions reflect the interleaved start order before anything finishes.
    expect(pool.snapshot().map((s) => `${s.id}:${s.queuePosition}`)).toEqual(['big0:1', 'big1:3', 'big2:5', 'big3:6', 'big4:7', 'small0:2', 'small1:4']);
    await Promise.all([...big, ...small].map((h) => h.done));
    expect(log).toEqual(['start:big0', 'start:small0', 'start:big1', 'start:small1', 'start:big2', 'start:big3', 'start:big4']);
  });

  it('raising the concurrency starts queued tasks immediately', async () => {
    server.responder = echoResponder();
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const handles = Array.from({ length: 4 }, (_, i) => pool.submit({ prompt: `t${i}:150` }));
    await waitFor(() => server.active === 1);
    expect(pool.stats()).toMatchObject({ running: 1, queued: 3 });
    pool.setConcurrency(4);
    await waitFor(() => server.active === 4);
    expect(pool.getConcurrency()).toBe(4);
    await Promise.all(handles.map((h) => h.done));
    await pool.onIdle();
  });
});

describe('AgentPool cancellation and failures', () => {
  it('cancels a queued task without running it and a running task mid-tool', async () => {
    server.responder = (req) => {
      if (req.lastUser.startsWith('slow')) return toolResults(req as never).length === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'sleep 60' } }] } : { content: 'never' };
      return { content: 'quick done' };
    };
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const running = pool.submit({ id: 'running', prompt: 'slow task' });
    const queued = pool.submit({ id: 'queued', prompt: 'quick task' });
    const after = pool.submit({ id: 'after', prompt: 'quick task 2' });
    await waitFor(() => pool.get('running')?.activity === 'Run: sleep 60');
    expect(pool.cancel('queued')).toBe(true);
    expect(await queued.done).toMatchObject({ state: 'cancelled', text: '' });
    const started = Date.now();
    expect(pool.cancel('running')).toBe(true);
    const res = await running.done;
    expect(res.state).toBe('cancelled');
    expect(res.result?.status).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await after.done).toMatchObject({ state: 'done', text: 'quick done' });
    expect(pool.cancel('running')).toBe(false);
    expect(pool.cancel('unknown')).toBe(false);
    expect(server.requests.filter((r) => r.lastUser === 'quick task')).toHaveLength(0);
    expect(pool.stats()).toMatchObject({ done: 1, cancelled: 2 });
  });

  it('cancelAll stops everything and the pool becomes idle', async () => {
    server.responder = () => ({ content: 'slow', delayMs: 5000 });
    const pool = new AgentPool({ concurrency: 2, agentConfig: config() });
    const handles = Array.from({ length: 6 }, (_, i) => pool.submit({ prompt: `t${i}` }));
    await waitFor(() => server.active === 2);
    expect(pool.cancelAll()).toBe(6);
    const results = await Promise.all(handles.map((h) => h.done));
    expect(results.every((r) => r.state === 'cancelled')).toBe(true);
    await pool.onIdle();
    expect(pool.stats()).toMatchObject({ cancelled: 6, running: 0, queued: 0 });
    expect(server.requests).toHaveLength(2);
  });

  it('an AbortSignal cancels a whole batch', async () => {
    server.responder = () => ({ content: 'slow', delayMs: 5000 });
    const pool = new AgentPool({ concurrency: 2, agentConfig: config() });
    const c = new AbortController();
    setTimeout(() => c.abort(), 100);
    const results = await pool.runBatch([{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }], { signal: c.signal });
    expect(results.map((r) => r.state)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('isolates failures: one failing agent does not affect the others', async () => {
    server.responder = (req) => (req.lastUser.includes('bad') ? { status: 400, errorBody: { error: { message: 'model exploded' } } } : { content: 'fine' });
    const pool = new AgentPool({ concurrency: 3, agentConfig: (task) => (String(task.prompt).includes('throw') ? Promise.reject(new Error('no environment available')) : config({ maxTurns: 2 })) });
    const results = await pool.runBatch([{ id: 'ok1', prompt: 'good' }, { id: 'bad', prompt: 'bad one' }, { id: 'boom', prompt: 'throw here' }, { id: 'ok2', prompt: 'good too' }]);
    expect(results.map((r) => r.state)).toEqual(['done', 'failed', 'failed', 'done']);
    expect(results[1]!.error).toContain('model exploded');
    expect(results[2]!.error).toBe('no environment available');
    expect(pool.get('bad')).toMatchObject({ state: 'failed', activity: expect.stringContaining('Failed: ') });
    expect(pool.stats()).toMatchObject({ done: 2, failed: 2 });
  });

  it('reports hitting the turn limit as a failure with the partial text', async () => {
    server.responder = () => ({ content: 'still working', toolCalls: [{ name: 'bash', arguments: { command: 'echo x' } }] });
    const pool = new AgentPool({ concurrency: 1, agentConfig: config({ maxTurns: 2 }) });
    const [r] = await pool.runBatch([{ prompt: 'never ends' }]);
    expect(r).toMatchObject({ state: 'failed', error: 'Reached the turn limit before finishing', text: 'still working' });
  });
});

describe('AgentPool events and snapshots', () => {
  it('emits a rich, JSON-serialisable event stream that can drive a fleet board', async () => {
    server.responder = (req) => {
      const results = toolResults(req as never);
      if (results.length === 0) return { content: 'Working on it.', toolCalls: [{ name: 'todo_write', arguments: { todos: [{ content: 'Write the file', status: 'in_progress' }] } }, { name: 'write', arguments: { path: `${req.lastUser}.txt`, content: 'data' } }], usage: { prompt_tokens: 200, completion_tokens: 30, cached_tokens: 50 } };
      return { content: `Wrote ${req.lastUser}.txt as requested.`, usage: { prompt_tokens: 260, completion_tokens: 12, cached_tokens: 200 }, comments: ['queue position=2'] };
    };
    const events: PoolEvent[] = [];
    const pool = new AgentPool({ concurrency: 2, agentConfig: config({ contextWindow: 16_000 }), onEvent: (e) => events.push(e), snapshotIntervalMs: 0, id: 'pool-1' });
    const results = await pool.runBatch([
      { id: 'alpha', prompt: 'alpha', label: 'Alpha job', meta: { owner: 'ben' } },
      { id: 'beta', prompt: 'beta' },
      { id: 'gamma', prompt: 'gamma' },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect(results.every((r) => r.state === 'done')).toBe(true);
    expect(await read(dir, 'alpha.txt')).toBe('data');

    let last = 0;
    for (const e of events) {
      expect(JSON.parse(JSON.stringify(e))).toEqual(e);
      expect(e.poolId).toBe('pool-1');
      expect(e.seq).toBe(last + 1);
      last = e.seq;
    }
    const added = events.filter((e) => e.type === 'pool_agent_added');
    expect(added.map((e) => (e.type === 'pool_agent_added' ? `${e.agent.id}:${e.agent.state}:${e.agent.label}` : ''))).toEqual(['alpha:queued:Alpha job', 'beta:queued:beta', 'gamma:queued:gamma']);

    const transitions = (id: string) =>
      events.filter((e): e is Extract<PoolEvent, { type: 'pool_agent_updated' }> => e.type === 'pool_agent_updated' && e.agent.id === id && e.previousState !== e.agent.state).map((e) => `${e.previousState}>${e.agent.state}`);
    expect(transitions('alpha')).toEqual(['queued>running', 'running>done']);
    expect(transitions('gamma')).toEqual(['queued>running', 'running>done']);

    // Activity text follows what the agent is doing.
    const activities = events.filter((e) => e.type === 'pool_agent_updated' && e.agent.id === 'alpha').map((e) => (e.type === 'pool_agent_updated' ? e.agent.activity : ''));
    expect(activities).toContain('Thinking');
    expect(activities).toContain('Write alpha.txt (1 line)');
    expect(activities.some((a) => a.startsWith('Waiting for the model (queue position 2)'))).toBe(true);
    expect(activities.at(-1)).toBe('Done');

    // gamma had to wait for a slot: it was visible as queued with a position first.
    const gammaQueued = events.find((e) => e.type === 'pool_agent_updated' && e.agent.id === 'gamma' && e.agent.state === 'queued');
    expect(gammaQueued && gammaQueued.type === 'pool_agent_updated' && gammaQueued.agent.queuePosition).toBe(1);

    const finished = events.filter((e): e is Extract<PoolEvent, { type: 'pool_agent_finished' }> => e.type === 'pool_agent_finished');
    expect(finished).toHaveLength(3);
    const alpha = finished.find((e) => e.agent.id === 'alpha')!.agent;
    expect(alpha).toMatchObject({
      state: 'done',
      label: 'Alpha job',
      group: 'default',
      turns: 2,
      toolCalls: 2,
      toolErrors: 0,
      queuePosition: null,
      error: null,
      resultPreview: 'Wrote alpha.txt as requested.',
      lastText: 'Wrote alpha.txt as requested.',
      todos: [{ id: '1', content: 'Write the file', status: 'in_progress' }],
      usage: { promptTokens: 460, completionTokens: 42, cachedTokens: 250, totalTokens: 502, requests: 2 },
      contextWindow: 16_000,
      meta: { owner: 'ben' },
    });
    expect(alpha.contextTokens).toBe(272);
    expect(alpha.agentId).toMatch(/^agt_/);
    expect(alpha.startedAt!).toBeGreaterThanOrEqual(alpha.enqueuedAt);
    expect(alpha.finishedAt!).toBeGreaterThanOrEqual(alpha.startedAt!);

    // Raw agent events are forwarded with the task id, including deltas by default.
    const raw = events.filter((e): e is Extract<PoolEvent, { type: 'pool_agent_event' }> => e.type === 'pool_agent_event');
    expect(new Set(raw.map((e) => e.taskId))).toEqual(new Set(['alpha', 'beta', 'gamma']));
    expect(raw.some((e) => e.event.type === 'text_delta')).toBe(true);
    expect(raw.some((e) => e.event.type === 'tool_call_finished' && e.taskId === 'beta')).toBe(true);

    const stats = events.filter((e): e is Extract<PoolEvent, { type: 'pool_stats' }> => e.type === 'pool_stats');
    expect(stats.at(-1)!.stats).toMatchObject({ total: 3, done: 3, running: 0, queued: 0, usage: { promptTokens: 1380, completionTokens: 126, requests: 6 } });
    expect(stats.some((s) => s.stats.running === 2 && s.stats.queued === 1)).toBe(true);
    expect(events.some((e) => e.type === 'pool_idle')).toBe(true);

    expect(pool.snapshot().map((s) => s.id)).toEqual(['alpha', 'beta', 'gamma']);
    expect(pool.clearFinished()).toBe(3);
    expect(pool.snapshot()).toEqual([]);
    expect(events.filter((e) => e.type === 'pool_agent_removed')).toHaveLength(3);
    expect(pool.stats().usage.requests).toBe(6); // usage outlives removed tasks
  });

  it('can drop delta events while keeping the rest', async () => {
    server.responder = () => ({ content: 'a fairly long answer that streams in several chunks', reasoning: 'thinking' });
    const events: PoolEvent[] = [];
    const pool = new AgentPool({ concurrency: 1, agentConfig: config(), forwardDeltas: false, onEvent: (e) => events.push(e) });
    await pool.runBatch([{ prompt: 'x' }]);
    const raw = events.filter((e) => e.type === 'pool_agent_event').map((e) => (e.type === 'pool_agent_event' ? e.event.type : ''));
    expect(raw).not.toContain('text_delta');
    expect(raw).not.toContain('thinking_delta');
    expect(raw).toContain('message_done');
    const none: PoolEvent[] = [];
    const quiet = new AgentPool({ concurrency: 1, agentConfig: config(), forwardAgentEvents: false, onEvent: (e) => none.push(e) });
    await quiet.runBatch([{ prompt: 'x' }]);
    expect(none.some((e) => e.type === 'pool_agent_event')).toBe(false);
    expect(none.some((e) => e.type === 'pool_agent_finished')).toBe(true);
  });

  it('shows waiting-permission and lets the host answer per task', async () => {
    server.responder = (req) => (toolResults(req as never).length === 0 ? { toolCalls: [{ name: 'write', arguments: { path: `${req.lastUser}.txt`, content: 'x' } }] } : { content: 'ok' });
    const events: PoolEvent[] = [];
    const pool = new AgentPool({ concurrency: 2, agentConfig: config({ permissionMode: 'ask' }), onEvent: (e) => events.push(e) });
    const a = pool.submit({ id: 'one', prompt: 'one' });
    const b = pool.submit({ id: 'two', prompt: 'two' });
    await waitFor(() => pool.stats().waitingPermission === 2);
    const snap = pool.get('one')!;
    expect(snap.state).toBe('waiting-permission');
    expect(snap.pendingPermissions).toHaveLength(1);
    expect(snap.pendingPermissions[0]).toMatchObject({ tool: 'write', summary: 'Write one.txt (1 line)', risk: 'write' });
    expect(snap.activity).toBe('Needs approval: Write one.txt (1 line)');
    expect(pool.resolvePermission('one', snap.pendingPermissions[0]!.requestId, { decision: 'allow_once' })).toBe(true);
    expect(pool.resolvePermission('two', pool.get('two')!.pendingPermissions[0]!.requestId, { decision: 'deny', feedback: 'not now' })).toBe(true);
    expect((await a.done).state).toBe('done');
    expect((await b.done).state).toBe('done');
    expect(await read(dir, 'one.txt')).toBe('x');
    const states = events.filter((e) => e.type === 'pool_agent_updated' && e.agent.id === 'one' && e.previousState !== e.agent.state).map((e) => (e.type === 'pool_agent_updated' ? e.agent.state : ''));
    expect(states).toEqual(['running', 'waiting-permission', 'running', 'done']);
    expect(pool.resolvePermission('one', 'gone', { decision: 'allow_once' })).toBe(false);
  });

  it('lets the host change the permission mode of a running task', async () => {
    server.responder = (req) => {
      const done = toolResults(req as never).length;
      return done < 2 ? { toolCalls: [{ name: 'write', arguments: { path: `f${done}.txt`, content: 'x' } }] } : { content: 'ok' };
    };
    const pool = new AgentPool({ concurrency: 1, agentConfig: config({ permissionMode: 'ask' }) });
    expect(pool.setPermissionMode('one', 'bypass')).toBe(false); // unknown task
    const a = pool.submit({ id: 'one', prompt: 'one' });
    await waitFor(() => pool.stats().waitingPermission === 1);
    expect(pool.setPermissionMode('one', 'bypass')).toBe(true);
    expect(pool.resolvePermission('one', pool.get('one')!.pendingPermissions[0]!.requestId, { decision: 'allow_once' })).toBe(true);
    // The second write no longer asks.
    expect((await a.done).state).toBe('done');
    expect(await read(dir, 'f1.txt')).toBe('x');
    expect(pool.setPermissionMode('one', 'ask')).toBe(false); // finished
  });

  it('tracks sub-agents and lets the host steer a running task', async () => {
    server.responder = (req) => {
      if (req.system.includes('running as a sub-agent')) return { content: 'sub report', delayMs: 150 };
      const results = toolResults(req as never);
      if (results.length === 0) return { toolCalls: [{ name: 'agent', arguments: { prompt: 'help me', description: 'helper' } }] };
      return { content: `final after: ${req.lastUser}` };
    };
    const pool = new AgentPool({ concurrency: 1, agentConfig: config() });
    const h = pool.submit({ id: 'parent', prompt: 'do it' });
    await waitFor(() => pool.get('parent')?.activeSubagents === 1);
    expect(pool.agent('parent')).not.toBeNull();
    expect(pool.steer('parent', 'also mention the weather')).toBe(true);
    const res = await h.done;
    expect(res.text).toBe('final after: also mention the weather');
    expect(pool.get('parent')).toMatchObject({ activeSubagents: 0, state: 'done' });
    expect(res.usage.requests).toBe(3);
    expect(pool.steer('parent', 'too late')).toBe(false);
    expect(pool.agent('parent')).toBeNull();
  });

  it('gives each task its own agent and supports per-task config overrides', async () => {
    const other = await tmpDir('mp-pool-other-');
    const otherEnv = new LocalEnvironment({ cwd: other });
    server.responder = (req) => (toolResults(req as never).length === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'pwd' } }] } : { content: toolResults(req as never)[0]!.content });
    const pool = new AgentPool({ concurrency: 2, agentConfig: config() });
    const results = await pool.runBatch([{ id: 'same', prompt: 'x' }, { id: 'same', prompt: 'y', config: { env: otherEnv } }]);
    expect(results[0]!.text).toBe(dir);
    expect(results[1]!.text).toBe(other);
    expect(results[0]!.id).toBe('same');
    expect(results[1]!.id).not.toBe('same'); // duplicate ids are made unique
    await otherEnv.dispose();
  });
});
