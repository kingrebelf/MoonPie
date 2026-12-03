import { request, type IncomingHttpHeaders } from 'node:http';
import type { Profile, Project } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerExtension } from '../../src/app.js';
import { ApiError } from '../../src/http/errors.js';
import { login, startTestServer, waitFor, type CallOptions, type TestServer } from '../helpers.js';
import { PROFILES, startFullServer, type FullServer } from './full-server.js';

interface Opened {
  status: number;
  headers: IncomingHttpHeaders;
  /** The body of a refusal; null for a stream that opened (it has no end to wait for). */
  json: { error?: { code: string; message: string }; detail?: string } | null;
  close(): void;
}

/** Open a GET and resolve at the response headers: an open stream stays open until `close()`, a refusal is read to its end. */
function open(port: number, path: string, options: CallOptions = {}): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { accept: 'text/event-stream', ...options.headers };
    if (options.key) headers.authorization = `Bearer ${options.key}`;
    if (options.ip) Object.assign(headers, { 'cf-connecting-ip': options.ip, 'x-forwarded-for': options.ip });
    if (options.session) headers.cookie = options.session.cookie;
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers, agent: false }, (res) => {
      const base = { status: res.statusCode ?? 0, headers: res.headers, close: () => req.destroy() };
      res.on('error', () => undefined);
      if (res.statusCode === 200 && String(res.headers['content-type']).startsWith('text/event-stream')) {
        res.resume();
        resolve({ ...base, json: null });
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let json: Opened['json'] = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Opened['json'];
        } catch {
          json = null;
        }
        resolve({ ...base, json });
      });
    });
    req.on('error', (error) => reject(error));
    req.end();
  });
}

const PER_CREDENTIAL = 'too many streams are open with this credential (limit 2); close one and try again';
const PER_IP = 'too many streams are open from this address (limit 3); close one and try again';

/** Streams with nothing behind them: one public, one behind a scope, one that fails before it opens, one with its own error shape. */
const testStreams: ServerExtension = {
  name: 'test-streams',
  register(ctx) {
    const sse = (rc: Parameters<Parameters<typeof ctx.routes.add>[0]['handler']>[0]): void => {
      rc.reply.hijack();
      rc.reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' });
      rc.reply.raw.write(': open\n\n');
    };
    ctx.routes.add({ method: 'GET', path: '/api/test/public-stream', profiles: ['full'], auth: 'public', stream: true, handler: sse });
    ctx.routes.add({ method: 'GET', path: '/api/test/stream', profiles: ['full', 'public-api'], auth: { scope: 'llm' }, stream: true, handler: sse });
    ctx.routes.add({
      method: 'GET', path: '/api/test/broken-stream', profiles: ['full'], auth: { scope: 'llm' }, stream: true,
      handler: () => {
        throw new ApiError(404, 'not_found', 'nothing to stream');
      },
    });
    ctx.routes.add({ method: 'GET', path: '/api/test/legacy-stream', profiles: ['full'], auth: { scope: 'llm' }, stream: true, renderError: (error) => ({ body: { detail: error.message } }), handler: sse });
    ctx.routes.add({ method: 'GET', path: '/v1/test/openai-stream', profiles: ['full'], auth: { scope: 'llm' }, stream: true, dialect: 'openai', handler: sse });
  },
};

