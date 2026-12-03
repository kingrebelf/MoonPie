import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import { MemoryStore } from '../src/memory/store.js';
import { SessionStore } from '../src/session/store.js';
import { INCOGNITO_MEMORY_REFUSAL, memoryTool } from '../src/tools/index.js';
import { envFs, localFs } from '../src/util/fsx.js';
import { makeCtx } from './helpers/ctx.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { exists, tmpDir } from './helpers/tmp.js';

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const env of envs.splice(0)) await env.dispose();
});

async function memoryRig() {
  const data = await tmpDir('mp-inc-data-');
  const ws = await tmpDir('mp-inc-ws-');
  const env = new LocalEnvironment({ cwd: ws });
  envs.push(env);
  const memory = new MemoryStore({
    global: { fs: localFs, dir: nodePath.join(data, 'memory') },
    project: { fs: envFs(env), dir: nodePath.join(ws, '.moonpie', 'memory') },
  });
  return { data, ws, env, memory };
}

describe('incognito: memory', () => {
  it('the memory tool refuses writes, updates and deletes but still lists and reads', async () => {
    const { ws, env, memory } = await memoryRig();
    await memory.write('project', { name: 'Existing', description: 'kept from before', content: 'old fact' });
    const ctx = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, memory, incognito: true } });

    for (const args of [
      { action: 'write' as const, name: 'Secret', description: 'should not be saved', content: 'nope' },
      { action: 'update' as const, name: 'Existing', append: 'more' },
      { action: 'delete' as const, name: 'Existing' },
    ]) {
      const result = await memoryTool.execute(args, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toBe(INCOGNITO_MEMORY_REFUSAL);
    }
    expect(await exists(nodePath.join(ws, '.moonpie', 'memory', 'secret.md'))).toBe(false);
    expect((await memory.read('project', 'Existing'))?.content).toBe('old fact');
    expect((await memoryTool.execute({ action: 'list' }, ctx)).content).toContain('Existing');
    expect((await memoryTool.execute({ action: 'read', name: 'Existing' }, ctx)).content).toContain('old fact');
  });

  it('an incognito agent tells the model, refuses its memory write and writes no transcript', async () => {
    const { ws, env, memory } = await memoryRig();
    const sessionsDir = await tmpDir('mp-inc-sessions-');
    const handle = await new SessionStore(sessionsDir).create({ cwd: ws, envId: 'local', model: 'fake', id: 'ses_incognito' });
    // The store wrote its header line on create; an incognito agent must add nothing after it.
    const before = await fs.readFile(handle.filePath, 'utf8');
    const agent = new Agent({
      llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
      env,
      permissionMode: 'bypass',
      memory,
      skills: false,
      session: handle,
      incognito: true,
    });
    server.enqueue(
      { toolCalls: [{ name: 'memory', arguments: { action: 'write', name: 'Pin', description: 'the user pin', content: '1234' } }] },
      { content: 'I will not remember that.' },
    );
    const result = await agent.run('Remember that my PIN is 1234');
    expect(result.status).toBe('completed');
    await agent.dispose();

    const system = server.requests[0]!.body.messages[0] as { content: string };
    expect(system.content).toContain('incognito session');
    expect(toolResults(server.requests[1]!)[0]!.content).toBe(INCOGNITO_MEMORY_REFUSAL);
    expect(await memory.list()).toEqual([]);
    expect(await fs.readFile(handle.filePath, 'utf8')).toBe(before);
    expect(agent.sessionId).toBe('ses_incognito');
  });

  it('SessionStore.ephemeral keeps meta in memory and touches no file', async () => {
    const handle = SessionStore.ephemeral({ cwd: '/w', envId: 'local', model: 'm', id: 'ses_eph' });
    expect(handle.ephemeral).toBe(true);
    await handle.appendMessage({ role: 'user', content: 'secret' } as never);
    await handle.updateMeta({ title: 'x' });
    await handle.flush();
    expect(handle.meta.messageCount).toBe(1);
    expect(handle.filePath).toBe('');
  });
});
