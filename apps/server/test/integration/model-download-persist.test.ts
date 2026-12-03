import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ModelDownload, ModelDownloadList } from '@moonpie/shared';
import { ModelDownloads, type ModelDownloadHooks } from '../../src/admin/model-download.js';
import { freePort, startTestServer, waitFor, type TestServer } from '../helpers.js';

const CONTENT = randomBytes(300_000);
const SHA = createHash('sha256').update(CONTENT).digest('hex');
const ETAG = '"v1"';
const TOKEN = 'hf_TestTokenThatMustNeverLeak0123456789';

interface Hit {
  host: string;
  path: string;
  range: string | null;
  authorization: string | null;
}

/**
 * Three hosts on one port: `hub.test` plays huggingface.co (gated paths want the token and redirect to the CDN),
 * `cdn.models.test` plays its CDN, `models.test` is any other allow-listed host.
 */
async function startFixture(): Promise<{ port: number; server: Server; hits: Hit[] }> {
  const port = await freePort();
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] as string;
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
    hits.push({ host, path, range, authorization });
    if (host === 'hub.test' && path.startsWith('/gated/')) {
      if (!authorization) return void res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Access to model is restricted"}');
      if (authorization !== `Bearer ${TOKEN}`) return void res.writeHead(403).end('no access');
      return void res.writeHead(302, { Location: `http://cdn.models.test:${port}/blob.gguf` }).end();
    }
    if (path === '/forbidden.gguf') return void res.writeHead(403).end('no');
    const match = range ? /^bytes=(\d+)-$/.exec(range) : null;
    const honourRange = match && req.headers['if-range'] === ETAG;
    const start = honourRange ? Number(match[1]) : 0;
    const body = CONTENT.subarray(start);
    const headers: Record<string, string | number> = { ETag: ETAG, 'Content-Length': body.length, 'Accept-Ranges': 'bytes' };
    if (honourRange) headers['Content-Range'] = `bytes ${start}-${CONTENT.length - 1}/${CONTENT.length}`;
    res.writeHead(honourRange ? 206 : 200, headers);
    if (!path.startsWith('/slow')) return void res.end(body);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= body.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      res.write(body.subarray(sent, sent + 10_000));
      sent += 10_000;
    }, 25);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { port, server, hits };
}

