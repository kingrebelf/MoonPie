import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { Bm25Index } from '../src/memory/bm25.js';
import { createHttpEmbedder, type Embedder } from '../src/memory/embeddings.js';
import { FileSessionRecall, sessionChunks, type SessionRecall } from '../src/memory/recall.js';
import { MemoryStore } from '../src/memory/store.js';
import { memoryHash } from '../src/memory/sync.js';
import { SessionStore } from '../src/session/store.js';
import { memoryTool } from '../src/tools/index.js';
import { localFs } from '../src/util/fsx.js';
import { makeCtx } from './helpers/ctx.js';
import { tmpDir } from './helpers/tmp.js';

async function globalStore() {
  const dir = nodePath.join(await tmpDir(), 'memory');
  return { dir, store: new MemoryStore({ global: { fs: localFs, dir } }) };
}

async function toolCtx(store: MemoryStore, extra: Record<string, unknown> = {}) {
  const env = new LocalEnvironment({ cwd: await tmpDir() });
  return makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, memory: store, ...extra } });
}

describe('BM25 memory search (MEM-03 step 1)', () => {
  it('ranks a rare word above a common one and a short body above a long one', async () => {
    const { store } = await globalStore();
    // "server" is in every memory, "flaky" in one: the memory with the rare word wins although both have both.
    for (let i = 0; i < 6; i++) await store.write('global', { name: `Note ${i}`, description: 'server notes', content: `server server server item ${i}` });
    await store.write('global', { name: 'Tests', description: 'about the server tests', content: 'The music test is flaky under load.' });
    const hits = await store.search('flaky server');
    expect(hits[0]!.name).toBe('Tests');
    expect(hits[0]!.matched).toEqual(['flaky', 'server']);
    // Length normalisation: the same word once in a short body beats once in a very long body.
    const { store: s2 } = await globalStore();
    await s2.write('global', { name: 'Long', description: 'a', content: `${'filler words here. '.repeat(200)}kubernetes` });
    await s2.write('global', { name: 'Short', description: 'b', content: 'kubernetes config' });
    expect((await s2.search('kubernetes')).map((h) => h.name)).toEqual(['Short', 'Long']);
  });

  it('matches word beginnings and keeps the phrase bonus', async () => {
    const { store } = await globalStore();
    await store.write('global', { name: 'Releases', description: 'deployment checklist', content: 'tag then push' });
    expect((await store.search('deploy')).map((h) => h.name)).toEqual(['Releases']);
    await store.write('global', { name: 'A', description: 'x', content: 'the release train leaves on monday' });
    await store.write('global', { name: 'B', description: 'x', content: 'monday is train day; the release goes out' });
    expect((await store.search('release train'))[0]!.name).toBe('A');
  });

  it('the index adds, removes and filters documents', () => {
    const idx = new Bm25Index<string>({ weights: [2, 1] });
    idx.add('a', ['alpha', 'beta gamma']);
    idx.add('b', ['delta', 'alpha alpha']);
    expect(idx.size).toBe(2);
    expect(idx.score(['alpha']).sort((x, y) => y.score - x.score)[0]!.key).toBe('a');
    expect(idx.score(['alpha'], (k) => k === 'b').map((h) => h.key)).toEqual(['b']);
    idx.remove('a');
    expect(idx.score(['alpha']).map((h) => h.key)).toEqual(['b']);
    expect(idx.score(['beta'])).toEqual([]);
  });
});

