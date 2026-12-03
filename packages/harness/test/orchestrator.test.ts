import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent } from '../src/events.js';
import { SessionStore } from '../src/session/store.js';
import { OrchestratorSession } from '../src/swarm/orchestrator.js';
import { FakeLlmServer, toolResults, type RecordedRequest, type ScriptedResponse } from './helpers/fake-llm.js';
import { read, tmpDir } from './helpers/tmp.js';

let server: FakeLlmServer;
let env: LocalEnvironment;
let dir: string;
beforeEach(async () => {
  server = await new FakeLlmServer().start();
  dir = await tmpDir('mp-orch-');
  env = new LocalEnvironment({ cwd: dir });
});
afterEach(async () => {
  await server.close();
  await env.dispose();
});

const config = (model: string, extra: Partial<AgentConfig> = {}): AgentConfig => ({
  llm: { baseUrl: server.url, model, retry: { maxRetries: 0 } },
  env,
  permissionMode: 'bypass',
  memory: false,
  skills: false,
  ...extra,
});

const isCoordinator = (req: RecordedRequest) => req.system.includes('coordinator of a small team');
const firstUser = (req: RecordedRequest): string => {
  const user = (req.body.messages as { role: string; content: unknown }[]).find((m) => m.role === 'user');
  return typeof user?.content === 'string' ? user.content : '';
};
const lastTool = (req: RecordedRequest): string => toolResults(req).at(-1)?.content ?? '';
const call = (name: string, args: Record<string, unknown>, id = `c${Math.random().toString(36).slice(2, 8)}`): ScriptedResponse => ({ toolCalls: [{ id, name, arguments: args }] });

