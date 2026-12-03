import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { DEFAULT_INTERACTION_TIMEOUT_MS, InteractionBroker, describeWait } from '../src/agent/broker.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import nodePath from 'node:path';
import { exists, tmpDir } from './helpers/tmp.js';

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

async function rig(config: Partial<AgentConfig>) {
  const dir = await tmpDir('mp-timeout-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({ llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } }, env, permissionMode: 'ask', memory: false, skills: false, contextWindow: 32_000, ...config });
  agent.on((e) => events.push(e));
  return { agent, dir, of: <T extends HarnessEventType>(type: T): HarnessEventOf<T>[] => events.filter((e): e is any => e.type === type) };
}

describe('interaction timeout', () => {
  it('denies an approval nobody answers and the run carries on', async () => {
    const r = await rig({ interactionTimeoutMs: 50 });
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'x' } }] }, { content: 'Stopped: writing a.txt needs approval.' });
    const result = await r.agent.run('go');
    expect(result.status).toBe('completed');
    expect(await exists(nodePath.join(r.dir, 'a.txt'))).toBe(false);
    expect(r.of('permission_resolved')[0]).toMatchObject({ decision: 'deny', timedOut: true });
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/^Nobody answered this approval request/);
  });

  it('cancels a question nobody answers', async () => {
    const r = await rig({ interactionTimeoutMs: 50 });
    server.enqueue({ toolCalls: [{ name: 'ask_user', arguments: { question: 'Which one?' } }] }, { content: 'Picked the first.' });
    expect((await r.agent.run('go')).status).toBe('completed');
    expect(r.of('ask_user_resolved')[0]).toMatchObject({ cancelled: true, timedOut: true });
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/^Nobody answered the question in time/);
  });

  it('an answer before the timeout wins, and no timeout means no limit', async () => {
    const broker = new InteractionBroker(undefined, undefined, { timeoutMs: 5_000 });
    const ac = new AbortController();
    const p = broker.requestPermission({ requestId: 'perm_1', toolCallId: 't', tool: 'write', risk: 'write', summary: 's', reason: 'r', dangerous: false, args: {}, agentId: 'a' } as any, ac.signal);
    expect(broker.resolvePermission('perm_1', { decision: 'allow_once' })).toBe(true);
    expect(await p).toEqual({ decision: 'allow_once' });
    expect(broker.pendingPermissionIds()).toEqual([]);
    expect(new InteractionBroker().timeoutMs).toBe(0);
    expect(new InteractionBroker(undefined, undefined, { timeoutMs: -5 }).timeoutMs).toBe(0);
    expect(new InteractionBroker(undefined, undefined, { timeoutMs: 1e12 }).timeoutMs).toBe(2_147_483_647);
  });

  it('callbacks are not timed', async () => {
    const broker = new InteractionBroker(() => new Promise((resolve) => setTimeout(() => resolve({ decision: 'allow_once' }), 80)), undefined, { timeoutMs: 10 });
    const res = await broker.requestPermission({ requestId: 'perm_2', agentId: 'a' } as any, new AbortController().signal);
    expect(res.decision).toBe('allow_once');
  });

  it('writes the wait for people', () => {
    expect(describeWait(DEFAULT_INTERACTION_TIMEOUT_MS)).toBe('1 hour');
    expect(describeWait(2 * 3_600_000)).toBe('2 hours');
    expect(describeWait(90_000)).toBe('90 seconds');
    expect(describeWait(5 * 60_000)).toBe('5 minutes');
    expect(describeWait(50)).toBe('1 second');
  });
});
