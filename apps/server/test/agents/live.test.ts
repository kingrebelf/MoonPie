import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Agent, RemoteEnvironment, WebSocketWorkspaceTransport, type HarnessEvent, type WebSocketLike } from '@moonpie/harness';
import type { AgentPermissionMode, AgentSession, AgentStreamEvent, AgentTranscript, Fleet, Project } from '@moonpie/shared';
import { devModelAvailable, openSse, startAgentServer, waitFor, type AgentServer } from './helpers.js';

/**
 * Live runs: a real model (the dev llama-server on 127.0.0.1:18500) behind the real gateway, real bubblewrap, real
 * sockets. Skipped when the model or bubblewrap is not there. Nothing here is scripted: assertions are about what
 * ended up on disk and what the tools returned, not about the model's wording.
 */
const DEV_MODEL = process.env.MOONPIE_DEV_MODEL_URL ?? 'http://127.0.0.1:18500';
const available = await devModelAvailable(DEV_MODEL);
const bwrap = (() => {
  try {
    execFileSync('bwrap', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** One line per step of a run, for the test log. */
function story(events: AgentStreamEvent[]): string {
  const lines: string[] = [];
  for (const event of events) {
    if (event.kind === 'run') lines.push(`  run: ${event.run.status}, ${event.run.turns} turns, ${event.run.usage.total_tokens} tokens -> ${JSON.stringify(event.run.final_text.slice(0, 160))}`);
    if (event.kind !== 'agent') continue;
    const e = event.event;
    if (e.type === 'tool_call_started') lines.push(`  tool ${String(e.name)} ${JSON.stringify(e.args).slice(0, 140)}`);
    if (e.type === 'permission_requested') lines.push(`    asks: ${String(e.summary).slice(0, 100)}`);
    if (e.type === 'permission_resolved') lines.push(`    answer: ${String(e.decision)}`);
    if (e.type === 'tool_call_finished') lines.push(`    -> ${String(e.outcome)}: ${JSON.stringify(String(e.output).slice(0, 100))}`);
    if (e.type === 'error') lines.push(`  error: ${String(e.message)}`);
    if (e.type === 'ask_user') lines.push(`  asks the user: ${String(e.question).slice(0, 120)}`);
    if (e.type === 'llm_retry') lines.push(`  llm retry ${String(e.attempt)}: ${String(e.reason).slice(0, 120)}`);
    if (e.type === 'queue_position') lines.push(`  queued at ${String(e.position)}`);
  }
  return lines.join('\n');
}

describe.skipIf(!available || !bwrap)('live: real model, real gateway, real sandbox', () => {
  let server: AgentServer;
  let key: string;
  let keyId: string;

  beforeAll(async () => {
    server = await startAgentServer({
      llmUrl: DEV_MODEL,
      upstreamModel: 'moonpie-dev',
      slots: 4,
      agents: {
        sessions: { max_concurrent: 6, max_concurrent_per_key: 4, context_windows: { 'test-model': 16384 }, default_max_turns: 16 },
        fleets: { max_concurrency: 3 },
        projects: { max_per_key: 40 },
      },
    });
    const created = server.createKey({ name: 'live', scopes: ['agents', 'projects', 'llm'] });
    key = created.key;
    keyId = created.api_key.id;
    // The owner lets this one key use bypass; everyone else stays capped at auto.
    server.app.ctx.config.patch({ agents: { sessions: { key_max_mode: { [keyId]: 'bypass' } } } });
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });

  for (const mode of ['ask', 'auto', 'bypass'] as AgentPermissionMode[]) {
    it(`a session writes and runs a script (permission mode ${mode})`, async () => {
      const project = (await api('/api/projects', { body: { name: `live-${mode}`, template: 'python-script' } })).json as Project;
      const session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: mode, max_tokens: 2048, max_turns: 12 } })).json as AgentSession;
      expect(session.permission_mode).toBe(mode);
      const sse = openSse(`${server.base}/api/sessions/${session.id}/events`, key);
      await sse.next((event) => event.kind === 'session' && event.snapshot === true);

      // The "person at the UI": approve whatever the agent asks for, as the requests arrive on the stream.
      let approvals = 0;
      let handled = 0;
      const approver = setInterval(() => {
        for (; handled < sse.events.length; handled += 1) {
          const event = sse.events[handled]?.data;
          if (event?.kind === 'agent' && event.event.type === 'permission_requested') {
            approvals += 1;
            void api(`/api/sessions/${session.id}/permissions/${String(event.event.requestId)}`, { body: { decision: 'allow_once' } });
          }
          // A small model sometimes asks instead of acting; the person tells it to go on.
          if (event?.kind === 'agent' && event.event.type === 'ask_user') {
            void api(`/api/sessions/${session.id}/questions/${String(event.event.requestId)}`, { body: { answer: 'Yes. Proceed exactly as asked, without further questions.' } });
          }
        }
      }, 50);

      try {
        const sent = await api(`/api/sessions/${session.id}/messages`, {
          body: { text: 'Create a file named sum.py that prints the sum of the integers from 1 to 100 (use a loop or sum(range(...))). Then run it with `python3 sum.py` and tell me the number it printed.' },
        });
        expect(sent.status).toBe(202);
        await sse.next((event) => event.kind === 'run', 240_000, 'the run to end');
      } finally {
        clearInterval(approver);
        // Always leave the story in the log, also when the run did not end.
        console.log(`[live ${mode}] approvals=${approvals} state=${((await api(`/api/sessions/${session.id}`)).json as AgentSession).state}\n${story(sse.events.map((entry) => entry.data))}`);
      }
      const events = sse.events.map((entry) => entry.data);
      sse.close();

      const final = (await api(`/api/sessions/${session.id}`)).json as AgentSession;
      expect(final.state).toBe('finished');
      const dir = join(server.home, 'projects', project.id);
      expect(existsSync(join(dir, 'sum.py'))).toBe(true);
      const bash = events.filter((event) => event.kind === 'agent' && event.event.type === 'tool_call_finished' && event.event.name === 'bash');
      expect(bash.some((event) => event.kind === 'agent' && String(event.event.output).includes('5050'))).toBe(true);
      const transcript = (await api(`/api/sessions/${session.id}/transcript`)).json as AgentTranscript;
      expect(String(transcript.messages.at(-1)?.content)).toContain('5050');
      if (mode === 'ask') expect(approvals).toBeGreaterThanOrEqual(2); // at least the write and the command
      if (mode === 'bypass') expect(approvals).toBe(0);
      // Deltas streamed while the model was writing: this is a real stream, not a buffered answer.
      expect(events.some((event) => event.kind === 'agent' && (event.event.type === 'text_delta' || event.event.type === 'thinking_delta'))).toBe(true);
      // Every model call was a queued, recorded request of this key.
      const rows = server.app.ctx.db.all<{ n: number; tokens: number }>("SELECT COUNT(*) AS n, SUM(prompt_tokens + output_tokens) AS tokens FROM requests WHERE key_id = ? AND route = '/v1/chat/completions' AND status = 200", keyId);
      expect(rows[0]?.n).toBeGreaterThanOrEqual(final.usage.requests);
      expect(final.usage.total_tokens).toBeGreaterThan(0);
    }, 300_000);
  }

  it('a fleet of 6 tasks runs 3 at a time, each in a fresh project', async () => {
    const numbers = [111, 222, 333, 444, 555, 666];
    const created = (await api('/api/fleets', {
      body: {
        name: 'live fleet',
        concurrency: 3,
        permission_mode: 'auto',
        max_tokens: 1024,
        max_turns: 8,
        project_per_task: { template: 'blank', name_prefix: 'live-fleet' },
        template: 'Create a file named answer.txt whose only content is the number {{input}}. Then reply with the single word DONE.',
        inputs: numbers.map(String),
      },
    })).json as Fleet;
    expect(created.tasks).toHaveLength(6);
    let maxRunning = 0;
    const done = await waitFor(async () => {
      const fleet = (await api(`/api/fleets/${created.id}`)).json as Fleet;
      maxRunning = Math.max(maxRunning, fleet.counts.running + fleet.counts.awaiting_permission);
      return fleet.state !== 'running' ? fleet : null;
    }, 400_000, 'the live fleet');
    console.log(`[live fleet] state=${done.state} counts=${JSON.stringify(done.counts)} maxRunning=${maxRunning} tokens=${done.totals.total_tokens}\n${done.tasks.map((task) => `  #${task.index + 1} ${task.state} turns=${task.turns} tools=${task.tool_calls} -> ${JSON.stringify(task.result_preview.slice(0, 60))}${task.error ? ` (${task.error})` : ''}`).join('\n')}`);
    expect(done.state).toBe('done');
    expect(maxRunning).toBeLessThanOrEqual(3);
    expect(maxRunning).toBeGreaterThanOrEqual(2);
    expect(done.counts.finished).toBe(6);
    expect(new Set(done.tasks.map((task) => task.project_id)).size).toBe(6);
    for (const task of done.tasks) {
      const file = join(server.home, 'projects', task.project_id as string, 'answer.txt');
      expect(existsSync(file), `answer.txt of task ${task.index + 1}`).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain(String(numbers[task.index]));
    }
    const batch = server.app.ctx.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE key_id = ? AND class = 'batch' AND status = 200", keyId);
    expect(batch[0]?.n).toBeGreaterThanOrEqual(6);
  }, 420_000);

  it('a session survives a server restart and continues with its history', async () => {
    const project = (await api('/api/projects', { body: { name: 'live-restart', template: 'blank' } })).json as Project;
    const session = (await api(`/api/projects/${project.id}/sessions`, {
      body: { permission_mode: 'auto', max_tokens: 1024, prompt: 'Remember this code word for later: PINEAPPLE-42. Reply with only the word OK.' },
    })).json as AgentSession;
    await waitFor(async () => ['finished', 'failed', 'interrupted'].includes(((await api(`/api/sessions/${session.id}`)).json as AgentSession).state), 120_000, 'the first run');
    const before = (await api(`/api/sessions/${session.id}`)).json as AgentSession;
    expect(before.state).toBe('finished');

    await server.restart();

    const after = (await api(`/api/sessions/${session.id}`)).json as AgentSession;
    expect(after).toMatchObject({ state: 'finished', loaded: false, message_count: before.message_count });
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'What was the code word I asked you to remember? Reply with just the code word.' } });
    await waitFor(async () => {
      const current = (await api(`/api/sessions/${session.id}`)).json as AgentSession;
      return current.message_count > before.message_count && ['finished', 'failed', 'interrupted'].includes(current.state);
    }, 120_000, 'the run after the restart');
    const transcript = (await api(`/api/sessions/${session.id}/transcript`)).json as AgentTranscript;
    console.log(`[live restart] ${transcript.messages.map((message) => `${String(message.role)}: ${JSON.stringify(String(message.content ?? '').slice(0, 80))}`).join(' | ')}`);
    expect(String(transcript.messages.at(-1)?.content)).toContain('PINEAPPLE-42');
    expect(transcript.messages.filter((message) => message.role === 'user')).toHaveLength(2);
  }, 300_000);

  it('a local harness agent (model through the gateway over HTTP) works on a server project through the workspace socket', async () => {
    const project = (await api('/api/projects', { body: { name: 'live-remote', template: 'python-script' } })).json as Project;
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/projects/${project.id}/workspace`, { headers: { authorization: `Bearer ${key}` } });
    socket.on('error', () => undefined);
    const env = await RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(socket as unknown as WebSocketLike) });
    const log: string[] = [];
    const agent = new Agent({
      // Exactly what the desktop app does: the server's public LLM API with the user's key.
      llm: { baseUrl: `${server.base}/v1`, apiKey: key, model: 'test-model', maxTokens: 2048 },
      env,
      permissionMode: 'bypass',
      contextWindow: 16384,
      maxTurns: 12,
      memory: false,
      skills: false,
      autoTitle: false,
      disabledTools: ['web_fetch', 'web_search'],
      onEvent: (event: HarnessEvent) => {
        if (event.type === 'tool_call_started') log.push(`  tool ${event.name} ${JSON.stringify(event.args).slice(0, 120)}`);
        if (event.type === 'tool_call_finished') log.push(`    -> ${event.outcome}: ${JSON.stringify(event.output.slice(0, 100))}`);
      },
    });
    try {
      const result = await agent.run('Create a file named square.py that prints 12*12. Then run it with `python3 square.py` and tell me the number it printed.');
      console.log(`[live remote] ${result.status}, ${result.turns} turns\n${log.join('\n')}\n  final: ${JSON.stringify(result.finalText.slice(0, 160))}`);
      expect(result.status).toBe('completed');
      expect(existsSync(join(server.home, 'projects', project.id, 'square.py'))).toBe(true);
      expect(log.join('\n')).toContain('144');
      expect(result.finalText).toContain('144');
    } finally {
      await agent.dispose();
      await env.dispose();
      socket.close();
    }
  }, 300_000);
});
