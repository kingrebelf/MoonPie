import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { searchTerms, snippetFor } from '../src/memory/search.js';
import { MemoryStore, memorySlug } from '../src/memory/store.js';
import { memoryHash, syncMemories, type MemorySnapshot, type MemorySyncSide } from '../src/memory/sync.js';
import { memoryTool } from '../src/tools/index.js';
import { localFs } from '../src/util/fsx.js';
import { makeCtx } from './helpers/ctx.js';
import { tmpDir } from './helpers/tmp.js';

async function globalStore(maxIndexChars?: number) {
  const dir = nodePath.join(await tmpDir(), 'memory');
  return new MemoryStore({ global: { fs: localFs, dir }, ...(maxIndexChars ? { maxIndexChars } : {}) });
}

describe('memory search', () => {
  it('splits queries into useful words', () => {
    expect(searchTerms('How do I run the Tests?')).toEqual(['run', 'tests']);
    expect(searchTerms('the')).toEqual(['the']);
    expect(searchTerms('Ünïcödé x')).toEqual(['unicode']);
    expect(searchTerms('   ')).toEqual([]);
  });

  it('ranks name over description over body and returns snippets', async () => {
    const store = await globalStore();
    await store.write('global', { name: 'Deploy steps', description: 'Release checklist', type: 'reference', content: 'Tag, push, then wait for CI.' });
    await store.write('global', { name: 'Style', description: 'How to deploy docs is elsewhere', type: 'user', content: 'Tabs.' });
    await store.write('global', { name: 'Misc', description: 'Odds and ends', type: 'project', content: 'Long text. '.repeat(30) + 'Never deploy on Fridays.' });
    await store.write('global', { name: 'Unrelated', description: 'Nothing here', content: 'Coffee.' });
    const hits = await store.search('deploy');
    expect(hits.map((h) => h.name)).toEqual(['Deploy steps', 'Style', 'Misc']);
    expect(hits[0]!.matched).toEqual(['deploy']);
    expect(hits[2]!.snippet).toContain('Never deploy on Fridays.');
    expect(hits[2]!.snippet.startsWith('…')).toBe(true);
    expect(await store.search('')).toEqual([]);
    expect(await store.search('zebra')).toEqual([]);
  });

  it('prefers memories with every word and the exact phrase', async () => {
    const store = await globalStore();
    await store.write('global', { name: 'Build', description: 'build only', content: 'npm run build' });
    await store.write('global', { name: 'Test', description: 'test only', content: 'npm test' });
    await store.write('global', { name: 'Build and test', description: 'both', content: 'build then test' });
    const hits = await store.search('build test', { limit: 2 });
    expect(hits).toHaveLength(2);
    expect(hits[0]!.name).toBe('Build and test');
    expect(hits[0]!.matched).toEqual(['build', 'test']);
  });

  it('snippetFor clips around the first match', () => {
    expect(snippetFor('alpha beta gamma', ['gamma'])).toBe('alpha beta gamma');
    expect(snippetFor('nothing', ['zzz'])).toBe('');
    expect(snippetFor('x '.repeat(200) + 'needle' + ' y'.repeat(200), ['needle'], 40).length).toBeLessThanOrEqual(42);
  });

  it('the memory tool searches, works in incognito and asks for a query', async () => {
    const store = await globalStore();
    await store.write('global', { name: 'Ports', description: 'Which ports the dev server uses', content: 'Web on 5173, API on 8080.' });
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const ctx = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, memory: store, incognito: true } });
    const res = await memoryTool.execute({ action: 'search', query: 'which port is the API on' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('[global] Ports (project)');
    expect(res.content).toContain('API on 8080');
    expect((await memoryTool.execute({ action: 'search', query: 'kangaroo' }, ctx)).content).toBe('No memory matches "kangaroo".');
    expect((await memoryTool.execute({ action: 'search' }, ctx)).isError).toBe(true);
    const risk = memoryTool.risk as (a: unknown) => string;
    expect(risk({ action: 'search', query: 'x' })).toBe('read');
  });
});

