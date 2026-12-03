import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ModelDownload } from '@moonpie/shared';
import { ModelDownloads, hostAllowed, type ModelDownloadHooks } from '../../src/admin/model-download.js';
import { freePort, startTestServer, waitFor, type TestServer } from '../helpers.js';

const CONTENT = randomBytes(300_000);
const SHA = createHash('sha256').update(CONTENT).digest('hex');
const ETAG = '"v1"';

/** A stand-in for the model host: Range / If-Range / ETag, and paths that misbehave on purpose. */
interface Fixture {
  port: number;
  server: Server;
  hits: { path: string; range: string | null; ifRange: string | null }[];
  drops: Map<string, number>;
  active: number;
  maxActive: number;
}

async function startFixture(): Promise<Fixture> {
  const fixture: Fixture = { port: await freePort(), server: null as unknown as Server, hits: [], drops: new Map(), active: 0, maxActive: 0 };
  fixture.server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] as string;
    const range = typeof req.headers.range === 'string' ? req.headers.range : null;
    fixture.hits.push({ path, range, ifRange: typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : null });
    if (path === '/redirect-evil') return void res.writeHead(302, { Location: `http://evil.test:${fixture.port}/ok.gguf` }).end();
    if (path === '/redirect-private') return void res.writeHead(302, { Location: 'http://internal.test/ok.gguf' }).end();
    if (path === '/redirect-ok') return void res.writeHead(302, { Location: `http://cdn.models.test:${fixture.port}/ok.gguf` }).end();
    if (path === '/missing.gguf') return void res.writeHead(404).end('no');
    const dropsLeft = fixture.drops.get(path) ?? 0;
    const match = range ? /^bytes=(\d+)-$/.exec(range) : null;
    const honourRange = match && path !== '/norange.gguf' && req.headers['if-range'] === ETAG;
    const start = honourRange ? Number(match[1]) : 0;
    if (honourRange && start >= CONTENT.length) return void res.writeHead(416, { 'Content-Range': `bytes */${CONTENT.length}` }).end();
    const body = CONTENT.subarray(start);
    if (path === '/overflow.gguf' && honourRange) {
      // Claims a total smaller than what it then sends.
      res.writeHead(206, { ETag: ETAG, 'Content-Range': `bytes ${start}-${start + 9}/${start + 10}`, 'Content-Length': body.length });
      return void res.end(body);
    }
    const headers: Record<string, string | number> = { ETag: ETAG, 'Content-Length': body.length, 'Accept-Ranges': 'bytes' };
    if (honourRange) headers['Content-Range'] = `bytes ${start}-${CONTENT.length - 1}/${CONTENT.length}`;
    res.writeHead(honourRange ? 206 : 200, headers);
    if (dropsLeft > 0) {
      fixture.drops.set(path, dropsLeft - 1);
      res.write(body.subarray(0, Math.floor(body.length / 2)), () => setTimeout(() => req.socket.destroy(), 20));
      return;
    }
    if (path.startsWith('/slow')) {
      fixture.active += 1;
      fixture.maxActive = Math.max(fixture.maxActive, fixture.active);
      let sent = 0;
      let counted = true;
      const leave = (): void => {
        if (counted) fixture.active -= 1;
        counted = false;
      };
      const timer = setInterval(() => {
        if (sent >= body.length) {
          clearInterval(timer);
          leave(); // before the last byte goes out: the client may start its next transfer at once
          res.end();
          return;
        }
        // Counted out before the last bytes leave: the client may start its next transfer the moment it has them.
        if (sent + 10_000 >= body.length) leave();
        res.write(body.subarray(sent, sent + 10_000));
        sent += 10_000;
      }, 25);
      res.on('close', () => {
        clearInterval(timer);
        leave();
      });
      return;
    }
    res.end(body);
  });
  await new Promise<void>((resolve) => fixture.server.listen(fixture.port, '127.0.0.1', resolve));
  return fixture;
}

