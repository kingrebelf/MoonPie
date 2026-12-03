import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension, type AgentsExtension } from '../../src/agents/index.js';
import { webhooksExtension, type WebhooksExtension, type WebhooksExtensionOptions } from '../../src/webhooks/index.js';
import { rawRequest, type CallOptions, type TestResponse } from '../helpers.js';

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Webhook tests bind only 7800-7809 on this machine. */
async function webhookPort(): Promise<number> {
  for (let port = 7800; port <= 7809; port += 1) if (await portFree(port)) return port;
  throw new Error('no free port in 7800-7809');
}

export interface WebhookServer {
  app: App;
  port: number;
  agents: AgentsExtension;
  webhooks: WebhooksExtension;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input?: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  close(): Promise<void>;
}

export async function startWebhookServer(options: { llmUrl?: string; webhooks?: Record<string, unknown>; test?: WebhooksExtensionOptions['test'] } = {}): Promise<WebhookServer> {
  const port = await webhookPort();
  const home = mkdtempSync(join(tmpdir(), 'moonpie-webhooks-'));
  const config = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [{ id: 'test-model', type: 'external', url: (options.llmUrl ?? 'http://127.0.0.1:9').replace(/\/v1\/?$/, ''), slots: 8, upstream_model: 'fake-model' }] },
    agents: { projects: { quota_check_interval_s: 1 } },
    webhooks: { ...options.webhooks },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, network: { trusted_proxies: ['127.0.0.1', '::1'] } },
  } as unknown as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const agents = agentsExtension();
  const webhooks = webhooksExtension({ agents, test: options.test });
  const app = await createApp({ home, log: { destination: 'silent' }, extensions: [agents, webhooks] });
  app.ctx.setup.complete();
  await app.start();
  return {
    app,
    port,
    agents,
    webhooks,
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    createKey: (input = {}) => app.ctx.keys.create({ name: 'webhook-test', scopes: ['agents', 'projects', 'llm'], ...input } as ApiKeyCreate, 'system'),
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
