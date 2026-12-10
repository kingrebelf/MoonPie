import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App, type AppOptions } from '../src/app.js';
import { startFakeLlama, type FakeLlama, type FakeLlamaOptions } from './fake-llama.mjs';

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Ports of the web end-to-end server (`apps/web/e2e/real-server.mjs`, `E2E_PORT_BASE` 7720 and the next ones). */
const WEB_E2E_PORTS = [7720, 7731] as const;

/**
 * A free loopback port in 7710-7749 (tests must stay inside 77xx on this machine), never one of 7720-7731: those
 * are the web end-to-end server's, which may be between two runs (its ports free for a moment).
 */
export async function freePort(taken: Set<number> = new Set()): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const port = 7710 + Math.floor(Math.random() * 40);
    if (port >= WEB_E2E_PORTS[0] && port <= WEB_E2E_PORTS[1]) continue;
    if (!taken.has(port) && (await portFree(port))) {
      taken.add(port);
      return port;
    }
  }
  throw new Error('no free port in 7710-7749');
}

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'moonpie-test-'));
}

export interface TestResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  /** Parsed JSON body, or null when the body is not JSON. */
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  raw: Buffer;
}

export interface CallOptions {
  method?: string;
  key?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Port override (another listener). */
  port?: number;
  /** Client address to present (as `CF-Connecting-IP`, which these test servers trust from loopback peers). */
  ip?: string;
  /** Session cookie value and CSRF token. */
  session?: { cookie: string; csrf?: string };
}

export interface TestServer {
  app: App;
  home: string;
  port: number;
  publicPort: number;
  base: string;
  fake: FakeLlama;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  /** Stop the server but keep the data directory and the fake upstream (for restart tests). */
  stopApp(): Promise<void>;
  /** Start a fresh server process-equivalent on the same data directory. */
  restartApp(): Promise<void>;
  close(): Promise<void>;
}

export interface TestServerOptions {
  fake?: FakeLlamaOptions;
  config?: ConfigInput;
  app?: Partial<AppOptions>;
  /** Public id of the fake-backed model (default `test-model`; the upstream calls itself `fake-model`). */
  modelId?: string;
  setupComplete?: boolean;
}