describe('ranked memory index', () => {
  it('keeps a small index as it is', async () => {
    const store = await globalStore();
    await store.write('global', { name: 'A', description: 'first', content: 'x' });
    expect(await store.indexForPrompt('anything')).toBe('### Global memory (all projects)\n- [A](a.md) (project) — first');
  });

  it('puts relevant, feedback and recent memories first when the index is too large', async () => {
    const store = await globalStore(700);
    for (let i = 0; i < 30; i++) {
      await store.write('global', { name: `Reference ${i}`, description: 'A fairly long description to take up some space in the index', type: 'reference', content: 'filler', updated: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() });
    }
    await store.write('global', { name: 'Kubernetes cluster', description: 'Where the cluster config lives', type: 'reference', content: 'kubectl', updated: '2020-01-01T00:00:00.000Z' });
    await store.write('global', { name: 'Be brief', description: 'User wants short answers', type: 'feedback', content: 'Short.', updated: '2020-01-01T00:00:00.000Z' });
    const index = await store.indexForPrompt('help me with the kubernetes cluster');
    expect(index.length).toBeLessThan(900);
    const lines = index.split('\n');
    expect(lines[1]).toContain('[Kubernetes cluster]');
    expect(lines[1]).toContain('[relevant]');
    expect(lines[2]).toContain('[Be brief]');
    // The newest reference memories come before older ones.
    expect(index.indexOf('Reference 29')).toBeGreaterThan(-1);
    expect(index).not.toContain('[Reference 0]');
    expect(lines.at(-1)).toMatch(/index truncated: \d+ more memories not shown .*"search"/);
  });
});

/** An in-memory sync side that records what was done to it. */
function side(label: string, items: MemorySnapshot[]): MemorySyncSide & { items: Map<string, MemorySnapshot>; ops: string[] } {
  const map = new Map(items.map((m) => [memorySlug(m.name), m]));
  const ops: string[] = [];
  return {
    label,
    items: map,
    ops,
    list: async () => [...map.values()],
    put: async (m) => {
      ops.push(`put ${m.name}`);
      map.set(memorySlug(m.name), { ...m });
    },
    remove: async (name) => {
      ops.push(`remove ${name}`);
      map.delete(memorySlug(name));
    },
  };
}

const mem = (name: string, content: string, updated: string, extra: Partial<MemorySnapshot> = {}): MemorySnapshot => ({ name, description: `${name} description`, type: 'user', content, updated, ...extra });
const T1 = '2026-11-01T10:00:00.000Z';
const T2 = '2026-11-02T10:00:00.000Z';

