import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newIncognitoSessionId } from '@moonpie/shared';
import { sessionCookieOf } from '../helpers.js';
import { StubDatasetTools, multipart } from './dataset-tools-stub.js';
import { png, startGenServer, type GenServer } from './helpers.js';

/**
 * The Dataset Library's routes on a real server (docs/TRAINING.md#dataset-library): datasets made by hand, tags,
 * hand edits with versions, split / dedupe / filter, text exports, chats as rows, image datasets (upload, edits in
 * bulk, checks, buckets, captioning with a stubbed vision model, masks, render export), ownership and incognito. The
 * dataset tool (`workers/train/dataset_tools.py`) is played by StubDatasetTools; the Hub and downloads are in
 * dataset-library-hub.test.ts.
 */

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('dataset library (server)', () => {
  let server: GenServer;
  let tools: StubDatasetTools;
  let alice: string;
  let bob: string;
  let admin: string;

  beforeAll(async () => {
    server = await startGenServer({
      models: {},
      llm: { llm: [{ id: 'eyes', type: 'external', url: 'http://127.0.0.1:9', slots: 2, upstream_model: 'fake-vision', vision: true }, { id: 'blind', type: 'external', url: 'http://127.0.0.1:9', slots: 1, upstream_model: 'fake' }] },
    });
    tools = new StubDatasetTools();
    server.generators.training!.library.tools = tools;
    alice = server.createKey({ name: 'alice', scopes: ['training', 'llm'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['training'] }).key;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
  });

  const ok = async (path: string, options: Parameters<GenServer['call']>[1] = {}, status = 200): Promise<Any> => {
    const response = await server.call(path, { key: alice, ...options });
    expect(response.status, `${options.method ?? (options.body ? 'POST' : 'GET')} ${path}: ${response.text}`).toBe(status);
    return response.json as Any;
  };
  const create = (body: Any, key = alice): Promise<Any> => ok('/v1/training/datasets/new', { key, body }, 201);
  const rowsOf = async (id: string, key = alice): Promise<Any[]> => (await ok(`/v1/training/datasets/${id}/rows?limit=500`, { key })).rows.map(({ _usable, ...row }: Any) => row);
  const view = (id: string, key = alice): Promise<Any> => ok(`/v1/training/datasets/${id}`, { key });

  describe('text datasets', () => {
    let support: Any;

    it('makes datasets from templates and rows, with tags and a description', async () => {
      const templates = await ok('/v1/training/datasets/templates');
      expect(templates.templates.map((t: Any) => t.id)).toEqual(expect.arrayContaining(['chat-assistant', 'alpaca', 'image-lora']));
      support = await create({ name: 'Support', template: 'chat-assistant', tags: ['Support', 'FAQ', 'support'] });
      expect(support).toMatchObject({ name: 'Support', format: 'chat', rows: 1, state: 'ready', source: 'manual', origin: 'Chat assistant' });
      expect(support.library).toMatchObject({ modality: 'text', image_kind: null, tags: ['support', 'faq'], version: 1, parent_id: null, task: null, download: null });
      expect((await rowsOf(support.id))[0]!.messages).toHaveLength(3);
      const plain = await create({ name: 'Recipes', format: 'instruction', rows: [{ instruction: 'Boil an egg', output: 'Ten minutes.' }], tags: ['cooking'] });
      expect(plain).toMatchObject({ format: 'instruction', rows: 1 });
      expect((await server.call('/v1/training/datasets/new', { key: alice, body: { name: 'x', template: 'nope' } })).status).toBe(422);
      expect((await server.call('/v1/training/datasets/new', { key: alice, body: { name: '' } })).status).toBe(422);

      const tags = await ok('/v1/training/datasets/tags');
      expect(tags.tags).toEqual(expect.arrayContaining([{ tag: 'support', count: 1 }, { tag: 'cooking', count: 1 }]));
      const patched = await ok(`/v1/training/datasets/${plain.id}`, { method: 'PATCH', body: { tags: ['Cooking', 'Kitchen'], description: 'Egg timings for the breakfast bot' } });
      expect(patched.library).toMatchObject({ tags: ['cooking', 'kitchen'], description: 'Egg timings for the breakfast bot' });

      const ids = async (query: string): Promise<string[]> => (await ok(`/v1/training/datasets?${query}`)).datasets.map((d: Any) => d.id);
      expect(await ids('tag=kitchen')).toEqual([plain.id]);
      expect(await ids('tag=SUPPORT')).toEqual([support.id]);
      expect(await ids('q=breakfast')).toEqual([plain.id]);
      expect(await ids('modality=text')).toEqual(expect.arrayContaining([plain.id, support.id]));
      expect(await ids('modality=image')).toEqual([]);
    });

    it('parses pasted text without storing anything', async () => {
      const parsed = await ok('/v1/training/datasets/parse', { body: { text: 'Q: hi\nA: hello\n\nQ: bye\nA: see you', format: 'chat' } });
      expect(parsed).toMatchObject({ kind: 'qa', usable: 2 });
      expect(parsed.rows[1]).toEqual({ messages: [{ role: 'user', content: 'bye' }, { role: 'assistant', content: 'see you' }] });
    });

    it('edits rows by hand, refuses stale edits, snapshots, restores and drops versions', async () => {
      const ds = await create({ name: 'Edit me', format: 'prompt_answer', rows: [0, 1, 2].map((i) => ({ prompt: `p${i}`, answer: `a${i}` })) });
      const path = `/v1/training/datasets/${ds.id}/rows`;
      let after = await ok(path, { method: 'PATCH', body: { append: [{ prompt: 'p3', answer: 'a3' }], base_version: 1 } });
      expect(after.rows).toBe(4);
      after = await ok(path, { method: 'PATCH', body: { set: [{ index: 0, row: { prompt: 'P0', answer: 'A0' } }], delete: [1] } });
      expect(await rowsOf(ds.id)).toEqual([{ prompt: 'P0', answer: 'A0' }, { prompt: 'p2', answer: 'a2' }, { prompt: 'p3', answer: 'a3' }]);
      expect((await server.call(path, { key: alice, method: 'PATCH', body: { set: [{ index: 9, row: {} }] } })).status).toBe(422);

      // A snapshot first: the dataset moves to version 2; an editor that read version 1 is refused.
      after = await ok(path, { method: 'PATCH', body: { append: [{ prompt: 'p4', answer: 'a4' }], snapshot: true, base_version: 1 } });
      expect(after.rows).toBe(4);
      expect(after.library.version).toBe(2);
      const stale = await server.call(path, { key: alice, method: 'PATCH', body: { delete: [0], base_version: 1 } });
      expect(stale.status).toBe(409);
      expect(stale.json.error.message).toMatch(/version 2/);
      expect(await rowsOf(ds.id)).toHaveLength(4);

      let versions = await ok(`/v1/training/datasets/${ds.id}/versions`);
      expect(versions).toMatchObject({ current: 2, versions: [{ version: 1, rows: 3, auto: true, note: 'Before a hand edit' }] });
      // A snapshot by hand.
      const taken = await ok(`/v1/training/datasets/${ds.id}/versions`, { body: { note: 'four rows' } }, 201);
      expect(taken).toMatchObject({ version: 2, rows: 4, auto: false, note: 'four rows' });

      const restored = await ok(`/v1/training/datasets/${ds.id}/versions/1/restore`, { body: {} });
      expect(restored.rows).toBe(3);
      expect(restored.library.version).toBe(4);
      expect(await rowsOf(ds.id)).toEqual([{ prompt: 'P0', answer: 'A0' }, { prompt: 'p2', answer: 'a2' }, { prompt: 'p3', answer: 'a3' }]);
      versions = await ok(`/v1/training/datasets/${ds.id}/versions`);
      expect(versions.versions.map((v: Any) => [v.version, v.auto])).toEqual([[3, true], [2, false], [1, true]]);
      expect(versions.versions[0]).toMatchObject({ rows: 4, note: 'Before restoring version 1' });

      expect(await ok(`/v1/training/datasets/${ds.id}/versions/1`, { method: 'DELETE' })).toEqual({ deleted: true });
      expect((await server.call(`/v1/training/datasets/${ds.id}/versions/1`, { key: alice, method: 'DELETE' })).status).toBe(404);
      expect((await server.call(`/v1/training/datasets/${ds.id}/versions/1/restore`, { key: alice, body: {} })).status).toBe(404);
      expect((await ok(`/v1/training/datasets/${ds.id}/versions`)).versions.map((v: Any) => v.version)).toEqual([3, 2]);
    });

    it('splits into child datasets', async () => {
      const rows = Array.from({ length: 10 }, (_, i) => ({ text: `row ${i}` }));
      const ds = await create({ name: 'Ten', format: 'text', rows, tags: ['ten'] });
      const result = await ok(`/v1/training/datasets/${ds.id}/split`, { body: { train: 0.5, val: 0.5, test: 0, seed: 7 } });
      expect(result.datasets).toHaveLength(2);
      const byName = Object.fromEntries(result.datasets.map((d: Any) => [d.name, d]));
      expect(byName['Ten · train']).toMatchObject({ rows: 5, source: 'split', origin: 'Ten', format: 'text', library: { parent_id: ds.id, tags: ['ten'] } });
      expect(byName['Ten · val']).toMatchObject({ rows: 5, library: { parent_id: ds.id } });
      const train = (await rowsOf(byName['Ten · train'].id)).map((r) => r.text);
      const val = (await rowsOf(byName['Ten · val'].id)).map((r) => r.text);
      expect([...train, ...val].sort()).toEqual(rows.map((r) => r.text).sort());
      // The same seed splits the same way.
      const again = await ok(`/v1/training/datasets/${ds.id}/split`, { body: { train: 0.5, val: 0.5, test: 0, seed: 7 } });
      const trainAgain = again.datasets.find((d: Any) => d.name === 'Ten · train');
      expect((await rowsOf(trainAgain.id)).map((r) => r.text)).toEqual(train);
      expect((await server.call(`/v1/training/datasets/${ds.id}/split`, { key: alice, body: { train: 0, val: 0, test: 0 } })).status).toBe(422);
    });

    it('removes duplicates: counts on a dry run, snapshots before applying', async () => {
      const ds = await create({ name: 'Dupes', format: 'prompt_answer', rows: [{ prompt: 'Hi', answer: 'a' }, { prompt: ' hi ', answer: 'A' }, { prompt: 'x', answer: 'y' }, { prompt: 'x', answer: 'y' }] });
      expect(await ok(`/v1/training/datasets/${ds.id}/dedupe`, { body: { mode: 'exact', dry_run: true } })).toMatchObject({ removed: 1, kept: 3 });
      const dry = await ok(`/v1/training/datasets/${ds.id}/dedupe`, { body: { mode: 'normalized', dry_run: true } });
      expect(dry).toMatchObject({ removed: 2, kept: 2, dataset: { rows: 4, library: { version: 1 } } });
      const applied = await ok(`/v1/training/datasets/${ds.id}/dedupe`, { body: { mode: 'normalized' } });
      expect(applied).toMatchObject({ removed: 2, kept: 2, dataset: { rows: 2, library: { version: 2 } } });
      expect(await rowsOf(ds.id)).toEqual([{ prompt: 'Hi', answer: 'a' }, { prompt: 'x', answer: 'y' }]);
      expect((await ok(`/v1/training/datasets/${ds.id}/versions`)).versions).toMatchObject([{ version: 1, rows: 4, auto: true }]);
      // Nothing to remove: no new version.
      expect(await ok(`/v1/training/datasets/${ds.id}/dedupe`, { body: {} })).toMatchObject({ removed: 0, dataset: { library: { version: 2 } } });
    });

    it('filters rows by text, pattern and length, and never removes every row', async () => {
      const ds = await create({ name: 'Filter', format: 'text', rows: [{ text: 'the quick brown fox' }, { text: 'q1 lazy dog' }, { text: 'q2 fox again' }, { text: 'tiny' }] });
      const path = `/v1/training/datasets/${ds.id}/filter`;
      expect(await ok(path, { body: { contains: 'FOX', dry_run: true } })).toMatchObject({ removed: 2, kept: 2 });
      expect(await ok(path, { body: { regex: '^q\\d', dry_run: true } })).toMatchObject({ removed: 2, kept: 2 });
      expect(await ok(path, { body: { excludes: 'dog', min_chars: 5, dry_run: true } })).toMatchObject({ removed: 2, kept: 2 });
      expect((await server.call(path, { key: alice, body: { regex: '(' } })).status).toBe(422);
      // SEC-02: a pattern that backtracks for hours is stopped at its deadline (5 s) and the server keeps answering.
      const bait = await create({ name: 'Bait', format: 'text', rows: [{ text: `${'a'.repeat(40)}!` }, { text: 'b' }] });
      const slow = server.call(`/v1/training/datasets/${bait.id}/filter`, { key: alice, body: { regex: '^(a+)+$', dry_run: true } });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const asked = Date.now();
      expect((await server.call('/health')).status).toBe(200);
      expect(Date.now() - asked).toBeLessThan(1000);
      const refused = await slow;
      expect(refused.status).toBe(422);
      expect(refused.json.error.message).toMatch(/took too long/);
      const all = await server.call(path, { key: alice, body: { contains: 'nowhere' } });
      expect(all.status).toBe(422);
      expect(all.json.error.message).toMatch(/every row/);
      expect((await view(ds.id)).rows).toBe(4);
      const applied = await ok(path, { body: { min_chars: 5, contains: 'fox' } });
      expect(applied).toMatchObject({ removed: 2, kept: 2, dataset: { rows: 2, library: { version: 2 } } });
      expect((await rowsOf(ds.id)).map((r) => r.text)).toEqual(['the quick brown fox', 'q2 fox again']);
    });

    it('mixes and exports a dataset larger than memory buckets, row by row (SEC-18)', async () => {
      const ds = await create({ name: 'Big', format: 'text', rows: [{ text: 'seed row' }] });
      // About 75 MB of rows: the mix goes through two shuffle buckets, the export is streamed.
      const ROWS = 450_000;
      const pad = 'x'.repeat(150);
      const tail = await create({ name: 'Tail', format: 'text', rows: [{ text: `row ${ROWS} ${pad}` }] });
      const ALL = ROWS + 1;
      const file = join(server.home, 'outputs', 'train-data', ds.id, 'data.jsonl');
      const fd = openSync(file, 'w');
      for (let start = 0; start < ROWS; start += 10_000) {
        writeSync(fd, Array.from({ length: 10_000 }, (_, i) => `{"text":"row ${start + i} ${pad}"}\n`).join(''));
      }
      closeSync(fd);
      const mix = async (seed: number): Promise<Any> => ok('/v1/training/datasets/mix', { body: { sources: [ds.id, tail.id], name: `Big mix ${seed}`, seed } }, 201);
      const first = await mix(3);
      expect(first.rows).toBe(ALL);
      const mixDir = join(server.home, 'outputs', 'train-data', first.id);
      expect(readdirSync(mixDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      // Every row once, in another order.
      const seen = new Uint8Array(ALL);
      let order = 0;
      let moved = 0;
      for await (const line of createInterface({ input: createReadStream(join(mixDir, 'data.jsonl')), crlfDelay: Infinity })) {
        const n = Number(/row (\d+)/.exec(line)?.[1]);
        seen[n] = (seen[n] ?? 0) + 1;
        if (n !== order) moved += 1;
        order += 1;
      }
      expect(order).toBe(ALL);
      expect(seen.every((count) => count === 1)).toBe(true);
      expect(moved).toBeGreaterThan(ALL / 2);
      // The same seed makes the same mix.
      const again = await mix(3);
      const hash = (id: string): string => createHash('sha256').update(readFileSync(join(server.home, 'outputs', 'train-data', id, 'data.jsonl'))).digest('hex');
      expect(hash(again.id)).toBe(hash(first.id));
      // max_rows stops early.
      expect((await ok('/v1/training/datasets/mix', { body: { sources: [ds.id, tail.id], name: 'Some', seed: 3, max_rows: 1000 } }, 201)).rows).toBe(1000);
      const exported = await ok(`/v1/training/datasets/${first.id}/exports`, { body: { format: 'jsonl' } }, 201);
      expect(exported.bytes).toBeGreaterThan(64 * 1024 * 1024);
      const csv = await ok(`/v1/training/datasets/${first.id}/exports`, { body: { format: 'csv' } }, 201);
      expect(csv.bytes).toBeGreaterThan(64 * 1024 * 1024);
    }, 120_000);

    it('exports JSON lines, ShareGPT, Alpaca and CSV for download, and parquet / HF through the tool', async () => {
      const ds = await create({ name: 'Export me!', format: 'instruction', rows: [{ instruction: 'Add', input: '1, 2', output: '3' }, { instruction: 'Greet', output: 'Hello, "friend"' }, { instruction: 'no output' }] });
      const files: Any = {};
      for (const format of ['jsonl', 'sharegpt', 'alpaca', 'csv']) {
        files[format] = await ok(`/v1/training/datasets/${ds.id}/exports`, { body: { format } }, 201);
        expect(files[format]).toMatchObject({ format, state: 'ready', error: null });
        expect(files[format].file).toMatch(new RegExp(`^Export-me-v1-${format}-\\d{14}\\.(jsonl|csv)$`));
      }
      const listed = await ok(`/v1/training/datasets/${ds.id}/exports`);
      expect(listed.exports.map((e: Any) => e.file).sort()).toEqual(Object.values(files).map((f) => f.file).sort());

      const download = async (file: Any): Promise<{ text: string; headers: Any }> => {
        const response = await server.call(file.url, { key: alice });
        expect(response.status, response.text).toBe(200);
        return { text: response.text, headers: response.headers };
      };
      const jsonl = await download(files.jsonl);
      expect(jsonl.headers['content-disposition']).toBe(`attachment; filename="${files.jsonl.file}"`);
      expect(jsonl.headers['content-type']).toMatch(/ndjson/);
      // Unusable rows (no output) are left out.
      expect(jsonl.text.trim().split('\n').map((line) => JSON.parse(line))).toEqual([{ instruction: 'Add', input: '1, 2', output: '3' }, { instruction: 'Greet', output: 'Hello, "friend"' }]);
      const sharegpt = (await download(files.sharegpt)).text.trim().split('\n').map((line) => JSON.parse(line));
      expect(sharegpt[0]).toEqual({ conversations: [{ from: 'human', value: 'Add\n\n1, 2' }, { from: 'gpt', value: '3' }] });
      const alpaca = (await download(files.alpaca)).text.trim().split('\n').map((line) => JSON.parse(line));
      expect(alpaca[1]).toEqual({ instruction: 'Greet', input: '', output: 'Hello, "friend"' });
      const csv = await download(files.csv);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      expect(csv.text).toBe('instruction,input,output\nAdd,"1, 2",3\nGreet,,"Hello, ""friend"""\n');

      expect(await ok(files.csv.url, { method: 'DELETE' })).toEqual({ deleted: true });
      expect((await server.call(files.csv.url, { key: alice })).status).toBe(404);
      expect((await ok(`/v1/training/datasets/${ds.id}/exports`)).exports).toHaveLength(3);
      expect((await server.call(`/v1/training/datasets/${ds.id}/exports/..%2Fdata.jsonl`, { key: alice })).status).toBe(404);
      expect((await server.call(`/v1/training/datasets/${ds.id}/exports`, { key: alice, body: { format: 'diffusion' } })).status).toBe(422);

      tools.calls.length = 0;
      const parquet = await ok(`/v1/training/datasets/${ds.id}/exports`, { body: { format: 'parquet' } }, 201);
      expect(parquet.file).toMatch(/\.parquet$/);
      const hf = await ok(`/v1/training/datasets/${ds.id}/exports`, { body: { format: 'hf' } }, 201);
      expect(hf.file).toMatch(/\.zip$/);
      expect(tools.calls.map((call) => [call.command, call.spec.layout])).toEqual([['table', 'parquet'], ['table', 'hf']]);
      const parquetFile = await server.call(parquet.url, { key: alice });
      expect(parquetFile.headers['content-type']).toBe('application/vnd.apache.parquet');
      expect(parquetFile.raw.subarray(0, 4).toString()).toBe('PAR1');
      // The rows file handed to the tool is gone again.
      expect((await ok(`/v1/training/datasets/${ds.id}/exports`)).exports.map((e: Any) => e.file).some((name: string) => /tmp/.test(name))).toBe(false);
    });

    it('adds chats of the signed-in user as rows; a key without a user account cannot', async () => {
      const user = await server.app.ctx.users.create('chatter', 'chatter-password-1', 'operator');
      const login = await server.call('/api/auth/login', { body: { username: 'chatter', password: 'chatter-password-1' } });
      expect(login.status, login.text).toBe(200);
      const session = { cookie: sessionCookieOf(login), csrf: login.json.csrf as string };
      const conversation = {
        id: 'c_dataset', title: 'Pancakes', createdAt: 1_000, updatedAt: 2_000, system: 'You are a chef.',
        messages: [
          { id: 'm1', role: 'user', content: 'How do I make pancakes?', createdAt: 1_000 },
          { id: 'm2', role: 'assistant', content: 'Flour, eggs, milk; fry thin.', createdAt: 1_001 },
          { id: 'm3', role: 'user', content: 'And crêpes?', createdAt: 1_002 },
          { id: 'm4', role: 'assistant', content: [{ type: 'text', text: 'Thinner still.' }], createdAt: 1_003 },
        ],
      };
      expect((await server.call('/api/chat/conversations/c_dataset', { method: 'PUT', session, body: { conversation } })).status).toBe(200);
      const stored = server.app.ctx.db.get<{ user_id: string }>('SELECT user_id FROM chat_conversations WHERE id = ?', 'c_dataset');
      expect(stored?.user_id).toBe(user.id);

      const made = await server.call('/v1/training/datasets/new', { session, body: { name: 'From chats', format: 'chat' } });
      expect(made.status, made.text).toBe(201);
      const ds = made.json as Any;
      expect(ds.library.account).toBe(user.id);
      const added = await server.call(`/v1/training/datasets/${ds.id}/from-chats`, { session, body: { conversations: ['c_dataset'] } });
      expect(added.status, added.text).toBe(200);
      expect(added.json.rows).toBe(1);
      const last = await server.call(`/v1/training/datasets/${ds.id}/from-chats`, { session, body: { conversations: ['c_dataset'], include_system: false, last_turns: 1 } });
      expect(last.json.rows).toBe(2);
      const rows = (await server.call(`/v1/training/datasets/${ds.id}/rows`, { session })).json.rows as Any;
      expect(rows[0].messages).toEqual([
        { role: 'system', content: 'You are a chef.' },
        { role: 'user', content: 'How do I make pancakes?' },
        { role: 'assistant', content: 'Flour, eggs, milk; fry thin.' },
        { role: 'user', content: 'And crêpes?' },
        { role: 'assistant', content: 'Thinner still.' },
      ]);
      expect(rows[1].messages).toEqual([{ role: 'user', content: 'And crêpes?' }, { role: 'assistant', content: 'Thinner still.' }]);
      // Into an instruction dataset: the first exchange.
      const instruct = (await server.call('/v1/training/datasets/new', { session, body: { name: 'Chats as instructions', format: 'instruction' } })).json as Any;
      await server.call(`/v1/training/datasets/${instruct.id}/from-chats`, { session, body: { conversations: ['c_dataset'], include_system: false } });
      expect((await server.call(`/v1/training/datasets/${instruct.id}/rows`, { session })).json.rows[0]).toMatchObject({ instruction: 'How do I make pancakes?', output: 'Flour, eggs, milk; fry thin.' });

      const missing = await server.call(`/v1/training/datasets/${ds.id}/from-chats`, { session, body: { conversations: ['c_nope'] } });
      expect(missing.status).toBe(422);
      expect(missing.json.error.message).toMatch(/c_nope/);
      // SEC-21: chat history is the signed-in user's: an API key is refused, a key of that very account included.
      const mine = await create({ name: 'Key chats', format: 'chat' });
      const refused = await server.call(`/v1/training/datasets/${mine.id}/from-chats`, { key: alice, body: { conversations: ['c_dataset'] } });
      expect(refused.status).toBe(403);
      expect(refused.json.error.message).toMatch(/signed-in user/);
      const usersKey = server.app.ctx.keys.create({ name: 'user key', scopes: ['training'] } as never, user.id).key;
      const viaKey = await server.call(`/v1/training/datasets/${ds.id}/from-chats`, { key: usersKey, body: { conversations: ['c_dataset'] } });
      expect(viaKey.status).toBe(403);
      expect((await server.call(`/v1/training/datasets/${ds.id}`, { session })).json.rows).toBe(2);
      // The user's dataset is not alice's to see.
      expect((await server.call(`/v1/training/datasets/${ds.id}`, { key: alice })).status).toBe(404);
    });
  });

  describe('image datasets', () => {
    let pics: Any;
    const ids: Record<string, string> = {};
    const sizes: Record<string, [number, number]> = { 'a.png': [512, 512], 'b.png': [128, 128], 'c.png': [900, 300], 'd.png': [500, 500], 'e.png': [400, 400], 'f.png': [300, 300] };
    const files: Record<string, Buffer> = {};
    const images = async (query = ''): Promise<Any> => ok(`/v1/training/datasets/${pics.id}/images?limit=100${query}`);
    const image = async (name: string): Promise<Any> => (await images()).images.find((item: Any) => item.name === name);
    const bulk = (body: Any): Promise<Any> => ok(`/v1/training/datasets/${pics.id}/images/bulk`, { method: 'PATCH', body });

    it('takes uploads of pictures with captions beside them', async () => {
      pics = await create({ name: 'Pics', template: 'image-lora', tags: ['faces'] });
      expect(pics).toMatchObject({ rows: 0, format: 'text', library: { modality: 'image', image_kind: 'caption', images: 0 } });
      for (const [name, [w, h]] of Object.entries(sizes)) files[name] = png(w, h, 'opaque');
      tools.measure.set('a.png', { phash: '0f0f0f0f0f0f0f0f', sharpness: 150 });
      tools.measure.set('b.png', { phash: 'ffff0000ffff0000', sharpness: 150 });
      tools.measure.set('c.png', { phash: '00ff00ff00ff00ff', sharpness: 150 });
      tools.measure.set('d.png', { phash: '0f0f0f0f0f0f0f0e', sharpness: 150 });
      tools.measure.set('e.png', { phash: 'aaaaaaaaaaaaaaaa', sharpness: 10 });
      // f has no measurements yet: the check probes it.
      const form = multipart([
        ...Object.entries(files).map(([name, bytes]) => ({ name, bytes, type: 'image/png' })),
        { name: 'a.txt', bytes: Buffer.from('a red fox\n'), type: 'text/plain' },
        { name: 'broken.png', bytes: Buffer.from('not a picture'), type: 'image/png' },
      ]);
      const added = await ok(`/v1/training/datasets/${pics.id}/images`, { body: form.body, headers: { 'content-type': form.type } }, 201);
      expect(added).toMatchObject({ added: 6, captions: 1, corrupt: 1, duplicates: 0, dataset: { rows: 6, library: { images: 6, task: null } } });
      expect(added.skipped).toEqual([{ name: 'broken.png', error: 'not a picture' }]);
      const ingest = tools.calls.find((call) => call.command === 'ingest')!;
      expect((ingest.spec.files as Any[]).map((file) => file.name)).toContain('a.txt');
      // The upload folder is gone again.
      expect(readdirSync(join(server.home, 'outputs', 'train-data', pics.id, 'incoming'))).toEqual([]);
      expect(readdirSync(join(server.home, 'outputs', 'train-data', pics.id, 'images')).sort()).toEqual(Object.values(files).map((bytes) => `${createHash('sha256').update(bytes).digest('hex')}.png`).sort());
    });

    it('takes the same picture only once', async () => {
      const form = multipart([{ name: 'again.png', bytes: files['a.png']!, type: 'image/png' }]);
      const added = await ok(`/v1/training/datasets/${pics.id}/images`, { body: form.body, headers: { 'content-type': form.type } }, 201);
      expect(added).toMatchObject({ added: 0, duplicates: 1, dataset: { rows: 6 } });
      expect((await server.call(`/v1/training/datasets/${pics.id}/images`, { key: alice, body: { files: [] } })).status).toBe(422);
    });

    it('lists pictures with flags, serves the files and edits captions', async () => {
      const page = await images();
      expect(page).toMatchObject({ total: 6, offset: 0, trigger: '', caption_template: '{trigger}, {caption}', flags: { no_caption: 5 } });
      for (const item of page.images) ids[item.name] = item.id;
      const a = page.images.find((item: Any) => item.name === 'a.png');
      expect(a).toMatchObject({ width: 512, height: 512, caption: 'a red fox', flags: [], split: 'train', has_mask: false, url: `/v1/training/datasets/${pics.id}/images/${a.id}/file` });
      expect((await images('&flag=no_caption')).total).toBe(5);
      expect((await images('&flag=clean')).images.map((item: Any) => item.name)).toEqual(['a.png']);
      expect((await images('&q=fox')).images.map((item: Any) => item.name)).toEqual(['a.png']);
      expect((await images('&q=%25')).total).toBe(0);
      const file = await server.call(a.url, { key: alice });
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toBe('image/png');
      expect(file.raw.equals(files['a.png']!)).toBe(true);
      expect((await server.call(a.thumb_url, { key: alice })).status).toBe(200);
      expect((await server.call(`/v1/training/datasets/${pics.id}/images/${a.id}/other`, { key: alice })).status).toBe(404);
      expect((await server.call(`/v1/training/datasets/${pics.id}/images/im_nope/file`, { key: alice })).status).toBe(404);

      const b = await ok(`/v1/training/datasets/${pics.id}/images/${ids['b.png']}`, { method: 'PATCH', body: { caption: 'a small icon', split: 'val' } });
      expect(b).toMatchObject({ caption: 'a small icon', flags: [], split: 'val' });
      expect((await images('&split=val')).images.map((item: Any) => item.name)).toEqual(['b.png']);
      const emptied = await ok(`/v1/training/datasets/${pics.id}/images/${ids['b.png']}`, { method: 'PATCH', body: { caption: ' ' } });
      expect(emptied.flags).toEqual(['no_caption']);
      await ok(`/v1/training/datasets/${pics.id}/images/${ids['b.png']}`, { method: 'PATCH', body: { caption: 'a small icon', split: 'train' } });
      expect((await server.call(`/v1/training/datasets/${pics.id}/images/${ids['b.png']}`, { key: alice, method: 'PATCH', body: { crop: { x: 100, y: 0, w: 100, h: 100 } } })).status).toBe(422);
    });

    it('applies a trigger word and template in bulk, never twice', async () => {
      // The trigger alone changes no picture.
      expect(await bulk({ trigger: ' ohwx ' })).toMatchObject({ changed: 0 });
      expect((await images()).trigger).toBe('ohwx');
      const applied = await bulk({ all: true, apply_template: true, snapshot: false });
      expect(applied.changed).toBe(6);
      expect((await image('a.png')).caption).toBe('ohwx, a red fox');
      expect((await image('b.png')).caption).toBe('ohwx, a small icon');
      expect((await image('c.png'))).toMatchObject({ caption: 'ohwx', flags: [] });
      expect(await bulk({ all: true, apply_template: true, snapshot: false })).toMatchObject({ changed: 0 });
      expect((await image('a.png')).caption).toBe('ohwx, a red fox');
      expect((await server.call(`/v1/training/datasets/${pics.id}/images/bulk`, { key: alice, method: 'PATCH', body: { apply_template: true } })).status).toBe(422);
    });

    it('finds and replaces (plain and regex) and edits tags in bulk', async () => {
      expect(await bulk({ ids: [ids['a.png']], find: 'r(e)d', replace: 'blue', regex: true, snapshot: false })).toMatchObject({ changed: 1 });
      expect((await image('a.png')).caption).toBe('ohwx, a blue fox');
      expect(await bulk({ ids: [ids['a.png']], find: 'r(e)d', replace: 'x', snapshot: false })).toMatchObject({ changed: 0 });
      expect((await server.call(`/v1/training/datasets/${pics.id}/images/bulk`, { key: alice, method: 'PATCH', body: { all: true, find: '(', regex: true } })).status).toBe(422);
      // SEC-02: a catastrophic pattern is stopped at its deadline, nothing is written, the server keeps answering.
      await bulk({ ids: [ids['b.png']], prefix: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!', snapshot: false });
      const before = (await image('b.png')).caption;
      const slow = server.call(`/v1/training/datasets/${pics.id}/images/bulk`, { key: alice, method: 'PATCH', body: { all: true, find: '^(a+)+$', replace: 'z', regex: true, target: 'caption', snapshot: false } });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const asked = Date.now();
      expect((await server.call('/health')).status).toBe(200);
      expect(Date.now() - asked).toBeLessThan(1000);
      const refused = await slow;
      expect(refused.status).toBe(422);
      expect(refused.json.error.message).toMatch(/took too long/);
      expect((await image('b.png')).caption).toBe(before);
      await bulk({ ids: [ids['a.png'], ids['b.png']], add_tags: ['fox', 'animal', 'red_fur'], snapshot: false });
      await bulk({ ids: [ids['b.png']], remove_tags: ['FOX'], snapshot: false });
      await bulk({ ids: [ids['a.png']], find: 'red', replace: 'blue', target: 'tags', snapshot: false });
      expect((await image('a.png')).tags).toEqual(['fox', 'animal', 'blue_fur']);
      expect((await image('b.png')).tags).toEqual(['animal', 'red_fur']);
      expect((await images('&q=red_fur')).images.map((item: Any) => item.name)).toEqual(['b.png']);
      // Tags to a caption and back.
      await bulk({ ids: [ids['b.png']], convert: 'tags_to_caption', snapshot: false });
      expect((await image('b.png')).caption).toBe('animal, red fur');
      await bulk({ ids: [ids['b.png']], convert: 'caption_to_tags', snapshot: false });
      expect((await image('b.png')).tags).toEqual(['animal', 'red_fur']);
    });

    it('checks resolution, blur, aspect and duplicates against thresholds', async () => {
      tools.calls.length = 0;
      const fId = ids['f.png']!;
      const stored = server.app.ctx.db.get<{ file: string }>('SELECT file FROM dataset_images WHERE id = ?', fId)!.file;
      tools.probes.set(stored, { phash: '1234123412341234', sharpness: 200, width: 300, height: 300 });
      const checked = await ok(`/v1/training/datasets/${pics.id}/check`, { body: { min_side: 256, blur_threshold: 60, max_aspect: 2.5, dup_distance: 4 } }, 202);
      expect(checked.id).toBe(pics.id);
      expect(tools.calls.filter((call) => call.command === 'probe').map((call) => call.spec.names)).toEqual([[stored]]);
      const flags = Object.fromEntries((await images()).images.map((item: Any) => [item.name, item.flags]));
      expect(flags).toEqual({ 'a.png': [], 'b.png': ['low_res'], 'c.png': ['aspect'], 'd.png': ['duplicate'], 'e.png': ['blurry'], 'f.png': [] });
      expect((await image('f.png'))).toMatchObject({ phash: '1234123412341234', sharpness: 200 });
      expect((await images('&flag=duplicate')).images.map((item: Any) => item.name)).toEqual(['d.png']);
      expect((await images()).flags).toEqual({ low_res: 1, aspect: 1, duplicate: 1, blurry: 1 });
      // Looser thresholds clear the flags again.
      await ok(`/v1/training/datasets/${pics.id}/check`, { body: { min_side: 64, blur_threshold: 5, max_aspect: 4, dup_distance: 0 } }, 202);
      expect((await images('&flag=clean')).total).toBe(6);
      await ok(`/v1/training/datasets/${pics.id}/check`, { body: { min_side: 256, blur_threshold: 60, max_aspect: 2.5, dup_distance: 4 } }, 202);
      // Dedupe of pictures: by perceptual hash.
      expect(await ok(`/v1/training/datasets/${pics.id}/dedupe`, { body: { distance: 4, dry_run: true } })).toMatchObject({ removed: 1, kept: 5 });
      expect(await ok(`/v1/training/datasets/${pics.id}/filter`, { body: { drop_flags: ['blurry'], dry_run: true } })).toMatchObject({ removed: 1, kept: 5 });
      expect((await server.call(`/v1/training/datasets/${pics.id}/filter`, { key: alice, body: { min_chars: 3 } })).status).toBe(422);
    });

    it('chooses buckets and crops for every picture', async () => {
      const result = await ok(`/v1/training/datasets/${pics.id}/buckets`, { body: { resolution: 512 } });
      expect(result.changed).toBe(6);
      for (const item of (await images()).images) {
        expect(item.bucket, item.name).not.toBeNull();
        expect(item.bucket.w % 64).toBe(0);
        expect(item.crop.x + item.crop.w).toBeLessThanOrEqual(item.width);
        expect(item.crop.y + item.crop.h).toBeLessThanOrEqual(item.height);
        expect(Math.abs(item.crop.w / item.crop.h - item.bucket.w / item.bucket.h)).toBeLessThan(0.02);
      }
      const c = await image('c.png');
      expect(c.bucket.w).toBeGreaterThan(c.bucket.h);
      // A crop set by hand is kept.
      await ok(`/v1/training/datasets/${pics.id}/images/${ids['a.png']}`, { method: 'PATCH', body: { crop: { x: 0, y: 0, w: 256, h: 512 } } });
      await ok(`/v1/training/datasets/${pics.id}/buckets`, { body: { resolution: 512 } });
      const a = await image('a.png');
      expect(a.crop).toEqual({ x: 0, y: 0, w: 256, h: 512 });
      expect(a.bucket.h).toBeGreaterThan(a.bucket.w);
    });

    it('captions with a vision model of the LLM library (stubbed): caption, tags, NSFW and the face', async () => {
      const models = await ok('/v1/training/caption-models');
      expect(models.models.map((m: Any) => m.id)).toEqual(['eyes']);
      const prompts: string[] = [];
      const service = server.generators.training!.library;
      const original = service.images.vision;
      service.images.vision = async (_principal, model, bytes, mime, prompt) => {
        expect(model).toBe('eyes');
        expect(mime).toBe('image/png');
        expect(bytes.length).toBeGreaterThan(0);
        prompts.push(prompt);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return '<think>a tower?</think>```json\n{"caption": "a tall tower at dusk", "tags": ["tower", "Sky"], "nsfw": true, "face": [100, 200, 300, 400], "subject": [0, 0, 1000, 1000]}\n```';
      };
      try {
        expect((await server.call(`/v1/training/datasets/${pics.id}/caption`, { key: alice, body: { model: 'blind' } })).status).toBe(422);
        expect((await server.call(`/v1/training/datasets/${pics.id}/caption`, { key: bob, body: {} })).status).toBe(404);
        // Every picture has a caption now: nothing to do without overwrite.
        expect((await server.call(`/v1/training/datasets/${pics.id}/caption`, { key: alice, body: { model: 'eyes' } })).status).toBe(422);
        const started = await ok(`/v1/training/datasets/${pics.id}/caption`, { body: { model: 'eyes', ids: [ids['c.png']], overwrite: true, style: 'booru' } }, 202);
        expect(started.library.task).toMatchObject({ kind: 'caption', total: 1 });
        expect((await server.call(`/v1/training/datasets/${pics.id}/caption`, { key: alice, body: { model: 'eyes', overwrite: true } })).status).toBe(409);
        let current = started;
        for (let i = 0; i < 100 && current.library.task !== null; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          current = await view(pics.id);
        }
        expect(current.library.task).toBeNull();
        expect(current.detail).toMatch(/Captioned 1 of 1/);
      } finally {
        service.images.vision = original;
      }
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toMatch(/"face"/);
      expect(prompts[0]).toMatch(/"nsfw"/);
      expect(prompts[0]).toMatch(/"ohwx"/);
      const c = await image('c.png');
      expect(c).toMatchObject({ caption: 'a tall tower at dusk', tags: ['tower', 'sky'], face: { x: 90, y: 60, w: 180, h: 60 }, subject: { x: 0, y: 0, w: 900, h: 300 } });
      expect(c.flags).toEqual(expect.arrayContaining(['aspect', 'nsfw']));
      // A later check keeps the captioner's judgement.
      await ok(`/v1/training/datasets/${pics.id}/check`, { body: { min_side: 256, blur_threshold: 60, max_aspect: 2.5, dup_distance: 4 } }, 202);
      expect((await image('c.png')).flags).toEqual(expect.arrayContaining(['nsfw', 'aspect']));
      expect((await images('&flag=nsfw')).images.map((item: Any) => item.name)).toEqual(['c.png']);
      // Cleared by hand.
      expect((await ok(`/v1/training/datasets/${pics.id}/images/${ids['c.png']}`, { method: 'PATCH', body: { clear_flags: ['nsfw'] } })).flags).toEqual(['aspect']);
    });

    it('stores a mask and a control image per picture', async () => {
      const base = `/v1/training/datasets/${pics.id}/images/${ids['a.png']}`;
      expect((await server.call(`${base}/mask`, { key: alice })).status).toBe(404);
      const mask = png(512, 512, 'black');
      const form = multipart([{ name: 'mask.png', bytes: mask, type: 'image/png' }]);
      const put = await ok(`${base}/mask`, { method: 'PUT', body: form.body, headers: { 'content-type': form.type } });
      expect(put).toMatchObject({ has_mask: true, has_control: false });
      const got = await server.call(`${base}/mask`, { key: alice });
      expect(got.status).toBe(200);
      expect(got.headers['content-type']).toBe('image/png');
      expect(got.raw.equals(mask)).toBe(true);
      const control = png(64, 64, 'alpha');
      expect(await ok(`${base}/control`, { method: 'PUT', body: { data: `data:image/png;base64,${control.toString('base64')}` } })).toMatchObject({ has_control: true });
      expect((await server.call(`${base}/control`, { key: alice })).raw.equals(control)).toBe(true);
      expect((await server.call(`${base}/mask`, { key: alice, method: 'PUT', body: Buffer.from('GIF89a......'), headers: { 'content-type': 'image/gif' } })).status).toBe(422);
      expect((await server.call(`${base}/file`, { key: alice, method: 'PUT', body: form.body, headers: { 'content-type': form.type } })).status).toBe(404);
      expect(await ok(`${base}/mask`, { method: 'DELETE' })).toMatchObject({ has_mask: false, has_control: true });
      expect((await server.call(`${base}/mask`, { key: alice })).status).toBe(404);
    });

    it('deletes pictures in bulk with a snapshot, and a restore brings them back', async () => {
      const before = (await view(pics.id)).library.version;
      const removed = await bulk({ ids: [ids['b.png'], ids['e.png']], delete: true });
      expect(removed).toMatchObject({ changed: 2, dataset: { rows: 4, library: { images: 4, version: before + 1 } } });
      const versions = await ok(`/v1/training/datasets/${pics.id}/versions`);
      expect(versions.versions[0]).toMatchObject({ version: before, images: 6, auto: true, note: 'Before deleting 2 pictures' });
      const restored = await ok(`/v1/training/datasets/${pics.id}/versions/${before}/restore`, { body: {} });
      expect(restored).toMatchObject({ rows: 6, library: { images: 6 } });
      expect((await image('b.png'))).toMatchObject({ caption: 'animal, red fur', flags: ['low_res'] });
      expect((await image('a.png')).has_control).toBe(true);
      // One by one too.
      expect(await ok(`/v1/training/datasets/${pics.id}/images/${ids['f.png']}`, { method: 'DELETE' })).toEqual({ deleted: true });
      expect((await view(pics.id)).rows).toBe(5);
      // Splits of an image set are written onto the pictures.
      const split = await ok(`/v1/training/datasets/${pics.id}/split`, { body: { train: 0.6, val: 0.4, test: 0 } });
      expect(split.datasets).toHaveLength(1);
      expect((await images('&split=val')).total).toBe(2);
    });

    it('renders an image export with the tool, in the background', async () => {
      tools.calls.length = 0;
      tools.renderMs = 200;
      const started = await ok(`/v1/training/datasets/${pics.id}/exports`, { body: { format: 'diffusion', resolution: 512 } }, 202);
      expect(started).toMatchObject({ format: 'diffusion', state: 'rendering', bytes: 0 });
      expect(started.file).toMatch(/-diffusion-\d{14}\.zip$/);
      expect((await view(pics.id)).library.task).toMatchObject({ kind: 'export' });
      expect((await ok(`/v1/training/datasets/${pics.id}/exports`)).exports).toMatchObject([{ file: started.file, state: 'rendering' }]);
      let listed: Any = [];
      for (let i = 0; i < 100; i += 1) {
        listed = (await ok(`/v1/training/datasets/${pics.id}/exports`)).exports;
        if (listed[0]?.state === 'ready') break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(listed).toMatchObject([{ file: started.file, state: 'ready', format: 'diffusion' }]);
      expect(listed[0].bytes).toBeGreaterThan(0);
      const render = tools.calls.find((call) => call.command === 'render')!;
      expect(render.spec).toMatchObject({ layout: 'diffusion', resolution: 512, name: 'Pics' });
      // Flagged pictures stay out (skip_flagged); captions carry the trigger once, buckets at 512.
      const items = (await server.call(listed[0].url, { key: alice })).raw;
      expect(items.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
      expect((await view(pics.id)).library.task).toBeNull();
      expect((await server.call(`/v1/training/datasets/${pics.id}/exports`, { key: alice, body: { format: 'csv' } })).status).toBe(422);
    });

    it('refuses image endpoints on text datasets', async () => {
      const text = await create({ name: 'Just text', format: 'text', rows: [{ text: 'x' }] });
      for (const [method, path, body] of [
        ['GET', 'images', undefined],
        ['POST', 'images', { files: [{ filename: 'a.png', data: png(8, 8).toString('base64') }] }],
        ['PATCH', 'images/bulk', { all: true, apply_template: true }],
        ['POST', 'check', {}],
        ['POST', 'buckets', {}],
        ['POST', 'caption', { model: 'eyes' }],
      ] as const) {
        const response = await server.call(`/v1/training/datasets/${text.id}/${path}`, { key: alice, method, ...(body ? { body } : {}) });
        expect(response.status, `${method} ${path}: ${response.text}`).toBe(409);
      }
      // And text edits on image datasets.
      expect((await server.call(`/v1/training/datasets/${pics.id}/rows`, { key: alice, method: 'PATCH', body: { append: [{ text: 'x' }] } })).status).toBe(409);
      expect((await ok('/v1/training/datasets?modality=image')).datasets.map((d: Any) => d.id)).toEqual([pics.id]);
    });
  });

  describe('ownership and incognito', () => {
    it('keeps datasets to their owner; admins see all', async () => {
      const mine = await create({ name: 'Private', format: 'text', rows: [{ text: 'secret' }], tags: ['private'] });
      const theirs = await create({ name: 'Bobs', format: 'text', rows: [{ text: 'bob' }], tags: ['bob'] }, bob);
      for (const [method, path, body] of [
        ['GET', '', undefined],
        ['GET', '/rows', undefined],
        ['PATCH', '/rows', { append: [{ text: 'x' }] }],
        ['GET', '/versions', undefined],
        ['POST', '/versions', {}],
        ['POST', '/split', {}],
        ['POST', '/dedupe', {}],
        ['POST', '/filter', { contains: 's' }],
        ['GET', '/exports', undefined],
        ['POST', '/exports', { format: 'jsonl' }],
        ['GET', '/images', undefined],
        ['DELETE', '', undefined],
      ] as const) {
        const response = await server.call(`/v1/training/datasets/${mine.id}${path}`, { key: bob, method, ...(body ? { body } : {}) });
        expect(response.status, `${method} ${path}`).toBe(404);
      }
      const bobs = (await ok('/v1/training/datasets?limit=500', { key: bob })).datasets.map((d: Any) => d.id);
      expect(bobs).toEqual([theirs.id]);
      expect((await ok('/v1/training/datasets/tags', { key: bob })).tags).toEqual([{ tag: 'bob', count: 1 }]);
      const all = (await ok('/v1/training/datasets?limit=500', { key: admin })).datasets.map((d: Any) => d.id);
      expect(all).toEqual(expect.arrayContaining([mine.id, theirs.id]));
      expect((await ok(`/v1/training/datasets/${mine.id}/rows`, { key: admin })).total).toBe(1);
      expect((await view(mine.id)).rows).toBe(1);
      // Without the training scope: nothing.
      const images = server.createKey({ name: 'img', scopes: ['images'] }).key;
      expect((await server.call('/v1/training/datasets/templates', { key: images })).status).toBe(403);
    });

    it('refuses writes in incognito, reads still work', async () => {
      const headers = { 'x-moonpie-incognito': newIncognitoSessionId() };
      const refused = await server.call('/v1/training/datasets/new', { key: alice, headers, body: { name: 'Hidden' } });
      expect(refused.status).toBe(409);
      expect(refused.json.error.code).toBe('incognito_unavailable');
      const ds = await create({ name: 'Visible', format: 'text', rows: [{ text: 'x' }] });
      for (const [method, path, body] of [
        ['PATCH', '/rows', { append: [{ text: 'y' }] }],
        ['POST', '/versions', {}],
        ['POST', '/exports', { format: 'jsonl' }],
        ['POST', '/filter', { contains: 'x' }],
      ] as const) {
        const response = await server.call(`/v1/training/datasets/${ds.id}${path}`, { key: alice, headers, method, body });
        expect(response.status, `${method} ${path}`).toBe(409);
      }
      expect((await server.call('/v1/training/datasets/download', { key: alice, headers, body: { repo: 'o/n' } })).status).toBe(409);
      expect((await server.call(`/v1/training/datasets/${ds.id}/rows`, { key: alice, headers })).status).toBe(200);
      expect((await server.call('/v1/training/datasets/tags', { key: alice, headers })).status).toBe(200);
      expect((await view(ds.id)).rows).toBe(1);
    });
  });
});
