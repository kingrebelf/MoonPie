import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentMemoryItem, AgentMemoryList, AgentMemorySearchResult } from '@moonpie/shared';
import { ownerMemoryDir } from '../../src/agents/memory-routes.js';
import { startAgentServer, startFakeLlm, type AgentServer, type FakeLlm } from './helpers.js';

describe('per-owner agent memory API', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let keyId: string;
  let other: string;
  let noScope: string;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url });
    const created = server.createKey({ name: 'mem' });
    key = created.key;
    keyId = created.api_key.id;
    other = server.createKey({ name: 'other' }).key;
    noScope = server.createKey({ name: 'llm only', scopes: ['llm'] }).key;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const one = (name: string) => `/api/agents/memory/item?name=${encodeURIComponent(name)}`;
  const put = (name: string, body: Record<string, unknown>, as = key) => server.call('/api/agents/memory/item', { key: as, method: 'PUT', body: { name, ...body } });

  it('needs the agents scope', async () => {
    expect((await server.call('/api/agents/memory', { key: noScope })).status).toBe(403);
    expect((await server.call('/api/agents/memory')).status).toBe(401);
  });

  it('creates, lists, reads, searches and deletes the caller’s memories', async () => {
    expect(((await server.call('/api/agents/memory', { key })).json as AgentMemoryList).items).toEqual([]);
    const res = await put('Build & test', { description: 'How to build', type: 'project', content: 'npm run build, then npm test' });
    expect(res.status, res.text).toBe(200);
    const created = res.json as AgentMemoryItem;
    expect(created).toMatchObject({ name: 'Build & test', file: 'build-test.md', type: 'project', content: 'npm run build, then npm test' });
    expect(created.hash).toMatch(/^[0-9a-f]{32}$/);
    // On disk, in the folder the owner's sessions use.
    const file = join(ownerMemoryDir(server.home, `key:${keyId}`), 'build-test.md');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('name: Build & test');

    await put('Editor', { description: 'User likes vim', type: 'user', content: 'vim keys', updated: '2026-01-02T03:04:05.000Z' });
    const list = (await server.call('/api/agents/memory', { key })).json as AgentMemoryList;
    expect(list.items.map((i) => i.name)).toEqual(['Build & test', 'Editor']);
    expect(list.items[0]!.content).toBeUndefined();
    expect(list.items[1]!.updated).toBe('2026-01-02T03:04:05.000Z');
    const full = (await server.call('/api/agents/memory?content=1', { key })).json as AgentMemoryList;
    expect(full.items[1]!.content).toBe('vim keys');

    expect(((await server.call(one('editor'), { key })).json as AgentMemoryItem).content).toBe('vim keys');
    const search = (await server.call('/api/agents/memory?q=how%20to%20build', { key })).json as AgentMemorySearchResult;
    expect(search.hits.map((h) => h.name)).toEqual(['Build & test']);

    // Another key sees none of it.
    expect(((await server.call('/api/agents/memory', { key: other })).json as AgentMemoryList).items).toEqual([]);
    expect((await server.call(one('Editor'), { key: other })).status).toBe(404);
    expect((await server.call(one('Editor'), { key: other, method: 'DELETE' })).status).toBe(404);

    expect((await server.call(one('Editor'), { key, method: 'DELETE' })).json).toEqual({ deleted: true });
    expect((await server.call(one('Editor'), { key })).status).toBe(404);
  });

  it('keeps valid_until and superseded_by (MEM-04): absent keeps them, empty clears them', async () => {
    const first = (await put('Port', { description: 'API port', content: '8080', valid_until: '2999-01-31', superseded_by: 'Port 9090' })).json as AgentMemoryItem;
    expect(first).toMatchObject({ valid_until: '2999-01-31T23:59:59.999Z', superseded_by: 'Port 9090' });
    const kept = (await put('Port', { description: 'API port', content: '8080 (edited)' })).json as AgentMemoryItem;
    expect(kept).toMatchObject({ valid_until: '2999-01-31T23:59:59.999Z', superseded_by: 'Port 9090' });
    expect(kept.hash).not.toBe(((await put('Port', { description: 'API port', content: '8080 (edited)', superseded_by: '' })).json as AgentMemoryItem).hash);
    const cleared = (await put('Port', { description: 'API port', content: '8080 (edited)', valid_until: '' })).json as AgentMemoryItem;
    expect(cleared.valid_until).toBeUndefined();
    expect(cleared.superseded_by).toBeUndefined();
    expect((await put('Port', { content: 'x', valid_until: 'soon' })).status).toBe(400);
    expect((await server.call(one('Port'), { key, method: 'DELETE' })).status).toBe(200);
  });

  it('replaces in place and validates input', async () => {
    await put('Notes', { content: 'one' });
    const again = (await put('notes', { content: 'two', type: 'feedback' })).json as AgentMemoryItem;
    expect(again).toMatchObject({ name: 'Notes', content: 'two', type: 'feedback' });
    expect((await put('Notes', { content: 'x', type: 'bogus' })).status).toBe(400);
    expect((await put('Notes', {})).status).toBe(400);
    expect((await put('Notes', { content: 'x', updated: '2999-01-01T00:00:00Z' })).status).toBe(400);
    expect((await put('x'.repeat(200), { content: 'x' })).status).toBe(400);
    expect((await put('bad\u0001name', { content: 'x' })).status).toBe(400);
    expect((await server.call('/api/agents/memory/item', { key })).status).toBe(400);
    // Long names (up to 120 characters) work: the name is never a path part.
    const long = 'Ünïcödé '.repeat(14).trim();
    expect((await put(long, { content: 'long' })).status).toBe(200);
    expect(((await server.call(one(long), { key })).json as AgentMemoryItem).content).toBe('long');
    // A name made of path tricks stays inside the owner's folder.
    const sneaky = (await put('../../secrets', { content: 'x' })).json as AgentMemoryItem;
    expect(sneaky.file).toBe('secrets.md');
  });
});
