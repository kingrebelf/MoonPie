import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import type { ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension, type AgentsExtension } from '../../src/agents/index.js';
import { channelsExtension, type ChannelsExtension, type ChannelsExtensionOptions } from '../../src/channels/index.js';
import type { ServerExtension } from '../../src/context.js';
import type { SchedulerPolicy } from '../../src/llm/policy.js';
import { rawRequest, sessionCookieOf, type CallOptions, type TestResponse } from '../helpers.js';
import type { FakeLlm, RecordedRequest, ScriptedResponse } from '../agents/helpers.js';
import { isAgentTurn } from '../agents/helpers.js';

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Channel tests bind 7712-7719 (the brief's test range; 7700 and the live ports stay untouched). */
export async function channelPort(): Promise<number> {
  for (let port = 7712; port <= 7719; port += 1) if (await portFree(port)) return port;
  throw new Error('no free port in 7712-7719');
}

export interface ChannelServer {
  app: App;
  home: string;
  port: number;
  agents: AgentsExtension;
  channels: ChannelsExtension;
  owner: { cookie: string; csrf: string; id: string };
  logFile: string;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  /** A call as the signed-in owner (cookie + CSRF). */
  owned(path: string, body?: unknown, method?: string): Promise<TestResponse>;
  logs(): string;
  close(): Promise<void>;
}

export interface ChannelServerOptions {
  llmUrl: string;
  channels?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  extension?: Omit<ChannelsExtensionOptions, 'agents'>;
  /** Extra extensions before agents (pool + generators for the media tests). */
  before?: ServerExtension[];
  config?: Partial<ConfigInput>;
  port?: number;
  schedulerPolicy?: SchedulerPolicy;
}

export async function startChannelServer(options: ChannelServerOptions): Promise<ChannelServer> {
  const port = options.port ?? (await channelPort());
  const home = mkdtempSync(join(tmpdir(), 'moonpie-channels-'));
  const config: ConfigInput = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [{ id: 'test-model', type: 'external', url: options.llmUrl.replace(/\/v1\/?$/, ''), slots: 4, upstream_model: 'fake-model' }] },
    agents: { projects: { quota_check_interval_s: 1 }, sessions: { default_mode: 'ask' }, ...options.agents },
    channels: { relay: { edit_interval_ms: 300 }, router: { sticky_s: 0, timeout_s: 10 }, defaults: { messages_per_minute: 600 }, ...options.channels },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, auth: { require_owner_email: false } },
    ...options.config,
  } as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const logFile = join(home, 'test-server.log');
  const logger = pino({ level: 'debug' }, pino.destination({ dest: logFile, sync: true }));
  const agents = agentsExtension();
  const channels = channelsExtension({ agents, ...options.extension, test: { allowAddresses: ['127.0.0.1'], pollTimeoutS: 1, ...options.extension?.test } });
  const app = await createApp({ home, logger, extensions: [...(options.before ?? []), agents, channels], ...(options.schedulerPolicy ? { schedulerPolicy: options.schedulerPolicy } : {}) });
  app.ctx.setup.complete();
  const user = await app.ctx.users.create('owner', 'correct horse battery staple', 'owner');
  await app.start();
  const login = await rawRequest(port, '/api/auth/login', { body: { username: 'owner', password: 'correct horse battery staple' } });
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${login.text}`);
  const owner = { cookie: sessionCookieOf(login), csrf: String(login.json.csrf), id: user.id };
  const server: ChannelServer = {
    app,
    home,
    port,
    agents,
    channels,
    owner,
    logFile,
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    owned: (path, body, method) => rawRequest(port, path, { method: method ?? (body === undefined ? 'GET' : 'POST'), body, session: owner }),
    logs: () => readFileSync(logFile, 'utf8'),
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
  return server;
}

/** Router requests carry its system prompt. */
export function isRouterCall(request: RecordedRequest): boolean {
  return request.system.startsWith('You route a chat message');
}

/** A route tool call for the scripted fake LLM. */
export function route(args: Record<string, unknown>): ScriptedResponse {
  return { toolCalls: [{ name: 'route', arguments: args }] };
}

export interface Scripts {
  /** Router answers, in order; the last repeats. */
  router: (ScriptedResponse | ((request: RecordedRequest) => ScriptedResponse))[];
  /** Agent turns by step. */
  agent: (ScriptedResponse | ((request: RecordedRequest) => ScriptedResponse))[];
}

/** Assistant turns since the last user message: the step within the current run (sessions are continued). */
export function runStep(request: RecordedRequest): number {
  const messages = request.body.messages;
  let lastUser = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user') lastUser = index;
  });
  return messages.slice(lastUser + 1).filter((message) => message.role === 'assistant').length;
}

/** One responder for router calls, agent turns and title requests. */
export function responder(scripts: Scripts): (request: RecordedRequest) => ScriptedResponse {
  let routerIndex = 0;
  return (request) => {
    if (isRouterCall(request)) {
      const step = scripts.router[Math.min(routerIndex, scripts.router.length - 1)];
      routerIndex += 1;
      if (!step) return { content: 'no route scripted' };
      return typeof step === 'function' ? step(request) : step;
    }
    if (!isAgentTurn(request)) return { content: 'Scripted title' };
    const step = scripts.agent[Math.min(runStep(request), scripts.agent.length - 1)];
    if (!step) return { content: 'done' };
    return typeof step === 'function' ? step(request) : step;
  };
}

export type { FakeLlm };