describe('open streams are bounded per credential and per address', () => {
  let server: TestServer;
  let keyA: string;
  let keyB: string;
  let idA: string;
  const held: Opened[] = [];
  const hold = async (path: string, options: CallOptions = {}): Promise<Opened> => {
    const stream = await open(options.port ?? server.port, path, options);
    held.push(stream);
    return stream;
  };
  const closeAll = async (): Promise<void> => {
    for (const stream of held.splice(0)) stream.close();
    await waitFor(() => Object.keys(server.app.ctx.streams.snapshot()).length === 0, 5000, 'every slot to be released');
  };

  beforeAll(async () => {
    server = await startTestServer({ app: { extensions: [testStreams] }, config: { settings: { limits: { streams_per_credential: 2, streams_per_ip: 3 } } } });
    const a = server.createKey({ name: 'a' });
    keyA = a.key;
    idA = a.api_key.id;
    keyB = server.createKey({ name: 'b' }).key;
  });
  afterAll(async () => {
    for (const stream of held) stream.close();
    await server.close();
  });

  it('answers the stream over the limit with 429 before it opens, and frees the slot when a stream closes', async () => {
    const first = await hold('/api/test/stream', { key: keyA });
    const second = await hold('/api/test/stream', { key: keyA });
    expect([first.status, second.status]).toEqual([200, 200]);
    const third = await open(server.port, '/api/test/stream', { key: keyA });
    expect(third.status).toBe(429);
    expect(third.headers['retry-after']).toBe('5');
    expect(third.headers['content-type']).toContain('application/json');
    expect(third.json).toEqual({ error: { code: 'rate_limited', message: PER_CREDENTIAL } });
    // Ordinary requests with the same key are not streams and are not affected.
    expect((await server.call('/v1/models', { key: keyA })).status).toBe(200);
    expect(server.app.ctx.streams.snapshot()).toEqual({ [`key:${idA}`]: 2, 'ip:127.0.0.1': 2 });

    first.close();
    await waitFor(() => server.app.ctx.streams.count(`key:${idA}`) === 1, 5000, 'the closed stream to give its slot back');
    expect((await hold('/api/test/stream', { key: keyA })).status).toBe(200);
    expect((await open(server.port, '/api/test/stream', { key: keyA })).status).toBe(429);
    await closeAll();
  });

  it('follows the credential across addresses and listeners', async () => {
    await hold('/api/test/stream', { key: keyA, ip: '198.51.100.1' });
    await hold('/api/test/stream', { key: keyA, ip: '198.51.100.2', port: server.publicPort });
    const third = await open(server.port, '/api/test/stream', { key: keyA, ip: '198.51.100.3' });
    expect(third.status).toBe(429);
    expect(third.json?.error?.message).toBe(PER_CREDENTIAL);
    await closeAll();
  });

  it('limits another credential from the same address by the per-address cap', async () => {
    await hold('/api/test/stream', { key: keyA });
    await hold('/api/test/stream', { key: keyA });
    // Key B has both of its own slots free, but the address has one left.
    expect((await hold('/api/test/stream', { key: keyB })).status).toBe(200);
    const refused = await open(server.port, '/api/test/stream', { key: keyB });
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('5');
    expect(refused.json).toEqual({ error: { code: 'rate_limited', message: PER_IP } });
    // The same key from somewhere else still has a slot.
    expect((await hold('/api/test/stream', { key: keyB, ip: '203.0.113.50' })).status).toBe(200);
    await closeAll();
  });

  it('counts streams without a credential by address only', async () => {
    // Three anonymous streams: more than the per-credential limit of 2, which does not apply to them.
    for (let i = 0; i < 3; i += 1) expect((await hold('/api/test/public-stream')).status).toBe(200);
    expect(server.app.ctx.streams.snapshot()).toEqual({ 'ip:127.0.0.1': 3 });
    const refused = await open(server.port, '/api/test/public-stream');
    expect(refused.status).toBe(429);
    expect(refused.json).toEqual({ error: { code: 'rate_limited', message: PER_IP } });
    expect((await hold('/api/test/public-stream', { ip: '2001:db8::1' })).status).toBe(200);
    await closeAll();
  });

  it('names the credential a public route was sent (routes that authenticate in their handler), key or session', async () => {
    await hold('/api/test/public-stream', { key: keyA, ip: '198.51.100.1' });
    await hold('/api/test/public-stream', { key: keyA, ip: '198.51.100.2' });
    expect((await open(server.port, '/api/test/public-stream', { key: keyA, ip: '198.51.100.3' })).json?.error?.message).toBe(PER_CREDENTIAL);
    // A wrong key is nobody: counted by address.
    expect((await hold('/api/test/public-stream', { key: 'mp_wrongkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', ip: '198.51.100.3' })).status).toBe(200);
    expect(server.app.ctx.streams.count('ip:198.51.100.3')).toBe(1);
    await closeAll();

    const owner = await server.app.ctx.users.create('owner', 'a-long-enough-password', 'owner');
    const session = await login(server, 'owner', 'a-long-enough-password');
    await hold('/api/test/stream', { session, ip: '198.51.100.1' });
    await hold('/api/test/public-stream', { session, ip: '198.51.100.2' });
    expect(server.app.ctx.streams.count(`user:${owner.id}`)).toBe(2);
    const refused = await open(server.port, '/api/test/stream', { session, ip: '198.51.100.3' });
    expect(refused.status).toBe(429);
    expect(refused.json?.error?.message).toBe(PER_CREDENTIAL);
    await closeAll();
  });

  it('gives the slot back when the route fails before the stream opens, and takes none for a refused credential', async () => {
    for (let i = 0; i < 5; i += 1) expect((await open(server.port, '/api/test/broken-stream', { key: keyA })).status).toBe(404);
    for (let i = 0; i < 5; i += 1) expect((await open(server.port, '/api/test/stream')).status).toBe(401);
    await waitFor(() => Object.keys(server.app.ctx.streams.snapshot()).length === 0, 5000, 'the slots of failed requests');
    expect((await hold('/api/test/stream', { key: keyA })).status).toBe(200);
    await closeAll();
  });

  it('refuses in the error shape of the route', async () => {
    await hold('/api/test/stream', { key: keyA });
    await hold('/api/test/stream', { key: keyA });
    const legacy = await open(server.port, '/api/test/legacy-stream', { key: keyA });
    expect(legacy.status).toBe(429);
    expect(legacy.headers['retry-after']).toBe('5');
    expect(legacy.json).toEqual({ detail: PER_CREDENTIAL });
    const openai = await open(server.port, '/v1/test/openai-stream', { key: keyA });
    expect(openai.status).toBe(429);
    expect(openai.json?.error).toMatchObject({ message: PER_CREDENTIAL, code: 'rate_limited' });
    await closeAll();
  });

  it('applies a changed limit at once, and 0 lifts it', async () => {
    const patch = (limits: Record<string, number>): void => void server.app.ctx.config.patch({ settings: { limits } });
    try {
      patch({ streams_per_credential: 1 });
      await hold('/api/test/stream', { key: keyA });
      expect((await open(server.port, '/api/test/stream', { key: keyA })).json?.error?.message).toContain('(limit 1)');
      patch({ streams_per_credential: 0, streams_per_ip: 0 });
      for (let i = 0; i < 6; i += 1) expect((await hold('/api/test/stream', { key: keyA })).status).toBe(200);
    } finally {
      patch({ streams_per_credential: 2, streams_per_ip: 3 });
      await closeAll();
    }
  });

  it('releases every slot when the server stops with streams open', async () => {
    await hold('/api/test/stream', { key: keyA });
    await hold('/api/test/public-stream');
    const streams = server.app.ctx.streams;
    // Stopping waits for running requests (these never finish), then closes their sockets.
    await server.stopApp();
    await waitFor(() => Object.keys(streams.snapshot()).length === 0, 5000, 'the slots of streams cut by the shutdown');
    held.length = 0;
    await server.restartApp();
  });
});