describe('facts that expire or are superseded (MEM-04)', () => {
  it('a superseded memory leaves the index but is found with include_old', async () => {
    const { dir, store } = await globalStore();
    const ctx = await toolCtx(store);
    await memoryTool.execute({ action: 'write', scope: 'global', name: 'API port', description: 'The API listens on 8080', content: 'API on 8080.' }, ctx);
    await memoryTool.execute({ action: 'write', scope: 'global', name: 'API port 9090', description: 'The API moved to 9090', content: 'API on 9090 since December.', save_anyway: true }, ctx);
    const res = await memoryTool.execute({ action: 'update', scope: 'global', name: 'API port', superseded_by: 'API port 9090' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('superseded by "API port 9090"');
    const text = await fs.readFile(nodePath.join(dir, 'api-port.md'), 'utf8');
    expect(text).toContain('superseded_by: API port 9090');
    const index = await store.indexForPrompt();
    expect(index).toContain('[API port 9090]');
    expect(index).not.toContain('[API port]');
    expect((await store.search('api port')).map((h) => h.name)).toEqual(['API port 9090']);
    const old = await memoryTool.execute({ action: 'search', scope: 'global', query: 'api port', include_old: true }, ctx);
    expect(old.content).toContain('API port (project) [old]');
    const list = await memoryTool.execute({ action: 'list' }, ctx);
    expect(list.content).not.toContain('- [global] API port (');
    expect(list.content).toContain('1 old memory not shown');
    // An unknown target is refused; '' makes it current again.
    expect((await memoryTool.execute({ action: 'update', scope: 'global', name: 'API port', superseded_by: 'Nope' }, ctx)).isError).toBe(true);
    await memoryTool.execute({ action: 'update', scope: 'global', name: 'API port', superseded_by: '' }, ctx);
    expect(await store.indexForPrompt()).toContain('[API port]');
  });

  it('valid_until: shown with its date while valid, left out after it', async () => {
    const { store } = await globalStore();
    const ctx = await toolCtx(store);
    await memoryTool.execute({ action: 'write', scope: 'global', name: 'Freeze', description: 'Release freeze', content: 'No deploys.', valid_until: '2999-01-31' }, ctx);
    await store.write('global', { name: 'Old freeze', description: 'Last year', content: 'No deploys then.', validUntil: '2020-01-01T00:00:00Z' });
    const index = await store.indexForPrompt();
    expect(index).toContain('- [Freeze](freeze.md) (project, until 2999-01-31) — Release freeze');
    expect(index).not.toContain('Old freeze');
    expect((await store.search('deploys')).map((h) => h.name)).toEqual(['Freeze']);
    expect((await store.search('deploys', { includeOld: true })).map((h) => h.name).sort()).toEqual(['Freeze', 'Old freeze']);
    // An update keeps valid_until unless it changes it; a bad date is refused.
    await memoryTool.execute({ action: 'update', scope: 'global', name: 'Freeze', append: 'Not even hotfixes.' }, ctx);
    expect((await store.read('global', 'Freeze'))!.validUntil).toBe('2999-01-31T23:59:59.999Z');
    expect((await memoryTool.execute({ action: 'update', scope: 'global', name: 'Freeze', valid_until: 'soon' }, ctx)).isError).toBe(true);
  });

  it('warns about a near-duplicate instead of saving it', async () => {
    const { store } = await globalStore();
    const ctx = await toolCtx(store);
    await memoryTool.execute({ action: 'write', scope: 'global', name: 'Preferred indentation', description: 'User prefers tabs for indentation', content: 'Tabs.' }, ctx);
    await memoryTool.execute({ action: 'write', scope: 'global', name: 'Coffee', description: 'Flat white, no sugar', content: 'Flat white.' }, ctx);
    const dup = await memoryTool.execute({ action: 'write', scope: 'global', name: 'Indentation preference', description: 'The user prefers tabs for indentation', content: 'Use tabs.' }, ctx);
    expect(dup.isError).toBe(true);
    expect(dup.content).toContain('Not saved: a similar memory exists');
    expect(dup.content).toContain('Preferred indentation');
    expect(dup.content).not.toContain('Coffee');
    expect((await store.list()).length).toBe(2);
    // A different fact is saved; save_anyway saves the near-duplicate; rewriting the same name never warns.
    expect((await memoryTool.execute({ action: 'write', scope: 'global', name: 'Line endings', description: 'Unix line endings everywhere', content: 'LF.' }, ctx)).isError).toBeFalsy();
    expect((await memoryTool.execute({ action: 'write', scope: 'global', name: 'Indentation preference', description: 'The user prefers tabs for indentation', content: 'Use tabs.', save_anyway: true }, ctx)).isError).toBeFalsy();
    expect((await memoryTool.execute({ action: 'write', scope: 'global', name: 'Preferred indentation', description: 'User prefers tabs for indentation', content: 'Tabs!' }, ctx)).isError).toBeFalsy();
  });

  it('old files and sync hashes stay as they were', async () => {
    const { dir, store } = await globalStore();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(nodePath.join(dir, 'hand.md'), '---\nname: Hand\ndescription: by hand\ntype: user\n---\n\nBody.\n');
    const [entry] = await store.list();
    expect(entry).toEqual({ scope: 'global', name: 'Hand', description: 'by hand', type: 'user', file: 'hand.md' });
    await store.write('global', { name: 'Plain', description: 'd', content: 'c' });
    expect(await fs.readFile(nodePath.join(dir, 'plain.md'), 'utf8')).not.toMatch(/valid_until|superseded_by/);
    const base = { name: 'N', description: 'd', type: 'user' as const, content: 'c' };
    expect(memoryHash({ ...base, validUntil: undefined })).toBe(memoryHash(base));
    expect(memoryHash({ ...base, supersededBy: 'M' })).not.toBe(memoryHash(base));
  });
});

describe('past-session recall (MEM-02)', () => {
  async function sessionWith(store: SessionStore, cwd: string, texts: string[]) {
    const h = await store.create({ cwd, envId: 'local', model: 'm', title: `About ${texts[0]!.slice(0, 20)}` });
    for (const t of texts) await h.appendMessage({ role: 'user', content: t });
    await h.appendMessage({ role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"npm run quokka-build"}' } }] });
    await h.appendMessage({ role: 'tool', tool_call_id: 'c1', name: 'bash', content: 'SECRET-TOOL-OUTPUT wombat' });
    await h.flush();
    return h;
  }

  it('chunks user and assistant text and tool calls, never tool output', () => {
    const raw = [
      JSON.stringify({ type: 'meta', v: 1, meta: { id: 's', title: 'T', cwd: '/w', envId: 'e', model: 'm', createdAt: 1, updatedAt: 1, usage: {}, messageCount: 0 } }),
      JSON.stringify({ type: 'message', ts: 5, message: { role: 'user', content: 'hello there' } }),
      JSON.stringify({ type: 'message', ts: 6, message: { role: 'user', content: 'summary', meta: { synthetic: 'summary' } } }),
      JSON.stringify({ type: 'message', ts: 7, message: { role: 'tool', tool_call_id: 'x', content: 'tool out' } }),
      JSON.stringify({ type: 'compaction', ts: 8, messages: [{ role: 'user', content: 'should not repeat' }] }),
      '{"type":"message","ts":9,"message":{"role":"user","content":"half writ',
    ].join('\n');
    const { meta, chunks, lines } = sessionChunks(raw);
    expect(meta?.title).toBe('T');
    expect(chunks.map((c) => c.text)).toEqual(['hello there']);
    expect(lines).toBe(5);
  });

  it('finds a phrase from a compacted part, only in included sessions, and forgets deleted ones', async () => {
    const dir = await tmpDir('mp-recall-');
    const store = new SessionStore(dir);
    const a = await sessionWith(store, '/proj', ['We decided to use PostgreSQL for the ledger service']);
    // Compaction replaces the transcript, but the file keeps the original message.
    await a.appendCompaction([{ role: 'user', content: '[summary]', meta: { synthetic: 'summary' } }]);
    await a.flush();
    expect((await store.load(a.id)).messages.map((m) => (m as { content: string }).content)).toEqual(['[summary]']);
    const b = await sessionWith(store, '/other', ['PostgreSQL is banned in the other project']);
    const recall = new FileSessionRecall({ dir });
    const scoped: SessionRecall = recall.scoped((m) => m.cwd === '/proj');
    const hits = await scoped.search('postgresql ledger', { limit: 5 });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: a.id, role: 'user' });
    expect(hits[0]!.snippet).toContain('PostgreSQL for the ledger');
    expect((await recall.search('postgresql', { limit: 5 })).map((h) => h.sessionId).sort()).toEqual([a.id, b.id].sort());
    // Tool calls are searchable, tool output is not.
    expect((await scoped.search('quokka', { limit: 5 }))[0]!.snippet).toContain('[called bash(');
    expect(await recall.search('wombat', { limit: 5 })).toEqual([]);
    // Appends are picked up; deleted sessions drop out.
    await a.appendMessage({ role: 'assistant', content: 'Also the ledger uses pgbouncer.' });
    await a.flush();
    expect((await scoped.search('pgbouncer', { limit: 5 })).map((h) => h.sessionId)).toEqual([a.id]);
    await store.delete(a.id);
    expect(await recall.search('postgresql', { limit: 5 })).toHaveLength(1);
    expect(await scoped.search('pgbouncer', { limit: 5 })).toEqual([]);
  });

  it('the memory tool recalls through the host, also in incognito', async () => {
    const { store } = await globalStore();
    const calls: string[] = [];
    const sessionRecall: SessionRecall = {
      search: async (q) => {
        calls.push(q);
        return [{ sessionId: 'ses_1', title: 'Ledger', date: '2026-11-30T10:00:00.000Z', role: 'user', snippet: 'use PostgreSQL', score: 1, link: '/agents/sessions/ses_1' }];
      },
    };
    const ctx = await toolCtx(store, { sessionRecall, incognito: true });
    const res = await memoryTool.execute({ action: 'recall', query: 'database choice' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('2026-11-30 10:00 user in "Ledger" (session ses_1, /agents/sessions/ses_1)');
    expect(calls).toEqual(['database choice']);
    expect((memoryTool.risk as (a: unknown) => string)({ action: 'recall' })).toBe('read');
    const none = await memoryTool.execute({ action: 'recall', query: 'x' }, await toolCtx(store));
    expect(none).toMatchObject({ isError: true, content: 'Recall of past sessions is not available in this session.' });
  });
});

describe('optional embeddings (MEM-03 step 2)', () => {
  /** A fake model: each text becomes a vector of the concepts it mentions; "database" and "postgresql" are one concept. */
  const CONCEPTS = [['database', 'postgresql', 'postgres', 'sql'], ['coffee', 'espresso'], ['deploy', 'release']];
  const fake = (calls: string[][] = []): Embedder => ({
    id: 'fake-embed',
    embed: async (texts) => {
      calls.push(texts);
      return texts.map((t) => [...CONCEPTS.map((words): number => (words.some((w) => t.toLowerCase().includes(w)) ? 1 : 0)), 0.01]);
    },
  });

  async function fixture(embeddings?: { embedder: Embedder }) {
    const dir = nodePath.join(await tmpDir(), 'memory');
    const store = new MemoryStore({ global: { fs: localFs, dir }, ...(embeddings ? { embeddings } : {}) });
    await store.write('global', { name: 'Ledger storage', description: 'Ledger rows live in PostgreSQL', content: 'Use PostgreSQL 16.' });
    await store.write('global', { name: 'Coffee order', description: 'Flat white', content: 'Espresso based.' });
    await store.write('global', { name: 'Release days', description: 'Never on Fridays', content: 'Deploy Monday to Thursday.' });
    return store;
  }

  it('a synonym is found only with embeddings on', async () => {
    expect(await (await fixture()).search('which database')).toEqual([]);
    const calls: string[][] = [];
    const store = await fixture({ embedder: fake(calls) });
    const hits = await store.search('which database');
    expect(hits.map((h) => h.name)).toEqual(['Ledger storage']);
    // Keyword hits still lead, and the vectors are cached: a second search embeds only the new query.
    expect((await store.search('flat white coffee'))[0]!.name).toBe('Coffee order');
    expect(calls.at(-1)).toEqual(['flat white coffee']);
  });

  it('falls back to keywords when the model fails', async () => {
    const broken: Embedder = { id: 'broken', embed: async () => { throw new Error('not loaded'); } };
    const store = await fixture({ embedder: broken });
    expect((await store.search('postgresql')).map((h) => h.name)).toEqual(['Ledger storage']);
    expect(await store.search('which database')).toEqual([]);
  });

  it('the HTTP embedder speaks the OpenAI embeddings API', async () => {
    const seen: unknown[] = [];
    const embedder = createHttpEmbedder({
      baseUrl: 'http://x/v1/',
      model: 'e5',
      batch: 2,
      fetch: (async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { input: string[] };
        seen.push([url, body]);
        return new Response(JSON.stringify({ data: body.input.map((t, index) => ({ index, embedding: [t.length] })).reverse() }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await embedder.embed(['a', 'bb', 'ccc'])).toEqual([[1], [2], [3]]);
    expect(seen).toEqual([['http://x/v1/embeddings', { model: 'e5', input: ['a', 'bb'] }], ['http://x/v1/embeddings', { model: 'e5', input: ['ccc'] }]]);
  });
});