describe('memory sync', () => {
  it('copies both ways on the first sync and records a base', async () => {
    const local = side('this computer', [mem('Tabs', 'tabs', T1), mem('Same', 'same', T1)]);
    const remote = side('server', [mem('Ports', '8080', T1), mem('Same', 'same', T2)]);
    const { base, report } = await syncMemories(local, remote, {});
    expect(report).toMatchObject({ pushed: ['Tabs'], pulled: ['Ports'], unchanged: 1, conflicts: [] });
    expect([...local.items.keys()].sort()).toEqual(['ports', 'same', 'tabs']);
    expect([...remote.items.keys()].sort()).toEqual(['ports', 'same', 'tabs']);
    expect(Object.keys(base).sort()).toEqual(['ports', 'same', 'tabs']);
    expect(base.tabs).toBe(memoryHash(mem('Tabs', 'tabs', T1)));
    // Nothing changed: a second sync does nothing.
    local.ops.length = 0;
    remote.ops.length = 0;
    const again = await syncMemories(local, remote, base);
    expect(again.report).toMatchObject({ pushed: [], pulled: [], unchanged: 3 });
    expect([...local.ops, ...remote.ops]).toEqual([]);
  });

  it('copies one-sided edits and deletions', async () => {
    const a = mem('A', 'one', T1);
    const b = mem('B', 'two', T1);
    const c = mem('C', 'three', T1);
    const base = { a: memoryHash(a), b: memoryHash(b), c: memoryHash(c) };
    const local = side('this computer', [{ ...a, content: 'one, edited', updated: T2 }, b]);
    const remote = side('server', [a, { ...c, content: 'three, edited', updated: T2 }]);
    const { base: next, report } = await syncMemories(local, remote, base);
    expect(report.pushed).toEqual(['A']);
    // B was deleted on the server and not edited here: deleted here too.
    expect(report.deletedLocal).toEqual(['B']);
    // C was deleted here but edited on the server: the edit wins.
    expect(report.pulled).toEqual(['C']);
    expect(remote.items.get('a')!.content).toBe('one, edited');
    expect(local.items.has('b')).toBe(false);
    expect(local.items.get('c')!.content).toBe('three, edited');
    expect(Object.keys(next).sort()).toEqual(['a', 'c']);
  });

  it('deletes on the server what was deleted here', async () => {
    const a = mem('A', 'one', T1);
    const local = side('this computer', []);
    const remote = side('server', [a]);
    const { report, base } = await syncMemories(local, remote, { a: memoryHash(a) });
    expect(report.deletedRemote).toEqual(['A']);
    expect(remote.items.size).toBe(0);
    expect(base).toEqual({});
  });

  it('keeps both versions on a conflict, the newest under the name', async () => {
    const a = mem('Style', 'base', T1);
    const local = side('this computer', [{ ...a, content: 'local edit', updated: '2026-11-03T00:00:00.000Z' }]);
    const remote = side('server', [{ ...a, content: 'server edit', updated: '2026-11-04T00:00:00.000Z' }]);
    const { report, base } = await syncMemories(local, remote, { style: memoryHash(a) });
    expect(report.conflicts).toEqual([{ name: 'Style', winner: 'remote', copy: 'Style (conflict, this computer 2026-11-03)' }]);
    for (const s of [local, remote]) {
      expect(s.items.get('style')!.content).toBe('server edit');
      expect(s.items.get(memorySlug('Style (conflict, this computer 2026-11-03)'))!.content).toBe('local edit');
    }
    expect(Object.keys(base)).toHaveLength(2);
    // The next sync is quiet.
    const again = await syncMemories(local, remote, base);
    expect(again.report).toMatchObject({ pushed: [], pulled: [], conflicts: [], unchanged: 2 });
  });

  it('treats a first-sync difference as a conflict and never loses a version', async () => {
    const local = side('this computer', [mem('Notes', 'mine', T2)]);
    const remote = side('server', [mem('Notes', 'theirs', T1)]);
    const { report } = await syncMemories(local, remote, {});
    expect(report.conflicts[0]).toMatchObject({ winner: 'local', copy: 'Notes (conflict, server 2026-11-01)' });
    expect(remote.items.get('notes')!.content).toBe('mine');
    expect(local.items.get(memorySlug('Notes (conflict, server 2026-11-01)'))!.content).toBe('theirs');
  });

  it('names conflict copies of long names apart from the original (slugs are cut at 60 characters)', async () => {
    const long = 'A very long memory name about the deployment checklist for the staging cluster';
    expect(memorySlug(long).length).toBe(60);
    const a = mem(long, 'base', T1);
    const local = side('this computer', [{ ...a, content: 'local edit', updated: '2026-11-03T00:00:00.000Z' }]);
    const remote = side('server', [{ ...a, content: 'server edit', updated: '2026-11-04T00:00:00.000Z' }]);
    const { report } = await syncMemories(local, remote, { [memorySlug(long)]: memoryHash(a) });
    const copy = report.conflicts[0]!.copy;
    expect(copy).toMatch(/… \(conflict, this computer 2026-11-03\)$/);
    expect(copy.length).toBeLessThanOrEqual(120);
    expect(memorySlug(copy)).not.toBe(memorySlug(long));
    for (const s of [local, remote]) {
      expect(s.items.get(memorySlug(long))!.content).toBe('server edit');
      expect(s.items.get(memorySlug(copy))!.content).toBe('local edit');
    }
  });

  it('carries on past a memory the other side refuses and retries it next time', async () => {
    const a = mem('A', 'one', T1);
    const local = side('this computer', [mem('Too big', 'x', T1), mem('Fine', 'ok', T1)]);
    const remote = side('server', [a]);
    const put = remote.put;
    remote.put = async (m) => {
      if (m.name === 'Too big') throw new Error('invalid memory: description too long');
      await put(m);
    };
    const remove = local.remove;
    local.remove = async () => {
      throw new Error('disk full');
    };
    const { report, base } = await syncMemories(local, remote, {});
    expect(report.pushed).toEqual(['Fine']);
    expect(report.failed).toEqual([{ name: 'Too big', error: 'invalid memory: description too long' }]);
    expect(base['too-big']).toBeUndefined();
    // A failed deletion keeps its base, so the next sync tries again.
    local.items.set('b', mem('B', 'two', T1));
    const again = await syncMemories(local, remote, { ...base, b: memoryHash(mem('B', 'two', T1)) });
    expect(again.report.failed.map((f) => f.name)).toEqual(['B', 'Too big']);
    expect(again.base.b).toBe(memoryHash(mem('B', 'two', T1)));
    local.remove = remove;
  });

  it('works against two real stores and keeps timestamps', async () => {
    const here = await globalStore();
    const there = await globalStore();
    await here.write('global', { name: 'Editor', description: 'Uses vim', type: 'user', content: 'vim', updated: T1 });
    const asSide = (store: MemoryStore, label: string): MemorySyncSide => ({
      label,
      list: async () => (await store.records('global')).map((r) => ({ name: r.name, description: r.description, type: r.type, content: r.content, ...(r.updated ? { updated: r.updated } : {}) })),
      put: async (m) => void (await store.write('global', m)),
      remove: async (name) => void (await store.delete('global', name)),
    });
    await syncMemories(asSide(here, 'this computer'), asSide(there, 'server'), {});
    expect(await there.read('global', 'Editor')).toMatchObject({ content: 'vim', updated: T1, type: 'user' });
  });
});