describe('model downloads: the list survives a restart, resume, and gated Hugging Face repositories', () => {
  let server: TestServer;
  let fixture: Awaited<ReturnType<typeof startFixture>>;
  let admin: string;
  let n = 0;
  const hooks = (): ModelDownloadHooks => ({
    resolver: async () => ['127.0.0.1'],
    allowAddresses: ['127.0.0.1'],
    allowHttp: true,
    extraHosts: ['models.test', '*.models.test', 'hub.test'],
    hfHosts: ['hub.test'],
    retries: 0,
    retryDelayMs: 10,
    idleTimeoutMs: 3000,
  });
  const src = (path: string, host = 'models.test'): string => `http://${host}:${fixture.port}${path}`;
  const name = (): string => `persist-${(n += 1)}.gguf`;
  const file = (filename: string): string => join(server.home, 'models', 'llm', filename);
  const stateFile = (): string => join(server.home, 'state', 'model-downloads.json');
  const tokenFile = (): string => join(server.home, 'secrets', 'hf-token');
  const post = (body: Record<string, unknown>) => server.call('/api/models/downloads', { key: admin, body });
  const list = async (): Promise<ModelDownloadList> => (await server.call('/api/models/downloads', { key: admin })).json as ModelDownloadList;
  const one = async (id: string): Promise<ModelDownload> => (await server.call(`/api/models/downloads/${id}`, { key: admin })).json as ModelDownload;
  const settled = async (id: string): Promise<ModelDownload> => {
    await waitFor(async () => ['done', 'failed', 'cancelled', 'interrupted'].includes((await one(id)).state), 10_000, `download ${id} to settle`);
    return one(id);
  };
  const run = async (body: Record<string, unknown>): Promise<ModelDownload> => {
    const started = await post(body);
    expect(started.status, started.text).toBe(202);
    return settled(started.json.id as string);
  };
  const resume = (id: string) => server.call(`/api/models/downloads/${id}/resume`, { method: 'POST', key: admin });
  /** Everything a caller, an operator or a later process could read back. */
  const everythingVisible = async (): Promise<string> =>
    [
      (await server.call('/api/models/downloads', { key: admin })).text,
      readFileSync(stateFile(), 'utf8'),
      JSON.stringify(server.app.ctx.audit.list({ limit: 200 }).entries),
      (await server.call('/api/settings', { key: admin })).text,
    ].join('\n');

  beforeAll(async () => {
    fixture = await startFixture();
    server = await startTestServer({ app: { modelDownloadHooks: hooks() }, config: { settings: { models: { disk_reserve_mb: 1, max_concurrent_downloads: 1 } } } });
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  });
  afterAll(async () => {
    await server.close();
    await new Promise((resolve) => fixture.server.close(resolve));
  });
  beforeEach(() => {
    fixture.hits.length = 0;
    rmSync(tokenFile(), { force: true });
  });

  it('lists past and interrupted downloads after a restart and resumes an interrupted one from its partial file', async () => {
    const finished = await run({ url: src('/ok.gguf'), filename: name(), sha256: SHA });
    expect(finished).toMatchObject({ state: 'done', resumable: false, partial_bytes: 0 });
    const failed = await run({ url: src('/forbidden.gguf'), filename: name() });
    expect(failed).toMatchObject({ state: 'failed', resumable: true, partial_bytes: 0 });
    expect(failed.error).toBe('the download server answered HTTP 403'); // not a Hugging Face host: no talk of tokens

    const slow = name();
    const waiting = name();
    const running = (await post({ url: src('/slow-1.gguf'), filename: slow, sha256: SHA })).json as ModelDownload;
    const queued = (await post({ url: src('/slow-2.gguf'), filename: waiting })).json as ModelDownload;
    await waitFor(async () => (await one(running.id)).bytes > 0, 5000, 'bytes to arrive');
    expect((await one(running.id)).partial_bytes).toBeGreaterThan(0);
    expect((await one(queued.id)).state).toBe('queued');
    // The list is on disk while the transfer runs (0600, like everything under state/ that names URLs).
    expect(statSync(stateFile()).mode & 0o777).toBe(0o600);
    expect((JSON.parse(readFileSync(stateFile(), 'utf8')) as { downloads: { state: ModelDownload }[] }).downloads.map((entry) => entry.state.id).sort()).toEqual([finished.id, failed.id, running.id, queued.id].sort());

    await server.stopApp();
    const kept = statSync(`${file(slow)}.part`).size;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(CONTENT.length);
    await server.restartApp();

    const after = await list();
    const byId = new Map(after.downloads.map((entry) => [entry.id, entry]));
    expect(after.downloads.map((entry) => entry.id).sort()).toEqual([finished.id, failed.id, running.id, queued.id].sort());
    expect(byId.get(finished.id)).toMatchObject({ state: 'done', sha256: SHA, bytes: CONTENT.length, filename: finished.filename, created_by: finished.created_by, resumable: false });
    expect(byId.get(failed.id)).toMatchObject({ state: 'failed', error: 'the download server answered HTTP 403', resumable: true });
    expect(byId.get(running.id)).toMatchObject({ state: 'interrupted', error: 'the server stopped', resumable: true, partial_bytes: kept, bytes: kept, total: CONTENT.length, speed_bps: 0, eta_s: null, expected_sha256: SHA });
    expect(byId.get(queued.id)).toMatchObject({ state: 'interrupted', resumable: true, partial_bytes: 0, queue_position: null });
    expect(byId.get(running.id)?.finished_at).not.toBeNull();
    expect(server.app.ctx.audit.list({ action: 'model.download_interrupted' }).entries.length).toBeGreaterThanOrEqual(2);
    // Nothing runs again by itself.
    expect(fixture.hits.filter((hit) => hit.path.startsWith('/slow'))).toHaveLength(1);

    // What cannot be resumed says so; an unknown id is a 404.
    expect((await resume(finished.id)).status).toBe(409);
    expect((await resume('dl_nope')).status).toBe(404);
    expect((await server.call(`/api/models/downloads/${running.id}/resume`, { method: 'POST', key: admin, port: server.publicPort })).status).toBe(404);
    expect((await server.call(`/api/models/downloads/${running.id}/resume`, { method: 'POST' })).status).toBe(401);

    fixture.hits.length = 0;
    const resumed = await resume(running.id);
    expect(resumed.status, resumed.text).toBe(202);
    expect(resumed.json).toMatchObject({ id: running.id, error: null, finished_at: null });
    expect((await resume(running.id)).status).toBe(409); // already under way
    const done = await settled(running.id);
    expect(done).toMatchObject({ id: running.id, state: 'done', resumed_from: kept, bytes: CONTENT.length, sha256: SHA, error: null, resumable: false });
    expect(fixture.hits[0]).toMatchObject({ path: '/slow-1.gguf', range: `bytes=${kept}-` });
    expect(readFileSync(file(slow)).equals(CONTENT)).toBe(true);
    expect(server.app.ctx.audit.list({ action: 'model.download_resume' }).entries[0]).toMatchObject({ target: slow, ok: true });
    // The one that never started is run from the beginning by the same call.
    expect((await resume(queued.id)).status).toBe(202);
    expect(await settled(queued.id)).toMatchObject({ state: 'done', resumed_from: 0 });
  });

  it('lists a download as interrupted when the server died without stopping', async () => {
    const filename = name();
    const started = (await post({ url: src('/slow-3.gguf'), filename, sha256: SHA })).json as ModelDownload;
    await waitFor(async () => (await one(started.id)).bytes > 0, 5000, 'bytes to arrive');
    const asKilled = readFileSync(stateFile(), 'utf8'); // what a kill -9 leaves: the list still says `downloading`
    expect(asKilled).toContain('"state":"downloading"');
    await server.stopApp();
    writeFileSync(stateFile(), asKilled);
    const kept = statSync(`${file(filename)}.part`).size;
    await server.restartApp();
    expect(await one(started.id)).toMatchObject({ state: 'interrupted', error: 'the server stopped before this download finished', partial_bytes: kept, resumable: true });

    // Forgetting it takes the partial file along, unless asked to keep it.
    expect((await server.call(`/api/models/downloads/${started.id}`, { method: 'DELETE', key: admin })).status).toBe(200);
    expect(existsSync(`${file(filename)}.part`)).toBe(false);
    expect(existsSync(`${file(filename)}.part.json`)).toBe(false);
    expect((await list()).downloads.map((entry) => entry.id)).not.toContain(started.id);
    // ...and the list on disk forgot it too: it is not back after another restart.
    await server.stopApp();
    await server.restartApp();
    expect((await one(started.id) as unknown as { error?: unknown }).error).toMatchObject({ code: 'not_found' });

    // A list that is not JSON, or holds entries that make no sense, is no reason not to start.
    await server.stopApp();
    writeFileSync(stateFile(), JSON.stringify({ version: 1, downloads: [{ state: { id: 'dl_x', filename: '../../etc/passwd', state: 'failed' }, request: { url: 'http://models.test/x' } }, 7, null] }));
    await server.restartApp();
    expect((await list()).downloads.map((entry) => entry.id)).not.toContain('dl_x');
    await server.stopApp();
    writeFileSync(stateFile(), 'not json');
    await server.restartApp();
    expect((await list()).downloads).toEqual([]);
  });

  it('downloads from a gated repository with the token of secrets/hf-token, sent to the hub only', async () => {
    expect((await list()).hf_token_configured).toBe(false);
    const filename = name();
    const refused = await run({ url: src('/gated/model.gguf', 'hub.test'), filename, sha256: SHA });
    expect(refused.state).toBe('failed');
    expect(refused.error).toMatch(/HTTP 401/);
    expect(refused.error).toMatch(/gated or private/);
    expect(refused.error).toContain('secrets/hf-token');
    expect(fixture.hits).toEqual([{ host: 'hub.test', path: '/gated/model.gguf', range: null, authorization: null }]);

    // A token that has no access: 403, and the message says which file holds it.
    writeFileSync(tokenFile(), 'hf_someOtherToken\n', { mode: 0o600 });
    expect((await list()).hf_token_configured).toBe(true);
    const denied = await settled(((await resume(refused.id)).json as ModelDownload).id);
    expect(denied.state).toBe('failed');
    expect(denied.error).toMatch(/HTTP 403/);
    expect(denied.error).toMatch(/token in secrets\/hf-token may not read this repository/);
    expect(denied.error).not.toContain('hf_someOtherToken');

    // The right token, put in place without a restart.
    writeFileSync(tokenFile(), `${TOKEN}\n`, { mode: 0o600 });
    fixture.hits.length = 0;
    const done = await settled(((await resume(refused.id)).json as ModelDownload).id);
    expect(done).toMatchObject({ id: refused.id, state: 'done', sha256: SHA, bytes: CONTENT.length });
    expect(readFileSync(file(filename)).equals(CONTENT)).toBe(true);
    // The hub saw the token; the CDN it redirected to did not.
    expect(fixture.hits).toEqual([
      { host: 'hub.test', path: '/gated/model.gguf', range: null, authorization: `Bearer ${TOKEN}` },
      { host: 'cdn.models.test', path: '/blob.gguf', range: null, authorization: null },
    ]);

    // Another allow-listed host never gets it, neither directly nor on a resume.
    fixture.hits.length = 0;
    expect((await run({ url: src('/ok.gguf'), filename: name() })).state).toBe('done');
    expect((await run({ url: src('/ok.gguf', 'cdn.models.test'), filename: name() })).state).toBe('done');
    expect(fixture.hits.map((hit) => hit.authorization)).toEqual([null, null]);

    // Nowhere a caller or a later process can look does the token appear.
    const visible = await everythingVisible();
    expect(visible).toContain(refused.id);
    expect(visible).not.toContain(TOKEN);
    expect(visible).not.toContain('hf_someOtherToken');
    expect(visible).not.toMatch(/Bearer hf_/);
    expect(await list()).toMatchObject({ hf_token_configured: true });
    expect(Object.keys(await list()).sort()).toEqual(['downloads', 'hf_token_configured']);
  });

  it('never logs the token, and says so when the token file is unusable or readable by others', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'trace' }, new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(chunk.toString('utf8')), done()) }));
    mkdirSync(join(server.home, 'secrets'), { recursive: true });
    writeFileSync(tokenFile(), `${TOKEN}\n`, { mode: 0o600 });
    chmodSync(tokenFile(), 0o644);
    const own = new ModelDownloads(server.app.ctx.paths, server.app.ctx.config, log, hooks());
    const filename = name();
    const started = own.start({ url: src('/gated/model.gguf', 'hub.test'), filename, sha256: SHA }, 'test');
    await waitFor(() => own.get(started.id)?.state === 'done', 5000, 'the gated download');
    expect(fixture.hits[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fixture.hits[1]).toMatchObject({ host: 'cdn.models.test', authorization: null });
    expect(lines.join('')).toMatch(/readable by other users/);
    expect(lines.join('')).not.toContain(TOKEN);
    expect(JSON.stringify(own.list())).not.toContain(TOKEN);
    expect(readFileSync(stateFile(), 'utf8')).not.toContain(TOKEN);

    // A file that is not one token on one line is not sent anywhere.
    writeFileSync(tokenFile(), 'first line\nsecond line\n', { mode: 0o600 });
    const strict = new ModelDownloads(server.app.ctx.paths, server.app.ctx.config, log, hooks());
    expect(strict.hfTokenConfigured()).toBe(false);
    fixture.hits.length = 0;
    const second = strict.start({ url: src('/gated/model.gguf', 'hub.test'), filename: name() }, 'test');
    await waitFor(() => strict.get(second.id)?.state === 'failed', 5000, 'the download without a usable token');
    expect(fixture.hits).toEqual([{ host: 'hub.test', path: '/gated/model.gguf', range: null, authorization: null }]);
    expect(lines.join('')).toMatch(/must hold one token on one line/);
    expect(lines.join('')).not.toContain('second line');

    // Without the test hook, only https://huggingface.co counts as the hub: the fixture host gets nothing.
    writeFileSync(tokenFile(), `${TOKEN}\n`, { mode: 0o600 });
    const { hfHosts: _none, ...plainHooks } = hooks();
    const plain = new ModelDownloads(server.app.ctx.paths, server.app.ctx.config, log, plainHooks);
    fixture.hits.length = 0;
    const third = plain.start({ url: src('/gated/model.gguf', 'hub.test'), filename: name() }, 'test');
    await waitFor(() => plain.get(third.id)?.state === 'failed', 5000, 'the download from a host that is not the hub');
    expect(fixture.hits.map((hit) => hit.authorization)).toEqual([null]);
    expect(plain.get(third.id)?.error).toBe('the download server answered HTTP 401');
    await Promise.all([own.stop(), strict.stop(), plain.stop()]);
  });
});