describe('model downloads', () => {
  let server: TestServer;
  let fixture: Fixture;
  let admin: string;
  let llm: string;
  let free = Number.MAX_SAFE_INTEGER;
  let n = 0;
  const hooks = (): ModelDownloadHooks => ({
    resolver: async (host) => (host === 'internal.test' ? ['10.0.0.5'] : ['127.0.0.1']),
    allowAddresses: ['127.0.0.1'],
    allowHttp: true,
    extraHosts: ['models.test', '*.models.test', 'internal.test'],
    freeBytes: () => free,
    retries: 2,
    retryDelayMs: 10,
    idleTimeoutMs: 3000,
  });
  const src = (path: string): string => `http://models.test:${fixture.port}${path}`;
  const name = (): string => `model-${(n += 1)}.gguf`;
  const file = (filename: string): string => join(server.home, 'models', 'llm', filename);
  const post = (body: Record<string, unknown>) => server.call('/api/models/downloads', { key: admin, body });
  const settled = async (id: string): Promise<ModelDownload> => {
    let last: ModelDownload | null = null;
    await waitFor(async () => {
      last = (await server.call(`/api/models/downloads/${id}`, { key: admin })).json as ModelDownload;
      return ['done', 'failed', 'cancelled'].includes(last.state);
    }, 10_000, `download ${id} to settle`);
    return last as unknown as ModelDownload;
  };
  const run = async (body: Record<string, unknown>): Promise<ModelDownload> => {
    const started = await post(body);
    expect(started.status, started.text).toBe(202);
    return settled(started.json.id as string);
  };

  beforeAll(async () => {
    fixture = await startFixture();
    server = await startTestServer({ app: { modelDownloadHooks: hooks() }, config: { settings: { models: { disk_reserve_mb: 1, max_concurrent_downloads: 1 } } } });
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    llm = server.createKey({ name: 'llm', scopes: ['llm', 'monitor:read', 'keys:manage'] }).key;
  });
  afterAll(async () => {
    await server.close();
    await new Promise((resolve) => fixture.server.close(resolve));
  });
  beforeEach(() => {
    free = Number.MAX_SAFE_INTEGER;
    fixture.hits.length = 0;
    fixture.drops.clear();
  });

  it('downloads to models/llm, verifies the sha256, follows an allow-listed redirect and audits it', async () => {
    const filename = name();
    const done = await run({ url: src('/redirect-ok'), filename, sha256: SHA.toUpperCase() });
    expect(done).toMatchObject({ state: 'done', bytes: CONTENT.length, total: CONTENT.length, sha256: SHA, expected_sha256: SHA, error: null, path: file(filename), resumed_from: 0 });
    expect(done.created_by).toMatch(/^key:/);
    expect(readFileSync(file(filename)).equals(CONTENT)).toBe(true);
    expect(existsSync(`${file(filename)}.part`)).toBe(false);
    expect(existsSync(`${file(filename)}.part.json`)).toBe(false);
    expect((await server.call('/api/models/downloads', { key: admin })).json.downloads.map((entry: ModelDownload) => entry.id)).toContain(done.id);
    const actions = server.app.ctx.audit.list({ limit: 20 }).entries.map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(['model.download', 'model.download_done']));
    // The file name defaults to the last path segment of the URL.
    expect((await run({ url: src('/ok.gguf') })).filename).toBe('ok.gguf');
  });

  it('fails on a wrong sha256 and removes what it downloaded', async () => {
    const filename = name();
    const failed = await run({ url: src('/ok.gguf'), filename, sha256: 'a'.repeat(64) });
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/sha256 mismatch/);
    expect(failed.sha256).toBe(SHA);
    expect(existsSync(file(filename))).toBe(false);
    expect(existsSync(`${file(filename)}.part`)).toBe(false);
    expect(server.app.ctx.audit.list({ action: 'model.download_failed' }).entries[0]).toMatchObject({ ok: false, target: filename });
  });

  it('resumes after a dropped connection with Range and If-Range, and the hash covers the whole file', async () => {
    const filename = name();
    fixture.drops.set('/ok.gguf', 1);
    const done = await run({ url: src('/ok.gguf'), filename, sha256: SHA });
    expect(done.state).toBe('done');
    expect(done.resumed_from).toBe(CONTENT.length / 2);
    expect(fixture.hits).toEqual([
      { path: '/ok.gguf', range: null, ifRange: null },
      { path: '/ok.gguf', range: `bytes=${CONTENT.length / 2}-`, ifRange: ETAG },
    ]);
    expect(readFileSync(file(filename)).equals(CONTENT)).toBe(true);
  });

  it('starts over when the server answers 200 to a resume, and gives up after its retries keeping the part for a later request', async () => {
    const restarted = name();
    fixture.drops.set('/norange.gguf', 1);
    const done = await run({ url: src('/norange.gguf'), filename: restarted, sha256: SHA });
    expect(done).toMatchObject({ state: 'done', resumed_from: 0, bytes: CONTENT.length });
    expect(fixture.hits[1]?.range).toBe(`bytes=${CONTENT.length / 2}-`);
    expect(readFileSync(file(restarted)).equals(CONTENT)).toBe(true);

    const stubborn = name();
    fixture.drops.set('/ok.gguf', 3); // one try and two retries all drop
    const failed = await run({ url: src('/ok.gguf'), filename: stubborn });
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/send the same request again to resume/);
    const kept = statSync(`${file(stubborn)}.part`).size;
    expect(kept).toBeGreaterThan(0);
    fixture.hits.length = 0;
    const resumed = await run({ url: src('/ok.gguf'), filename: stubborn, sha256: SHA });
    expect(resumed).toMatchObject({ state: 'done', resumed_from: kept });
    expect(fixture.hits[0]?.range).toBe(`bytes=${kept}-`);
    // A part file of another URL is never continued.
    const other = name();
    mkdirSync(join(server.home, 'models', 'llm'), { recursive: true });
    writeFileSync(`${file(other)}.part`, 'left over from something else');
    writeFileSync(`${file(other)}.part.json`, JSON.stringify({ url: 'http://models.test/another.gguf', etag: ETAG, total: 1 }));
    fixture.hits.length = 0;
    expect((await run({ url: src('/ok.gguf'), filename: other, sha256: SHA })).state).toBe('done');
    expect(fixture.hits[0]?.range).toBeNull();
  });

  it('stops and removes a transfer that runs past the size the server announced', async () => {
    const filename = name();
    fixture.drops.set('/overflow.gguf', 1);
    const failed = await run({ url: src('/overflow.gguf'), filename });
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/more than the \d+ bytes it announced/);
    expect(existsSync(file(filename))).toBe(false);
    expect(existsSync(`${file(filename)}.part`)).toBe(false);
  });

  it('refuses hosts off the allow-list, at the first URL and at every redirect, and never leaves the public internet', async () => {
    const refused = await post({ url: `http://evil.test:${fixture.port}/ok.gguf`, filename: name() });
    expect(refused.status).toBe(400);
    expect(refused.json.error.message).toMatch(/not on the download allow-list/);
    expect(fixture.hits).toEqual([]);

    const viaRedirect = name();
    const redirected = await run({ url: src('/redirect-evil'), filename: viaRedirect });
    expect(redirected.state).toBe('failed');
    expect(redirected.error).toMatch(/evil\.test is not on the download allow-list/);
    expect(fixture.hits.map((hit) => hit.path)).toEqual(['/redirect-evil']); // the redirect target was never contacted
    expect(existsSync(`${file(viaRedirect)}.part`)).toBe(false);

    // An allow-listed name that resolves to a private address (DNS pointing inward) is refused by the SSRF guard.
    const inward = await run({ url: src('/redirect-private'), filename: name() });
    expect(inward.state).toBe('failed');
    expect(inward.error).toMatch(/private, loopback or link-local/);
    for (const url of ['file:///etc/passwd', 'ftp://models.test/x.gguf', `http://user:pw@models.test:${fixture.port}/ok.gguf`, 'not a url']) {
      expect((await post({ url, filename: name() })).status, url).toBe(400);
    }
    expect(hostAllowed('cas-bridge.xethub.hf.co', ['*.hf.co'])).toBe(true);
    expect(hostAllowed('hf.co', ['*.hf.co'])).toBe(false);
    expect(hostAllowed('evilhf.co', ['*.hf.co'])).toBe(false);
    expect(hostAllowed('huggingface.co.evil.test', ['huggingface.co'])).toBe(false);
  });

  it('without the test hooks: https only, the configured hosts only, and loopback is never reachable', async () => {
    const config = server.app.ctx.config;
    const log = pino({ level: 'silent' });
    const production = new ModelDownloads(server.app.ctx.paths, config, log);
    expect(() => production.start({ url: 'http://huggingface.co/a/b/resolve/main/x.gguf' }, 'test')).toThrow(/only https/);
    expect(() => production.start({ url: `https://models.test:${fixture.port}/ok.gguf` }, 'test')).toThrow(/allow-list/);
    expect(() => production.start({ url: 'https://127.0.0.1/ok.gguf' }, 'test')).toThrow(/allow-list/);
    await production.stop();

    // Host allowed and http allowed, but the name resolves to loopback and nothing says loopback is acceptable.
    const guarded = new ModelDownloads(server.app.ctx.paths, config, log, { allowHttp: true, extraHosts: ['models.test'], resolver: async () => ['127.0.0.1'], retries: 0 });
    const started = guarded.start({ url: src('/ok.gguf'), filename: name() }, 'test');
    await waitFor(() => guarded.get(started.id)?.state === 'failed', 5000, 'the guarded download to fail');
    expect(guarded.get(started.id)?.error).toMatch(/private, loopback or link-local/);
    expect(fixture.hits).toEqual([]);
    await guarded.stop();
  });

  it('refuses bad file names and never overwrites a file unless told to', async () => {
    for (const filename of ['../escape.gguf', 'a/b.gguf', '/abs.gguf', '..gguf', '.hidden.gguf', 'model.bin', 'model.gguf.sh', 'sp ace.gguf', 'x\u0000.gguf', `${'a'.repeat(300)}.gguf`]) {
      const response = await post({ url: src('/ok.gguf'), filename });
      expect(response.status, filename).toBe(400);
    }
    // A URL whose last segment is not a usable name needs an explicit one.
    expect((await post({ url: src('/redirect-ok') })).status).toBe(400);
    expect(existsSync(join(server.home, 'models', 'escape.gguf'))).toBe(false);

    const filename = name();
    mkdirSync(join(server.home, 'models', 'llm'), { recursive: true });
    writeFileSync(file(filename), 'the model already here');
    const conflict = await post({ url: src('/ok.gguf'), filename });
    expect(conflict.status).toBe(409);
    expect(readFileSync(file(filename), 'utf8')).toBe('the model already here');
    expect((await run({ url: src('/ok.gguf'), filename, overwrite: true })).state).toBe('done');
    expect(readFileSync(file(filename)).equals(CONTENT)).toBe(true);
    expect((await post({ url: src('/ok.gguf'), filename: name(), sha256: 'abc' })).status).toBe(400);
  });

  it('checks the disk before the first byte is written', async () => {
    const filename = name();
    free = CONTENT.length + 1024 * 1024 - 1; // one byte short of the file plus the 1 MiB reserve
    const failed = await run({ url: src('/ok.gguf'), filename });
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/not enough disk space/);
    expect(existsSync(`${file(filename)}.part`)).toBe(false);
    free = CONTENT.length + 1024 * 1024;
    expect((await run({ url: src('/ok.gguf'), filename })).state).toBe('done');
    expect((await run({ url: src('/missing.gguf'), filename: name() })).error).toMatch(/HTTP 404/);
  });

  it('reports progress over SSE, queues beyond the concurrency limit, and cancels mid-download', async () => {
    const first = name();
    const second = name();
    const third = name();
    const a = (await post({ url: src('/slow-a.gguf'), filename: first, sha256: SHA })).json as ModelDownload;
    const b = (await post({ url: src('/slow-b.gguf'), filename: second })).json as ModelDownload;
    const c = (await post({ url: src('/slow-c.gguf'), filename: third })).json as ModelDownload;
    expect([b.state, b.queue_position, c.queue_position]).toEqual(['queued', 1, 2]);
    // The same file cannot be downloaded twice at once.
    expect((await post({ url: src('/slow-a.gguf'), filename: first })).status).toBe(409);

    const sse = await new Promise<string>((resolve, reject) => {
      let text = '';
      void import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port: server.port, path: `/api/models/downloads/${a.id}/events`, headers: { authorization: `Bearer ${admin}` } }, (res) => {
          expect(res.headers['content-type']).toBe('text/event-stream');
          res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
          res.on('end', () => resolve(text));
        });
        req.on('error', reject);
        req.end();
      });
    });
    const frames = sse.split('\n\n').filter((frame) => frame.startsWith('event: ')).map((frame) => ({ event: frame.slice(7, frame.indexOf('\n')), data: JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as ModelDownload }));
    expect(frames.at(-1)).toMatchObject({ event: 'done', data: { state: 'done', sha256: SHA, bytes: CONTENT.length } });
    const progress = frames.filter((frame) => frame.event === 'progress').map((frame) => frame.data);
    expect(progress.length).toBeGreaterThan(3);
    expect(progress.some((frame) => frame.state === 'downloading' && frame.bytes > 0 && frame.bytes < CONTENT.length && frame.total === CONTENT.length)).toBe(true);
    expect(progress.some((frame) => frame.speed_bps > 0 && frame.eta_s !== null)).toBe(true);
    expect(progress.map((frame) => frame.bytes)).toEqual([...progress.map((frame) => frame.bytes)].sort((x, y) => x - y));

    // b started when a finished; c still waits. Cancel b mid-way keeping its part, c without ever starting.
    await waitFor(async () => ((await server.call(`/api/models/downloads/${b.id}`, { key: admin })).json as ModelDownload).bytes > 0, 5000, 'b to receive bytes');
    expect(((await server.call(`/api/models/downloads/${c.id}`, { key: admin })).json as ModelDownload).state).toBe('queued');
    expect((await server.call(`/api/models/downloads/${c.id}`, { method: 'DELETE', key: admin })).json.state).toBe('cancelled');
    await server.call(`/api/models/downloads/${b.id}?keep_part=1`, { method: 'DELETE', key: admin });
    const cancelled = await settled(b.id);
    expect(cancelled.state).toBe('cancelled');
    expect(existsSync(file(second))).toBe(false);
    const partial = statSync(`${file(second)}.part`).size;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(CONTENT.length);
    await waitFor(() => fixture.active === 0, 3000, 'the fixture connection to close');
    expect(fixture.maxActive).toBe(1);

    // Cancelling without keep_part removes the partial file.
    const d = (await post({ url: src('/slow-d.gguf'), filename: third })).json as ModelDownload;
    await waitFor(async () => ((await server.call(`/api/models/downloads/${d.id}`, { key: admin })).json as ModelDownload).bytes > 0, 5000, 'd to receive bytes');
    await server.call(`/api/models/downloads/${d.id}`, { method: 'DELETE', key: admin });
    expect((await settled(d.id)).state).toBe('cancelled');
    expect(existsSync(`${file(third)}.part`)).toBe(false);
    // A finished download can be forgotten; an unknown id is a 404.
    expect((await server.call(`/api/models/downloads/${d.id}`, { method: 'DELETE', key: admin })).status).toBe(200);
    expect((await server.call(`/api/models/downloads/${d.id}`, { key: admin })).status).toBe(404);
    expect(server.app.ctx.audit.list({ action: 'model.download_cancel' }).entries.length).toBeGreaterThanOrEqual(3);
  });

  it('registers the model when asked, validated before anything is fetched, and checks a registered file', async () => {
    const bad = await post({ url: src('/ok.gguf'), filename: name(), register: { id: 'test-model' } });
    expect(bad.status).toBe(409); // the id is taken
    expect((await post({ url: src('/ok.gguf'), filename: name(), register: { id: 'no spaces allowed' } })).status).toBe(400);
    expect(fixture.hits).toEqual([]);

    const filename = name();
    const done = await run({ url: src('/ok.gguf'), filename, sha256: SHA, register: { id: 'fetched', parallel: 2, min_replicas: 0, home: [] } });
    expect(done).toMatchObject({ state: 'done', registered: 'fetched' });
    const model = server.app.ctx.config.value.models.llm.find((entry) => entry.id === 'fetched');
    expect(model).toMatchObject({ type: 'llama-server', gguf: file(filename), parallel: 2 });

    const checked = await server.call('/api/models/fetched/checksum', { key: admin, body: { sha256: SHA } });
    expect(checked.json).toEqual({ id: 'fetched', file: file(filename), size: CONTENT.length, sha256: SHA, matches: true });
    expect((await server.call('/api/models/fetched/checksum', { key: admin, body: { sha256: 'b'.repeat(64) } })).json.matches).toBe(false);
    expect((await server.call('/api/models/fetched/checksum', { key: admin, body: {} })).json.matches).toBeNull();
    expect((await server.call('/api/models/test-model/checksum', { key: admin, body: {} })).status).toBe(400); // external: no file
    expect((await server.call('/api/models/nope/checksum', { key: admin, body: {} })).status).toBe(404);
  });

  it('keeps under the bandwidth cap (settings.models.download_max_mb_s) and reports it', async () => {
    server.app.ctx.config.patch({ settings: { models: { download_max_mb_s: 0.5 } } });
    try {
      const started = Date.now();
      const done = await run({ url: src('/ok.gguf'), filename: name(), sha256: SHA });
      expect(done.state).toBe('done');
      // 300 kB at 0.5 MB/s is 600 ms; the first quarter second is a burst allowance.
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      const status = await server.call('/api/watchdog/bandwidth', { key: admin });
      if (status.status === 200) expect(status.json).toMatchObject({ limit_bps: 500_000, max_connections: 2 });
    } finally {
      server.app.ctx.config.patch({ settings: { models: { download_max_mb_s: 0 } } });
    }
  });

  it('is for admins on full listeners only', async () => {
    const body = { url: src('/ok.gguf'), filename: name() };
    for (const [method, path] of [['POST', '/api/models/downloads'], ['GET', '/api/models/downloads'], ['GET', '/api/models/downloads/x'], ['GET', '/api/models/downloads/x/events'], ['DELETE', '/api/models/downloads/x'], ['POST', '/api/models/x/checksum']] as const) {
      const payload = method === 'POST' ? body : undefined;
      expect((await server.call(path, { method, body: payload })).status, `${method} ${path} anonymous`).toBe(401);
      expect((await server.call(path, { method, body: payload, key: llm })).status, `${method} ${path} without admin`).toBe(403);
      expect((await server.call(path, { method, body: payload, key: admin, port: server.publicPort })).status, `${method} ${path} on public-api`).toBe(404);
    }
    expect(fixture.hits).toEqual([]);
  });

  it('stopping the server aborts a transfer and keeps the part file for a resume', async () => {
    const filename = name();
    const started = (await post({ url: src('/slow-stop.gguf'), filename })).json as ModelDownload;
    await waitFor(async () => ((await server.call(`/api/models/downloads/${started.id}`, { key: admin })).json as ModelDownload).bytes > 0, 5000, 'bytes to arrive');
    await server.stopApp();
    expect(statSync(`${file(filename)}.part`).size).toBeGreaterThan(0);
    await waitFor(() => fixture.active === 0, 3000, 'the fixture connection to close');
    await server.restartApp();
    fixture.hits.length = 0;
    const resumed = await run({ url: src('/slow-stop.gguf'), filename, sha256: SHA });
    expect(resumed.state).toBe('done');
    expect(resumed.resumed_from).toBeGreaterThan(0);
    expect(fixture.hits[0]?.ifRange).toBe(ETAG);
  });
});
