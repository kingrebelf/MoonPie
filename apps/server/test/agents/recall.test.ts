import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, Project } from '@moonpie/shared';
import { newIncognitoSessionId } from '@moonpie/shared';
import { Database } from '../../src/db/database.js';
import { RecallIndex } from '../../src/agents/recall.js';
import { isAgentTurn, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm, type RecordedRequest } from './helpers.js';

/** MEM-02: recall of past sessions (docs/MEMORY-RECALL.md). */

const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const meta = (id: string) => line({ type: 'meta', v: 1, meta: { id, title: 'T', cwd: '/p', envId: 'e', model: 'm', createdAt: 1, updatedAt: 1, usage: {}, messageCount: 0 } });

describe('recall index (FTS5)', () => {
  it('finds a phrase from a compacted part, follows appends and rewrites, and skips incognito', async () => {
    const db = new Database(':memory:');
    db.exec("CREATE TABLE agent_sessions (id TEXT PRIMARY KEY); INSERT INTO agent_sessions VALUES ('ses_a'), ('ses_b'), ('ses_i');");
    const index = new RecallIndex(db);
    expect(index.available).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'mp-recall-'));
    const a = { id: 'ses_a', file: join(dir, 'ses_a.jsonl'), title: 'Ledger', incognito: false };
    writeFileSync(a.file, meta('ses_a') + line({ type: 'message', ts: 1_700_000_000_000, message: { role: 'user', content: 'Use PostgreSQL for the ledger service' } }) + line({ type: 'compaction', ts: 2, messages: [{ role: 'user', content: 'summary', meta: { synthetic: 'summary' } }] }));
    const hits = await index.search('postgresql ledger', [a], { limit: 5, linkOf: (id) => `/agents/sessions/${id}` });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: 'ses_a', title: 'Ledger', role: 'user', link: '/agents/sessions/ses_a', date: new Date(1_700_000_000_000).toISOString() });
    expect(hits[0]!.snippet).toContain('PostgreSQL for the ledger');
    // Prefix matching and FTS syntax in the query are harmless.
    expect(await index.search('postgres', [a], { limit: 5 })).toHaveLength(1);
    expect(await index.search('"ledger" OR NEAR(x) *', [a], { limit: 5 })).toHaveLength(1);
    // Appended lines are added; tool output never.
    appendFileSync(a.file, line({ type: 'message', ts: 3, message: { role: 'assistant', content: 'pgbouncer goes in front' } }) + line({ type: 'message', ts: 4, message: { role: 'tool', tool_call_id: 'x', content: 'secret wombat output' } }));
    expect((await index.search('pgbouncer', [a], { limit: 5 }))[0]!.role).toBe('assistant');
    expect(await index.search('wombat', [a], { limit: 5 })).toEqual([]);
    expect(index.count('ses_a')).toBe(2);
    // A rewritten file (an exchange deleted) is indexed again from scratch.
    writeFileSync(a.file, meta('ses_a') + line({ type: 'message', ts: 5, message: { role: 'user', content: 'only this now' } }));
    expect(await index.search('pgbouncer', [a], { limit: 5 })).toEqual([]);
    expect(index.count('ses_a')).toBe(1);
    // Only the sessions passed in are searched.
    const b = { id: 'ses_b', file: join(dir, 'ses_b.jsonl'), title: 'B', incognito: false };
    writeFileSync(b.file, meta('ses_b') + line({ type: 'message', ts: 6, message: { role: 'user', content: 'only this too' } }));
    expect((await index.search('only', [a], { limit: 5 })).map((h) => h.sessionId)).toEqual(['ses_a']);
    // Incognito: never indexed, even with a file.
    const i = { id: 'ses_i', file: join(dir, 'ses_i.jsonl'), title: 'I', incognito: true };
    writeFileSync(i.file, meta('ses_i') + line({ type: 'message', ts: 7, message: { role: 'user', content: 'platypus' } }));
    expect(await index.search('platypus', [i], { limit: 5 })).toEqual([]);
    expect(index.count('ses_i')).toBe(0);
    // A session deleted while it is indexed gets no rows back.
    db.run("DELETE FROM agent_sessions WHERE id = 'ses_b'");
    expect(await index.search('only', [b], { limit: 5 })).toEqual([]);
    expect(index.count('ses_b')).toBe(0);
    index.removeSession('ses_a');
    expect(index.count('ses_a')).toBe(0);
  });
});

