import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, AgentStreamEvent, Project } from '@moonpie/shared';
import { openSse, script, sleep, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

const inState = (state: string) => (event: AgentStreamEvent): boolean => event.kind === 'session' && event.session.state === state;

describe('session event log: rotation, retention and replay', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let project: Project;
  let session: AgentSession;
  let sessionsDir: string;

  const api = (path: string, options: Parameters<AgentServer['call']>[1] = {}) => server.call(path, { key, ...options });
  /** Replay from the log on disk; returns the snapshot and the ids that followed. */
  const replay = async (after: number): Promise<{ snapshot: AgentStreamEvent & { kind: 'session' }; ids: number[] }> => {
    const sse = openSse(`${server.base}/api/sessions/${session.id}/events?after=${after}`, key);
    await sse.next((event) => event.kind === 'session' && event.snapshot === true);
    const last = (sse.events[0]?.data as AgentStreamEvent).seq;
    // 30 s: the whole server suite runs in parallel in the release gate, where 10 s was once not enough.
    // A cursor at the last event has nothing to follow it (that happens when a segment happens to end on the last
    // event, which depends on the size of the logged events): there is nothing to wait for then.
    if (after < last) await waitFor(() => sse.events.some((entry) => Number(entry.id) >= last), 30_000, 'the replay to reach the end');
    await sleep(50);
    sse.close();
    return { snapshot: sse.events[0]?.data as AgentStreamEvent & { kind: 'session' }, ids: sse.events.filter((entry) => entry.id !== null).map((entry) => Number(entry.id)) };
  };
  const segments = (): { first: number; last: number }[] =>
    readdirSync(sessionsDir)
      .map((name) => new RegExp(`^${session.id}\\.events\\.(\\d+)-(\\d+)\\.jsonl$`).exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => ({ first: Number(match[1]), last: Number(match[2]) }))
      .sort((a, b) => a.first - b.first);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({
      llmUrl: llm.url,
      agents: { sessions: { idle_unload_s: 3600, event_buffer: 100, event_log: { segment_bytes: 4096, max_segments: 2 } } },
    });
    key = server.createKey({ name: 'logger' }).key;
    project = (await api('/api/projects', { body: { name: 'Log', template: 'blank' } })).json as Project;
    sessionsDir = join(server.home, 'projects', project.id, '.moonpie', 'sessions');
    // 24 tool calls, then an answer: far more log than two 4 KB segments hold.
    llm.responder = script([...Array.from({ length: 24 }, () => ({ toolCalls: [{ name: 'ls', arguments: { path: '.' } }] })), { content: 'done' }]);
    session = (await api(`/api/projects/${project.id}/sessions`, { body: { permission_mode: 'auto', max_turns: 40, prompt: 'list a lot' } })).json as AgentSession;
    await waitFor(async () => ((await api(`/api/sessions/${session.id}`)).json as AgentSession).state === 'finished', 30_000, 'the run');
    await server.services.sessions.unload(session.id);
    await sleep(100);
  }, 60_000);
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('keeps a bounded number of segments', () => {
    const kept = segments();
    expect(kept).toHaveLength(2);
    expect(kept[0]!.first).toBeGreaterThan(1); // older segments were deleted
    for (let index = 1; index < kept.length; index += 1) expect(kept[index]!.first).toBeGreaterThan(kept[index - 1]!.last);
  });

  it('a cursor older than the retained log is told so and gets everything that is left', async () => {
    const kept = segments();
    const { snapshot, ids } = await replay(0);
    expect(snapshot.replay_truncated_through).toBeGreaterThan(0);
    expect(snapshot.replay_truncated_through).toBeLessThan(kept[0]!.first);
    expect(ids[0]).toBe(kept[0]!.first);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.at(-1)).toBe(snapshot.session.last_seq);
  });

  it('replays across segment boundaries exactly what follows the cursor, with no truncation mark', async () => {
    const kept = segments();
    const everything = (await replay(0)).ids;
    for (const cursor of [kept[0]!.first, kept[0]!.last - 1, kept[0]!.last, kept[1]!.first, kept[1]!.last, everything.at(-2)!]) {
      const { snapshot, ids } = await replay(cursor);
      expect(snapshot.replay_truncated_through, `cursor ${cursor}`).toBeUndefined();
      expect(ids, `cursor ${cursor}`).toEqual(everything.filter((id) => id > cursor));
    }
  }, 120_000);

  it('replays the same after a restart, and keeps logging into the rotation', async () => {
    const before = (await replay(0)).ids;
    await server.restart();
    expect((await replay(0)).ids).toEqual(before);
    llm.responder = script([{ content: 'again' }]);
    await api(`/api/sessions/${session.id}/messages`, { body: { text: 'more' } });
    await waitFor(async () => ((await api(`/api/sessions/${session.id}`)).json as AgentSession).state === 'finished' && llm.requests.some((request) => request.lastUser === 'more'), 20_000, 'the second run');
    await server.services.sessions.unload(session.id);
    await sleep(100);
    const after = await replay(before.at(-1)!);
    expect(after.ids.length).toBeGreaterThan(3);
    expect(after.ids[0]).toBeGreaterThan(before.at(-1)!);
    expect(segments().length).toBeLessThanOrEqual(2);
  }, 40_000);

  it('deleting the session removes every log file', async () => {
    expect((await api(`/api/sessions/${session.id}`, { method: 'DELETE' })).status).toBeLessThan(300);
    expect(readdirSync(sessionsDir).filter((name) => name.startsWith(session.id))).toEqual([]);
  });
});