describe('every stream route of the real server is bounded', () => {
  let server: FullServer;
  const held: { close(): void }[] = [];
  beforeAll(async () => {
    server = await startFullServer({ settings: { limits: { streams_per_credential: 2, streams_per_ip: 3 } } });
  });
  afterAll(async () => {
    for (const stream of held) stream.close();
    await server.close();
  });
  const drained = (): Promise<void> => waitFor(() => Object.keys(server.app.ctx.streams.snapshot()).length === 0, 5000, 'every slot to be released');

  it('flags exactly the event-stream routes, on every profile that serves them', () => {
    const flagged = new Set<string>();
    for (const profile of PROFILES) for (const def of server.app.ctx.routes.forProfile(profile)) if (def.stream) flagged.add(`${profile} ${def.method} ${def.path}`);
    const studios = PROFILES.filter((profile) => profile.startsWith('studio:'));
    expect([...flagged].sort()).toEqual(
      [
        'full GET /api/monitor/stream',
        'full GET /api/pool/events',
        'full GET /api/oven/events',
        'full GET /api/models/downloads/:id/events',
        'full GET /api/admin/queue/events',
        // public-ui serves every non-admin stream of full (the admin queue, model downloads and logs are not on it).
        'public-ui GET /api/monitor/stream',
        'public-ui GET /api/pool/events',
        'public-ui GET /api/oven/events',
        ...(['full', 'public-ui', 'public-api'] as Profile[]).flatMap((profile) => [`${profile} GET /api/sessions/:id/events`, `${profile} GET /api/fleets/:id/events`, `${profile} GET /v1/jobs/:id/events`, `${profile} GET /v1/training/runs/:id/metrics`]),
        ...studios.flatMap((profile) => [`${profile} GET /v1/jobs/:id/events`, `${profile} GET /api/studio/v1/jobs/:id/events`]),
      ].sort(),
    );
    // A new subscription route has to be flagged: by convention they end in /events or /stream.
    for (const def of server.app.ctx.routes.list()) if (def.method === 'GET' && /\/(events|stream)$/.test(def.path)) expect(def.stream, `${def.method} ${def.path}`).toBe(true);
  });

  it('bounds the pool event stream (a real route) per key and per address', async () => {
    const key = server.createKey({ name: 'watcher', scopes: ['monitor:read'] }).key;
    const other = server.createKey({ name: 'other', scopes: ['monitor:read'] }).key;
    const port = server.ports.full;
    const first = await open(port, '/api/pool/events', { key });
    const second = await open(port, '/api/pool/events', { key });
    held.push(first, second);
    expect([first.status, second.status]).toEqual([200, 200]);
    const third = await open(port, '/api/pool/events', { key });
    expect(third.status).toBe(429);
    expect(third.headers['retry-after']).toBe('5');
    expect(third.json).toEqual({ error: { code: 'rate_limited', message: PER_CREDENTIAL } });
    const fromOther = await open(port, '/api/pool/events', { key: other });
    held.push(fromOther);
    expect(fromOther.status).toBe(200);
    expect((await open(port, '/api/pool/events', { key: other })).json).toEqual({ error: { code: 'rate_limited', message: PER_IP } });
    first.close();
    await waitFor(() => server.app.ctx.streams.count('ip:127.0.0.1') === 2, 5000, 'the slot to come back');
    const again = await open(port, '/api/pool/events', { key: other });
    held.push(again);
    expect(again.status).toBe(200);
    for (const stream of held.splice(0)) stream.close();
    await drained();
  });

  it('bounds job event streams on the unified surface and on a studio listener, before the job is even looked up', async () => {
    const key = server.createKey({ name: 'studio', scopes: ['images'] }).key;
    const watcher = server.createKey({ name: 'watcher-2', scopes: ['monitor:read', 'images'] }).key;
    const a = await open(server.ports.full, '/api/pool/events', { key: watcher });
    const b = await open(server.ports.full, '/api/pool/events', { key: watcher });
    held.push(a, b);
    // With slots free an unknown job is a 404 (and its slot comes straight back); with none it is a 429.
    for (const [profile, path] of [['full', '/v1/jobs/nope/events'], ['public-api', '/v1/jobs/nope/events'], ['studio:images', '/v1/jobs/nope/events'], ['studio:images', '/api/studio/v1/jobs/nope/events']] as const) {
      expect((await open(server.ports[profile], path, { key })).status, `${profile} ${path}`).toBe(404);
      const refused = await open(server.ports[profile], path, { key: watcher });
      expect(refused.status, `${profile} ${path}`).toBe(429);
      expect(refused.headers['retry-after'], `${profile} ${path}`).toBe('5');
      expect(JSON.stringify(refused.json), `${profile} ${path}`).toContain(PER_CREDENTIAL);
    }
    for (const stream of held.splice(0)) stream.close();
    await drained();
  });

  it('bounds WebSockets with the same limiter: 429 instead of the handshake, and a closed socket frees its slot', async () => {
    const created = server.createKey({ name: 'desktop', scopes: ['projects', 'monitor:read'] });
    const port = server.ports.full;
    const made = await server.call('full', '/api/projects', { key: created.key, body: { name: 'Streams' } });
    expect(made.status).toBe(201);
    const project = made.json as Project;
    const connect = (key = created.key): Promise<{ status: number; retryAfter?: string; body?: string; ws?: WebSocket }> =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/projects/${project.id}/workspace`, { headers: { authorization: `Bearer ${key}` } });
        ws.once('open', () => resolve({ status: 101, ws }));
        ws.once('unexpected-response', (_req, res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, retryAfter: String(res.headers['retry-after']), body: Buffer.concat(chunks).toString('utf8') }));
        });
        ws.on('error', () => undefined);
      });
    const subject = `key:${created.api_key.id}`;
    // One event stream and one socket: both kinds of connection share the credential's two slots.
    const sse = await open(port, '/api/pool/events', { key: created.key });
    held.push(sse);
    const socket = await connect();
    expect(socket.status).toBe(101);
    expect(server.app.ctx.streams.count(subject)).toBe(2);
    const refused = await connect();
    expect(refused.status).toBe(429);
    expect(refused.retryAfter).toBe('5');
    expect(JSON.parse(refused.body ?? '{}')).toEqual({ error: { code: 'rate_limited', message: PER_CREDENTIAL } });
    // A refused handshake holds nothing, and neither does one that fails authentication.
    expect((await connect('mp_wrongkey_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status).toBe(401);
    expect(server.app.ctx.streams.count('ip:127.0.0.1')).toBe(2);

    socket.ws?.close();
    await waitFor(() => server.app.ctx.streams.count(subject) === 1, 5000, 'the closed socket to give its slot back');
    const again = await connect();
    expect(again.status).toBe(101);
    again.ws?.terminate();
    sse.close();
    held.length = 0;
    await drained();
  });
});