/** Low-level request with node:http, so tests see exact bytes and headers (fetch would hide some). */
export function rawRequest(port: number, path: string, options: CallOptions = {}): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? null : Buffer.isBuffer(options.body) ? options.body : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    const headers: Record<string, string | number> = { ...options.headers };
    if (options.key) headers.authorization = `Bearer ${options.key}`;
    if (options.ip) {
      // The test client plays a trusted proxy (`127.0.0.1` in trusted_proxies), which is believed through
      // X-Forwarded-For only; CF-Connecting-IP is sent too, for tests that make the client the tunnel.
      headers['cf-connecting-ip'] = options.ip;
      if (!('x-forwarded-for' in headers)) headers['x-forwarded-for'] = options.ip;
      if (!('x-forwarded-proto' in headers)) headers['x-forwarded-proto'] = 'https';
    }
    if (options.session) {
      headers.cookie = options.session.cookie;
      if (options.session.csrf) headers['x-moonpie-csrf'] = options.session.csrf;
    }
    if (payload && !('content-type' in headers)) headers['content-type'] = 'application/json';
    if (payload) headers['content-length'] = payload.length;
    const req = httpRequest({ host: '127.0.0.1', port, path, method: options.method ?? (payload ? 'POST' : 'GET'), headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json, raw });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const taken = new Set<number>();
  const port = await freePort(taken);
  const publicPort = await freePort(taken);
  const fake = await startFakeLlama(options.fake);
  const home = tempHome();
  const modelId = options.modelId ?? 'test-model';
  const config: ConfigInput = {
    ...options.config,
    // Every test client is 127.0.0.1; do not let one test's deliberate failures throttle the next.
    settings: {
      ...options.config?.settings,
      limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0, ...options.config?.settings?.limits },
      // The test client plays a trusted proxy: its X-Forwarded-For names the client (`options.ip`).
      network: { trusted_proxies: ['127.0.0.1', '::1'], ...options.config?.settings?.network },
      // The fake upstream streams as many tokens as `max_tokens` asks for (up to 10,000); the 96k default reply length
      // would make every request without a limit stream that much. test/integration/default-max-tokens.test.ts sets it.
      llm: { default_max_tokens: 0, ...options.config?.settings?.llm },
    },
    listeners: options.config?.listeners ?? [
      { name: 'main', host: '127.0.0.1', port, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: publicPort, profile: 'public-api' },
    ],
    models: options.config?.models ?? {
      llm: [{ id: modelId, type: 'external', url: fake.url, slots: fake.state.config.slots, upstream_model: 'fake-model', aliases: ['test-alias'] }],
    },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  let app = await createApp({ home, log: { destination: 'silent' }, ...options.app });
  if (options.setupComplete !== false) app.ctx.setup.complete();
  await app.start();

  const server: TestServer = {
    app,
    home,
    port,
    publicPort,
    base: `http://127.0.0.1:${port}`,
    fake,
    call: (path, callOptions = {}) => rawRequest(callOptions.port ?? port, path, callOptions),
    createKey: (input) => server.app.ctx.keys.create({ name: 'test', scopes: ['llm'], ...input }, 'system'),
    stopApp: () => app.stop(),
    restartApp: async () => {
      app = await createApp({ home, log: { destination: 'silent' }, ...options.app });
      server.app = app;
      await app.start();
    },
    close: async () => {
      await app.stop();
      await fake.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
  return server;
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Open a streaming request and collect bytes as they arrive. `abort()` drops the connection like a client that left. */
export function openStream(port: number, path: string, options: CallOptions = {}): {
  headers: Promise<{ status: number; headers: IncomingHttpHeaders }>;
  done: Promise<string>;
  text(): string;
  abort(): void;
} {
  const payload = Buffer.from(JSON.stringify(options.body ?? {}));
  const headers: Record<string, string | number> = { 'content-type': 'application/json', 'content-length': payload.length, ...options.headers };
  if (options.key) headers.authorization = `Bearer ${options.key}`;
  let collected = '';
  let resolveHeaders!: (value: { status: number; headers: IncomingHttpHeaders }) => void;
  let resolveDone!: (value: string) => void;
  const headersPromise = new Promise<{ status: number; headers: IncomingHttpHeaders }>((resolve) => (resolveHeaders = resolve));
  const done = new Promise<string>((resolve) => (resolveDone = resolve));
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
    resolveHeaders({ status: res.statusCode ?? 0, headers: res.headers });
    res.on('data', (chunk: Buffer) => (collected += chunk.toString('utf8')));
    res.on('end', () => resolveDone(collected));
    res.on('error', () => resolveDone(collected));
    res.on('close', () => resolveDone(collected));
  });
  req.on('error', () => resolveDone(collected));
  req.end(payload);
  return { headers: headersPromise, done, text: () => collected, abort: () => req.destroy() };
}

/** The `name=value` pair of the session cookie from a response, ready to send back. */
export function sessionCookieOf(response: TestResponse): string {
  const header = response.headers['set-cookie']?.find((cookie) => cookie.startsWith('moonpie_session='));
  if (!header) throw new Error('the response set no session cookie');
  return header.split(';')[0] as string;
}

export async function login(
  server: TestServer,
  username: string,
  password: string,
  extra: { totp?: string; ip?: string } = {},
): Promise<{ cookie: string; csrf: string }> {
  const response = await server.call('/api/auth/login', { body: { username, password, totp: extra.totp }, ip: extra.ip });
  if (response.status !== 200) throw new Error(`login failed: ${response.status} ${response.text}`);
  return { cookie: sessionCookieOf(response), csrf: response.json.csrf as string };
}

export const CHAT = { messages: [{ role: 'user', content: 'hi' }], max_tokens: 3 };