describe('agent sessions: recall of past sessions', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let bob: string;
  let alice: string;
  let project: Project;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, agents: { sessions: { idle_unload_s: 3600 } } });
    bob = server.createKey({ name: 'bob' }).key;
    const a = server.createKey({ name: 'alice' });
    alice = a.key;
    project = (await server.call('/api/projects', { key: bob, body: { name: 'Shared', template: 'blank', shared_with: [a.api_key.id] } })).json as Project;
    // A turn whose prompt says "RECALL <words>" calls the memory tool's recall; any other prompt is just answered.
    llm.responder = (req: RecordedRequest) => {
      if (!isAgentTurn(req)) return { content: 'Title' };
      const last = req.body.messages.at(-1)!;
      if (last.role === 'tool') return { content: 'done' };
      const m = /RECALL (\w+)/.exec(req.lastUser);
      return m ? { toolCalls: [{ name: 'memory', arguments: { action: 'recall', query: m[1]! } }] } : { content: 'Noted.' };
    };
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const settled = (id: string, key: string) =>
    waitFor(async () => {
      const session = (await server.call(`/api/sessions/${id}`, { key })).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(session.state) ? session : null;
    }, 20_000, 'the session to settle');
  const run = async (key: string, prompt: string, headers: Record<string, string> = {}) => {
    const created = await server.call(`/api/projects/${project.id}/sessions`, { key, headers, body: { prompt, permission_mode: 'auto' } });
    expect(created.status, created.text).toBe(201);
    const session = created.json as AgentSession;
    await settled(session.id, key);
    return session;
  };
  /** The recall tool result of the last request that has one. */
  const recallResult = () => {
    const req = [...llm.requests].reverse().find((r) => r.body.messages.some((m) => m.role === 'tool'));
    const tool = req?.body.messages.filter((m) => m.role === 'tool').at(-1);
    return String(tool?.content ?? '');
  };

  it('finds the owner’s own sessions only: not another key’s, not incognito ones, not deleted ones', async () => {
    const decided = await run(bob, 'We chose ZEBRAFISH as the codename for the ledger');
    await run(alice, 'Alice private note: KANGAROO');
    await run(bob, 'Incognito thought: PLATYPUS', { 'x-moonpie-incognito': newIncognitoSessionId() });

    await run(bob, 'RECALL zebrafish');
    expect(recallResult()).toContain('ZEBRAFISH as the codename');
    expect(recallResult()).toContain(`session ${decided.id}, /agents/sessions/${decided.id}`);

    // (The searching session's own prompt is searchable too, so it can be the only hit.)
    await run(bob, 'RECALL kangaroo');
    expect(recallResult()).not.toContain('Alice private note');
    await run(bob, 'RECALL platypus');
    expect(recallResult()).not.toContain('Incognito thought');
    // Alice sees her own, not bob's.
    await run(alice, 'RECALL zebrafish');
    expect(recallResult()).not.toContain('codename');
    await run(alice, 'RECALL kangaroo');
    expect(recallResult()).toContain('Alice private note');

    // Deleting the session deletes its rows.
    expect(server.services.store.recall.count(decided.id)).toBeGreaterThan(0);
    expect((await server.call(`/api/sessions/${decided.id}`, { key: bob, method: 'DELETE' })).status).toBeLessThan(300);
    expect(server.services.store.recall.count(decided.id)).toBe(0);
    await run(bob, 'RECALL zebrafish');
    // The RECALL prompt of the earlier search session itself is what is left.
    expect(recallResult()).not.toContain('codename');
  });

  it('with an embeddings model that cannot embed, falls back to keywords', async () => {
    // test-model has no `embeddings` switch: the gateway refuses, and recall keeps its keyword ranking.
    server.app.ctx.config.patch({ agents: { memory: { embeddings: 'test-model' } } } as never);
    await run(alice, 'RECALL kangaroo');
    expect(recallResult()).toContain('Alice private note');
    server.app.ctx.config.patch({ agents: { memory: { embeddings: 'off' } } } as never);
  });

  it('can be turned off', async () => {
    server.app.ctx.config.patch({ agents: { memory: { session_recall: false } } } as never);
    await run(bob, 'RECALL ledger');
    expect(recallResult()).toContain('not available');
    server.app.ctx.config.patch({ agents: { memory: { session_recall: true } } } as never);
  });
});
