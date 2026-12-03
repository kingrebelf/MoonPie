import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentStreamEvent, ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension, type AgentsExtension, type AgentsExtensionOptions, type AgentsServices } from '../../src/agents/index.js';
import { rawRequest, type CallOptions, type TestResponse } from '../helpers.js';

/** The subset of the harness' scripted fake LLM (packages/harness/test/helpers/fake-llm.ts) these tests use. */
export interface ScriptedResponse {
  content?: string;
  reasoning?: string;
  toolCalls?: { name: string; arguments: Record<string, unknown> | string; id?: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number } | null;
  status?: number;
  delayMs?: number;
  chunkDelayMs?: number;
  hang?: boolean;
}
export interface RecordedRequest {
  index: number;
  body: { model: string; messages: { role: string; content: unknown; tool_calls?: unknown[] }[]; tools?: { function: { name: string } }[]; [field: string]: unknown };
  headers: Record<string, string | string[] | undefined>;
  lastUser: string;
  system: string;
}
export interface FakeLlm {
  url: string;
  requests: RecordedRequest[];
  responder: ((request: RecordedRequest) => ScriptedResponse | Promise<ScriptedResponse>) | null;
  active: number;
  maxActive: number;
  start(): Promise<FakeLlm>;
  close(): Promise<void>;
}

/** The harness' own fake LLM, loaded from its test helpers (outside this package's TypeScript root). */
export async function startFakeLlm(): Promise<FakeLlm> {
  const file = new URL('../../../../packages/harness/test/helpers/fake-llm.ts', import.meta.url).href;
  const module = (await import(/* @vite-ignore */ file)) as { FakeLlmServer: new () => FakeLlm };
  return new module.FakeLlmServer().start();
}

/** How many assistant turns a request already contains: the step of a scripted conversation. */
export function stepOf(request: RecordedRequest): number {
  return request.body.messages.filter((message) => message.role === 'assistant').length;
}

/** Title and summary calls carry no tools; agent turns do. */
export function isAgentTurn(request: RecordedRequest): boolean {
  return Array.isArray(request.body.tools) && request.body.tools.length > 0;
}

/** Answer agent turns from `steps` (by step number); anything else (title requests) gets a short text. */
export function script(steps: (ScriptedResponse | ((request: RecordedRequest) => ScriptedResponse))[]): (request: RecordedRequest) => ScriptedResponse {
  return (request) => {
    if (!isAgentTurn(request)) return { content: 'Scripted title' };
    const step = steps[Math.min(stepOf(request), steps.length - 1)] as ScriptedResponse | ((request: RecordedRequest) => ScriptedResponse);
    return typeof step === 'function' ? step(request) : step;
  };
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Agent tests bind only 7740-7749 on this machine. */
export async function agentPort(): Promise<number> {
  for (let port = 7740; port <= 7749; port += 1) if (await portFree(port)) return port;
  throw new Error('no free port in 7740-7749');
}

export interface AgentServer {
  app: App;
  home: string;
  port: number;
  base: string;
  extension: AgentsExtension;
  services: AgentsServices;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input?: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  restart(): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentServerOptions {
  /** Upstream of the `test-model` (a fake, or the real dev model). */
  llmUrl: string;
  upstreamModel?: string;
  slots?: number;
  agents?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  extension?: AgentsExtensionOptions;
  home?: string;
}

export async function startAgentServer(options: AgentServerOptions): Promise<AgentServer> {
  const port = await agentPort();
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'moonpie-agents-'));
  mkdirSync(home, { recursive: true });
  const config: ConfigInput = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [{ id: 'test-model', type: 'external', url: options.llmUrl.replace(/\/v1\/?$/, ''), slots: options.slots ?? 4, upstream_model: options.upstreamModel ?? 'fake-model' }] },
    agents: { projects: { quota_check_interval_s: 1 }, ...options.agents },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, ...options.settings },
  } as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const extension = agentsExtension(options.extension);
  let app = await createApp({ home, log: { destination: 'silent' }, extensions: [extension] });
  app.ctx.setup.complete();
  await app.start();
  const server: AgentServer = {
    app,
    home,
    port,
    base: `http://127.0.0.1:${port}`,
    extension,
    get services() {
      if (!extension.services) throw new Error('the agents extension is not running');
      return extension.services;
    },
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    createKey: (input = {}) => server.app.ctx.keys.create({ name: 'agent-test', scopes: ['agents', 'projects', 'llm'], ...input } as ApiKeyCreate, 'system'),
    stop: () => app.stop(),
    restart: async () => {
      await app.stop();
      app = await createApp({ home, log: { destination: 'silent' }, extensions: [extension] });
      server.app = app;
      await app.start();
    },
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
  return server;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 10_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export interface SseClient {
  events: { id: string | null; event: string; data: AgentStreamEvent }[];
  status: Promise<number>;
  /** Resolves with the first event matching `match`, including ones already received. */
  next(match: (event: AgentStreamEvent) => boolean, timeoutMs?: number, what?: string): Promise<AgentStreamEvent>;
  lastId(): string | null;
  close(): void;
}

/** A real SSE client over fetch: parses `id:`, `event:` and `data:` like a browser's EventSource. */
export function openSse(url: string, key: string, headers: Record<string, string> = {}): SseClient {
  const controller = new AbortController();
  const events: SseClient['events'] = [];
  let lastId: string | null = null;
  let resolveStatus!: (status: number) => void;
  const status = new Promise<number>((resolve) => (resolveStatus = resolve));
  void (async () => {
    try {
      const response = await fetch(url, { headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream', ...headers }, signal: controller.signal });
      resolveStatus(response.status);
      if (!response.body) return;
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          let id: string | null = null;
          let event = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (data.length === 0) continue;
          if (id !== null) lastId = id;
          events.push({ id, event, data: JSON.parse(data.join('\n')) as AgentStreamEvent });
        }
      }
    } catch {
      resolveStatus(0);
    }
  })();
  return {
    events,
    status,
    lastId: () => lastId,
    close: () => controller.abort(),
    async next(match, timeoutMs = 15_000, what = 'an SSE event') {
      let seen = 0;
      const found = await waitFor(() => {
        for (; seen < events.length; seen += 1) {
          const candidate = (events[seen] as SseClient['events'][number]).data;
          if (match(candidate)) return candidate;
        }
        return null;
      }, timeoutMs, what);
      return found;
    },
  };
}

/** Is the real dev model up? Live tests are skipped when it is not. */
export async function devModelAvailable(url = 'http://127.0.0.1:18500'): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}
