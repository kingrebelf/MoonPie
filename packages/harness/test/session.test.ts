import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore, parseSession, repairTranscript } from '../src/session/store.js';
import type { TranscriptMessage } from '../src/types.js';
import { assertWellFormed } from './helpers/fake-llm.js';
import { tmpDir } from './helpers/tmp.js';

const user = (text: string): TranscriptMessage => ({ role: 'user', content: text });
const assistant = (text: string | null, calls: { id: string; name: string; args?: string }[] = []): TranscriptMessage => ({
  role: 'assistant',
  content: text,
  ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args ?? '{}' } })) } : {}),
});
const tool = (id: string, content: string): TranscriptMessage => ({ role: 'tool', tool_call_id: id, name: 'x', content });

describe('SessionStore', () => {
  it('creates, appends and loads a transcript with metadata', async () => {
    const dir = await tmpDir();
    const store = new SessionStore(nodePath.join(dir, 'sessions'));
    const h = await store.create({ cwd: '/w', envId: 'local:/w', model: 'm1', title: 'First' });
    await h.appendMessage(user('hi'));
    await h.appendMessage(assistant(null, [{ id: 'c1', name: 'read', args: '{"path":"a"}' }]));
    await h.appendMessage(tool('c1', 'content'));
    await h.appendMessage(assistant('done'));
    await h.setTodos([{ id: '1', content: 'x', status: 'completed' }]);
    await h.updateMeta({ usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 2, totalTokens: 15, requests: 1 } });
    await h.flush();

    const loaded = await store.load(h.id);
    expect(loaded.meta).toMatchObject({ id: h.id, title: 'First', cwd: '/w', envId: 'local:/w', model: 'm1', messageCount: 4 });
    expect(loaded.meta.usage.promptTokens).toBe(10);
    expect(loaded.meta.updatedAt).toBeGreaterThanOrEqual(loaded.meta.createdAt);
    expect(loaded.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(loaded.todos).toEqual([{ id: '1', content: 'x', status: 'completed' }]);
    expect(loaded.corruptLines).toBe(0);
    const lines = (await fs.readFile(h.filePath, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(7);
    for (const l of lines) JSON.parse(l); // every line is standalone JSON
  });

  it('is append-only: earlier lines are never rewritten', async () => {
    const store = new SessionStore(await tmpDir());
    const h = await store.create({ cwd: '/w', envId: 'e', model: 'm' });
    await h.appendMessage(user('one'));
    await h.flush();
    const before = await fs.readFile(h.filePath, 'utf8');
    await h.appendMessage(user('two'));
    await h.updateMeta({ title: 'Renamed' });
    await h.flush();
    const after = await fs.readFile(h.filePath, 'utf8');
    expect(after.startsWith(before)).toBe(true);
  });

  it('survives a crash mid-write: a torn last line is ignored and appends continue cleanly', async () => {
    const store = new SessionStore(await tmpDir());
    const h = await store.create({ cwd: '/w', envId: 'e', model: 'm' });
    await h.appendMessage(user('kept'));
    await h.flush();
    await fs.appendFile(h.filePath, '{"type":"message","ts":1,"message":{"role":"assistant","content":"cut off mid-wri');
    const { handle, session } = await store.resume(h.id);
    expect(session.messages.map((m) => (m as { content: string }).content)).toEqual(['kept']);
    expect(session.corruptLines).toBe(1);
    await handle.appendMessage(user('after crash'));
    await handle.flush();
    const again = await store.load(h.id);
    expect(again.messages.map((m) => (m as { content: string }).content)).toEqual(['kept', 'after crash']);
    expect(again.corruptLines).toBe(1);
  });

  it('repairs a transcript that ended between a tool call and its result', async () => {
    const store = new SessionStore(await tmpDir());
    const h = await store.create({ cwd: '/w', envId: 'e', model: 'm' });
    await h.appendMessage(user('go'));
    await h.appendMessage(assistant(null, [{ id: 'a', name: 'bash' }, { id: 'b', name: 'read' }]));
    await h.appendMessage(tool('a', 'result a'));
    await h.flush();
    const loaded = await store.load(h.id);
    expect(loaded.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect((loaded.messages[3] as { content: string }).content).toMatch(/No result was recorded/);
    assertWellFormed(loaded.messages);
  });

  it('repairTranscript drops orphan results and closes dangling calls anywhere', () => {
    const fixed = repairTranscript([tool('zzz', 'orphan'), user('a'), assistant(null, [{ id: '1', name: 't' }]), user('interrupting'), assistant('ok'), tool('1', 'too late')]);
    expect(fixed.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    assertWellFormed(fixed);
  });

  it('applies compaction records on load', async () => {
    const store = new SessionStore(await tmpDir());
    const h = await store.create({ cwd: '/w', envId: 'e', model: 'm' });
    for (let i = 0; i < 6; i++) await h.appendMessage(user(`old ${i}`));
    await h.appendCompaction([user('[summary]'), user('old 5')]);
    await h.appendMessage(assistant('new'));
    await h.flush();
    const loaded = await store.load(h.id);
    expect(loaded.messages.map((m) => (m as { content: string }).content)).toEqual(['[summary]', 'old 5', 'new']);
    expect(loaded.meta.messageCount).toBe(3);
  });

  it('lists newest first, renames, forks and deletes', async () => {
    const store = new SessionStore(await tmpDir());
    const a = await store.create({ cwd: '/a', envId: 'e', model: 'm', title: 'A' });
    await a.appendMessage(user('q1'));
    await a.appendMessage(assistant(null, [{ id: 'c', name: 't' }]));
    await a.appendMessage(tool('c', 'r'));
    await a.appendMessage(assistant('a1'));
    await a.setTodos([{ id: '1', content: 'todo', status: 'pending' }]);
    await a.flush();
    await new Promise((r) => setTimeout(r, 5));
    const b = await store.create({ cwd: '/b', envId: 'e', model: 'm', title: 'B' });
    await b.flush();
    expect((await store.list()).map((s) => s.title)).toEqual(['B', 'A']);

    await store.rename(a.id, '  Better name ');
    const list = await store.list();
    expect(list[0]).toMatchObject({ id: a.id, title: 'Better name', titleFinal: true });

    const fork = await store.fork(a.id);
    const forked = await store.load(fork.id);
    expect(forked.meta).toMatchObject({ parentId: a.id, title: 'Better name (fork)', cwd: '/a', messageCount: 4 });
    expect(forked.messages).toHaveLength(4);
    expect(forked.todos).toHaveLength(1);
    await fork.appendMessage(user('only in the fork'));
    await fork.flush();
    expect((await store.load(a.id)).messages).toHaveLength(4);
    expect((await store.load(fork.id)).messages).toHaveLength(5);

    // Forking at a point inside a tool exchange moves to a safe boundary.
    const partial = await store.fork(a.id, { upToMessage: 2, title: 'Partial' });
    const p = await store.load(partial.id);
    expect(p.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    assertWellFormed(p.messages);
    const early = await store.load((await store.fork(a.id, { upToMessage: 1 })).id);
    expect(early.messages.map((m) => m.role)).toEqual(['user']);

    expect(await store.delete(b.id)).toBe(true);
    expect(await store.delete(b.id)).toBe(false);
    expect(await store.exists(b.id)).toBe(false);
    expect((await store.list()).some((s) => s.id === b.id)).toBe(false);
  });

  it('rejects unsafe ids and unknown sessions, and skips foreign files when listing', async () => {
    const dir = await tmpDir();
    const store = new SessionStore(dir);
    await expect(store.load('../../etc/passwd')).rejects.toThrow(/Invalid session id/);
    await expect(store.load('missing')).rejects.toThrow();
    await fs.writeFile(nodePath.join(dir, 'junk.jsonl'), 'not json\n');
    await fs.writeFile(nodePath.join(dir, 'notes.txt'), 'hello');
    expect(await store.list()).toEqual([]);
    expect(await new SessionStore(nodePath.join(dir, 'does-not-exist')).list()).toEqual([]);
    expect(() => parseSession('{"type":"message","ts":1,"message":{"role":"user","content":"x"}}\n', 'x')).toThrow(/no metadata/);
  });

  it('serialises concurrent appends in call order', async () => {
    const store = new SessionStore(await tmpDir(), { fsync: true });
    const h = await store.create({ cwd: '/w', envId: 'e', model: 'm' });
    await Promise.all(Array.from({ length: 50 }, (_, i) => h.appendMessage(user(`m${i}`))));
    await h.flush();
    const loaded = await store.load(h.id);
    expect(loaded.messages.map((m) => (m as { content: string }).content)).toEqual(Array.from({ length: 50 }, (_, i) => `m${i}`));
  });
});
