import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput, RunnerClock } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension, type AgentsExtension } from '../../src/agents/index.js';
import { schedulesExtension, type SchedulesExtension, type SchedulesExtensionOptions } from '../../src/schedules/index.js';
import { rawRequest, type CallOptions, type TestResponse } from '../helpers.js';

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Schedule tests bind only 7790-7799 on this machine. */
export async function schedulePort(taken: Set<number> = new Set()): Promise<number> {
  for (let port = 7790; port <= 7799; port += 1) {
    if (taken.has(port)) continue;
    if (await portFree(port)) {
      taken.add(port);
      return port;
    }
  }
  throw new Error('no free port in 7790-7799');
}

/** A simulated clock for the runner: timers fire only when the test advances time. Agents keep real time. */
export class TestClock implements RunnerClock {
  private seq = 0;
  private timers: { at: number; id: number; fn: () => void }[] = [];
  constructor(public t: number) {}
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ at: this.t + Math.max(0, ms), id, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }
  /** Move time forward, firing due timers in order. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

export interface ScheduleServer {
  app: App;
  home: string;
  port: number;
  agents: AgentsExtension;
  schedules: SchedulesExtension;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input?: Partial<ApiKeyCreate>, createdBy?: string): { key: string; api_key: ApiKey };
  restart(): Promise<void>;
  close(): Promise<void>;
}

export async function startScheduleServer(options: {
  llmUrl: string;
  agents?: Record<string, unknown>;
  schedules?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  test?: SchedulesExtensionOptions['test'];
}): Promise<ScheduleServer> {
  const port = await schedulePort();
  const home = mkdtempSync(join(tmpdir(), 'moonpie-schedules-'));
  const config = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [{ id: 'test-model', type: 'external', url: options.llmUrl.replace(/\/v1\/?$/, ''), slots: 8, upstream_model: 'fake-model' }] },
    agents: { projects: { quota_check_interval_s: 1 }, ...options.agents },
    schedules: { ...options.schedules },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, ...options.settings },
  } as unknown as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const agents = agentsExtension();
  const schedules = schedulesExtension({ agents, test: options.test });
  let app = await createApp({ home, log: { destination: 'silent' }, extensions: [agents, schedules] });
  app.ctx.setup.complete();
  await app.start();
  const server: ScheduleServer = {
    app,
    home,
    port,
    agents,
    schedules,
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    createKey: (input = {}, createdBy = 'system') => server.app.ctx.keys.create({ name: 'schedule-test', scopes: ['agents', 'projects', 'llm'], ...input } as ApiKeyCreate, createdBy),
    restart: async () => {
      await app.stop();
      app = await createApp({ home, log: { destination: 'silent' }, extensions: [agents, schedules] });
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