/** Workers: write the file named in their task, report; acknowledge messages. */
function worker(req: RecordedRequest, options: { failFirst?: string; ask?: string } = {}): ScriptedResponse {
  const first = firstUser(req);
  const name = /\(worker ([\w-]+)\)/.exec(first)?.[1] ?? '?';
  const lastRole = (req.body.messages as { role: string }[]).at(-1)?.role;
  if (/\[Message from/.test(req.lastUser) && lastRole === 'user') return { content: `ack from ${name}: ${req.lastUser.split('\n')[1]}` };
  if (/Try your part again/.test(req.lastUser)) return { content: `${name} retried fine` };
  if (options.failFirst === name && !(server as unknown as { failed?: boolean }).failed) {
    (server as unknown as { failed?: boolean }).failed = true;
    return { status: 500, errorBody: { error: { message: 'boom' } } };
  }
  const file = /write (\S+)/.exec(first)?.[1];
  const results = toolResults(req);
  if (options.ask === name && results.length === 0) return call('ask_user', { question: 'Which port?' });
  if (file && !results.some((r) => r.content.includes('Created'))) return call('write', { path: file, content: `${name}${results.length ? ` ${results.at(-1)?.content}` : ''}\n` });
  return { content: `${name} wrote ${file}` };
}

describe('OrchestratorSession', () => {
  it('spawns workers, waits, relays between them, and answers with their summaries', async () => {
    server.responder = (req) => {
      if (req.body.model === 'small-worker' && isCoordinator(req)) throw new Error('wrong model');
      if (!isCoordinator(req)) return worker(req);
      expect(req.body.model).toBe('big-coord');
      const n = toolResults(req).length;
      if (n === 0) return { toolCalls: [{ id: 'a', name: 'start_worker', arguments: { name: 'api', task: 'write api.txt', files: ['api.txt'] } }, { id: 'b', name: 'start_worker', arguments: { name: 'ui', task: 'write ui.txt', files: ['ui.txt'] } }] };
      if (/Still working/.test(lastTool(req)) || n === 2) return call('wait_workers', { seconds: 5 });
      if (!toolResults(req).some((r) => r.content.startsWith('Delivered'))) return call('message_worker', { worker: 'ui', text: 'api serves /v2' });
      if (!toolResults(req).some((r) => /ack from ui/.test(r.content))) return call('wait_workers', { workers: ['ui'], seconds: 5 });
      return { content: 'Done: api and ui are written.' };
    };
    const events: HarnessEvent[] = [];
    const orch = await OrchestratorSession.create({ orchestratorConfig: config('big-coord'), workerConfig: config('small-worker'), capacity: false, maxParallel: 2, onEvent: (e) => events.push(e) });
    const result = await orch.run('Build the api and the ui');
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Done: api and ui are written.');
    expect(await read(dir, 'api.txt')).toBe('api\n');
    expect(await read(dir, 'ui.txt')).toBe('ui\n');
    // Workers ran on the worker model, the coordinator on its own.
    expect(server.requests.filter((r) => !isCoordinator(r)).every((r) => r.body.model === 'small-worker')).toBe(true);
    const messages = events.filter((e): e is Extract<HarnessEvent, { type: 'orchestrator_message' }> => e.type === 'orchestrator_message');
    expect(messages.map((m) => `${m.from}>${m.to}:${m.kind}`)).toEqual(expect.arrayContaining(['orchestrator>api:brief', 'orchestrator>ui:brief', 'api>orchestrator:summary', 'orchestrator>ui:relay', 'ui>orchestrator:summary']));
    const relay = messages.find((m) => m.kind === 'relay')!;
    expect(relay.text).toBe('api serves /v2');
    expect(relay.tokens).toBeGreaterThan(0);
    // The coordinator never sees a worker transcript, only summaries.
    const coordinatorText = JSON.stringify(server.requests.filter(isCoordinator).at(-1)!.body.messages);
    expect(coordinatorText).toContain('api [done]');
    expect(coordinatorText).not.toContain('Created ');
    // Worker events come wrapped, with a context event per worker.
    expect(events.some((e) => e.type === 'worker_event' && e.workerId === 'api' && e.event.type === 'tool_call_finished')).toBe(true);
    expect(events.filter((e) => e.type === 'worker_context').map((e) => (e as { workerId: string }).workerId).sort()).toEqual(['api', 'ui']);
    // The coordinator's own tools: no write or exec.
    const tools = (server.requests.find(isCoordinator)!.body.tools as { function: { name: string } }[]).map((t) => t.function.name).sort();
    expect(tools).toEqual(['ask_user', 'control_worker', 'glob', 'grep', 'ls', 'message_worker', 'notes', 'read', 'start_worker', 'todo_write', 'wait_workers', 'worker_report']);
    await orch.dispose();
  });

  it('retries a worker that failed', async () => {
    server.responder = (req) => {
      if (!isCoordinator(req)) return worker(req, { failFirst: 'w1' });
      const n = toolResults(req).length;
      if (n === 0) return call('start_worker', { task: 'write a.txt' });
      if (n === 1) return call('wait_workers', {});
      if (/\[failed\]/.test(lastTool(req))) return call('control_worker', { worker: 'w1', action: 'retry', note: 'go again' });
      if (/Retrying/.test(lastTool(req))) return call('wait_workers', {});
      return { content: 'recovered' };
    };
    const orch = await OrchestratorSession.create({ orchestratorConfig: config('m'), workerConfig: config('m'), capacity: false });
    const result = await orch.run('do a');
    expect(result.finalText).toBe('recovered');
    expect(orch.workers()[0]).toMatchObject({ state: 'done', runs: 2 });
    await orch.dispose();
  });

  it('routes a worker question to the coordinator, whose answer reaches the worker', async () => {
    server.responder = (req) => {
      if (!isCoordinator(req)) return worker(req, { ask: 'w1' });
      const n = toolResults(req).length;
      if (n === 0) return call('start_worker', { task: 'write port.txt' });
      if (/Which port\?/.test(lastTool(req))) return call('message_worker', { worker: 'w1', text: '8080' });
      if (/Delivered/.test(lastTool(req)) || n === 1) return call('wait_workers', {});
      return { content: 'answered' };
    };
    const events: HarnessEvent[] = [];
    const orch = await OrchestratorSession.create({ orchestratorConfig: config('m'), workerConfig: config('m'), capacity: false, onEvent: (e) => events.push(e) });
    await orch.run('port file');
    expect(await read(dir, 'port.txt')).toContain('8080');
    const kinds = events.filter((e) => e.type === 'orchestrator_message').map((e) => `${(e as { from: string }).from}>${(e as { to: string }).to}:${(e as { kind: string }).kind}`);
    expect(kinds).toContain('w1>orchestrator:question');
    expect(kinds).toContain('orchestrator>w1:answer');
    await orch.dispose();
  });

  it('falls back to a plan-and-run autopilot when a small model cannot drive its tools', async () => {
    server.responder = (req) => {
      if (req.system.includes('You split software')) return { content: '{"split": false, "reason": "one part"}' };
      if (!isCoordinator(req)) return worker(req);
      // A small model inventing tools and sending broken arguments, again and again.
      return { toolCalls: [{ id: 'x', name: 'spawn_agent', arguments: '{task: write b.txt' }] };
    };
    const events: HarnessEvent[] = [];
    const orch = await OrchestratorSession.create({ orchestratorConfig: config('tiny'), workerConfig: config('m'), capacity: false, onEvent: (e) => events.push(e) });
    const result = await orch.run('write b.txt please');
    expect(result.status).toBe('completed');
    expect(result.finalText).toMatch(/automatic mode/);
    expect(orch.fallbackCount()).toBe(1);
    expect(orch.workers()).toHaveLength(1);
    expect(events.find((e) => e.type === 'swarm_decision')).toMatchObject({ split: false });
    // The answer is part of the coordinator's transcript, so the conversation continues from it.
    expect(orch.getMessages().at(-1)).toMatchObject({ role: 'assistant' });
    await orch.dispose();
  });

  it('a user message to a worker reaches the worker and the coordinator, and everything survives a restart', async () => {
    const store = new SessionStore(`${dir}/.sessions`);
    server.responder = (req) => {
      if (!isCoordinator(req)) return worker(req);
      const n = toolResults(req).length;
      if (n === 0 && /^build/.test(req.lastUser)) return call('start_worker', { name: 'docs', task: 'write docs.txt' });
      if (n === 1) return call('wait_workers', {});
      return { content: `coordinator saw: ${req.lastUser.includes('wrote to worker docs directly') ? 'the note' : 'nothing'}` };
    };
    const events: HarnessEvent[] = [];
    const first = await OrchestratorSession.create({ orchestratorConfig: config('m'), workerConfig: config('m'), capacity: false, store, sessionId: 'orch-1', onEvent: (e) => events.push(e) });
    await first.run('build the docs');
    first.messageWorker('docs', 'please add a title');
    await first.hub.wait({ ids: ['docs'], timeoutMs: 3000 });
    expect(server.requests.filter((r) => !isCoordinator(r)).at(-1)!.lastUser).toContain('[Message from the user]\nplease add a title');
    expect(events.filter((e) => e.type === 'orchestrator_message' && e.kind === 'user_direct')).toHaveLength(1);
    const reply = await first.run('what happened?');
    expect(reply.finalText).toBe('coordinator saw: the note');
    await first.dispose();

    // Restart: workers, notes and the message log come back; the worker continues its own transcript.
    const second = await OrchestratorSession.create({ orchestratorConfig: config('m'), workerConfig: config('m'), capacity: false, store, sessionId: 'orch-1' });
    expect(second.workers().map((w) => [w.name, w.state])).toEqual([['docs', 'done']]);
    expect(second.messages().some((m) => m.kind === 'user_direct')).toBe(true);
    second.messageWorker('docs', 'one more');
    await second.hub.wait({ ids: ['docs'], timeoutMs: 3000 });
    const last = server.requests.filter((r) => !isCoordinator(r)).at(-1)!;
    expect(JSON.stringify(last.body.messages)).toContain('please add a title');
    await second.dispose();
  });
});
