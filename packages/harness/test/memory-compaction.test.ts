import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent } from '../src/events.js';
import { MemoryStore } from '../src/memory/store.js';
import { localFs } from '../src/util/fsx.js';
import { FakeLlmServer, assertWellFormed } from './helpers/fake-llm.js';
import { tmpDir } from './helpers/tmp.js';

// MEM-01: one memory-only turn before compaction summarises old messages.

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

const SAVE_PROMPT = 'Part of a conversation';
const big = (label: string) => `echo ${label}; yes 'lorem ipsum dolor sit amet' | head -c 3000`;

async function rig(config: Partial<AgentConfig> = {}) {
  const dir = await tmpDir('mp-memc-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const memory = new MemoryStore({ project: { fs: localFs, dir: nodePath.join(dir, '.moonpie', 'memory') } });
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 0, baseDelayMs: 5 } },
    env,
    permissionMode: 'bypass',
    onPermissionRequest: async () => ({ decision: 'allow_once' as const }),
    memory,
    skills: false,
    contextWindow: 8000,
    autoTitle: false,
    ...config,
  });
  agent.on((e) => events.push(e));
  const compacted = () => events.filter((e): e is Extract<HarnessEvent, { type: 'context_compacted' }> => e.type === 'context_compacted');
  return { agent, memory, compacted };
}

/** A conversation long enough to compact: three tool calls, then an answer. */
function work(onSave: (req: { body: any; lastUser: string; system: string }) => any) {
  let turn = 0;
  let saveTurns = 0;
  server.responder = (req) => {
    if (req.system.startsWith(SAVE_PROMPT)) {
      saveTurns++;
      return onSave(req);
    }
    if (req.system.startsWith('You compress')) return { content: 'Summary.' };
    turn++;
    return turn % 4 !== 0 ? { toolCalls: [{ name: 'bash', arguments: { command: big(`X${turn}`) } }] } : { content: 'done' };
  };
  return { saveTurns: () => saveTurns };
}

describe('save memories before compaction', () => {
  it('lets the model write a memory, then compacts', async () => {
    const r = await rig();
    const w = work((req) => {
      // Only the memory tool is offered, with the part about to be compacted.
      expect(req.body.tools.map((t: any) => t.function.name)).toEqual(['memory']);
      expect(req.lastUser).toContain('The user prefers tabs over spaces');
      return {
        toolCalls: [
          { name: 'memory', arguments: { action: 'write', name: 'Indentation', description: 'User prefers tabs', content: 'Tabs, not spaces.' } },
          // Global memory is never written by this turn, nor are deletes carried out.
          { name: 'memory', arguments: { action: 'write', scope: 'global', name: 'Elsewhere', description: 'x', content: 'x' } },
          { name: 'memory', arguments: { action: 'delete', name: 'Indentation' } },
        ],
      };
    });
    await r.agent.run('The user prefers tabs over spaces. Now run the long task.');
    expect(await r.agent.compact()).toBe(true);
    expect(w.saveTurns()).toBe(1);
    expect((await r.memory.list()).map((e) => e.name)).toEqual(['Indentation']);
    const c = r.compacted().at(-1)!;
    expect(c).toMatchObject({ reason: 'manual', summary: 'Summary.', memoriesSaved: ['Indentation'] });
    assertWellFormed(r.agent.getMessages());
  });

  it('compacts anyway when the save turn fails or times out', async () => {
    const failing = await rig();
    work(() => ({ status: 500, errorBody: { error: { message: 'broken' } } }));
    await failing.agent.run('go');
    expect(await failing.agent.compact()).toBe(true);
    expect(failing.compacted().at(-1)).toMatchObject({ summary: 'Summary.' });
    expect(failing.compacted().at(-1)!.memoriesSaved).toBeUndefined();

    const slow = await rig({ memorySaveBeforeCompaction: { timeoutMs: 100 } });
    work(() => ({ toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'Late', description: 'x', content: 'x' } }], delayMs: 2000 }));
    await slow.agent.run('go');
    expect(await slow.agent.compact()).toBe(true);
    expect(slow.compacted().at(-1)).toMatchObject({ summary: 'Summary.' });
    expect(await slow.memory.list()).toEqual([]);
  });

  it('caps the writes, and is skipped in plan mode, ask mode and when turned off', async () => {
    const capped = await rig({ memorySaveBeforeCompaction: { maxWrites: 1 } });
    work(() => ({
      toolCalls: [
        { name: 'memory', arguments: { action: 'write', name: 'One', description: 'first fact', content: 'alpha' } },
        { name: 'memory', arguments: { action: 'write', name: 'Two', description: 'second fact', content: 'beta' } },
      ],
    }));
    await capped.agent.run('go');
    await capped.agent.compact();
    expect((await capped.memory.list()).map((e) => e.name)).toEqual(['One']);

    for (const config of [{ permissionMode: 'ask' as const }, { memorySaveBeforeCompaction: false }]) {
      const r = await rig(config);
      const w = work(() => ({ toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'No', description: 'x', content: 'x' } }] }));
      await r.agent.run('go');
      expect(await r.agent.compact()).toBe(true);
      expect(w.saveTurns()).toBe(0);
      expect(await r.memory.list()).toEqual([]);
    }

    const plan = await rig({ permissionMode: 'plan' });
    let turn = 0;
    let saveTurns = 0;
    server.responder = (req) => {
      if (req.system.startsWith(SAVE_PROMPT)) {
        saveTurns++;
        return { toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'No', description: 'x', content: 'x' } }] };
      }
      if (req.system.startsWith('You compress')) return { content: 'Summary.' };
      turn++;
      // Read-only commands are fine in plan mode.
      return turn % 4 !== 0 ? { toolCalls: [{ name: 'read', arguments: { path: 'missing-file-' + 'x'.repeat(3000) } }] } : { content: 'done' };
    };
    await plan.agent.run('look around');
    expect(await plan.agent.compact()).toBe(true);
    expect(plan.compacted().at(-1)!.removedMessages).toBeGreaterThan(0);
    expect(saveTurns).toBe(0);
    expect(await plan.memory.list()).toEqual([]);
  });
});
