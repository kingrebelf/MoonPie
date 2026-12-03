import { ChannelsConfigSchema, type ChannelsConfig, type ServiceStatus } from '@moonpie/shared';
import type { AgentsExtension } from '../agents/index.js';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { ApiError } from '../http/errors.js';
import { monitorHooks } from '../monitor/hooks.js';
import { randomId } from '../util/crypto.js';
import { nowS } from '../util/misc.js';
import { guardedFetch, type Resolver } from '../util/ssrf.js';
import { AgentsBridge, type Actor } from './bridge.js';
import type { Connector } from './connector.js';
import { DiscordConnector } from './discord.js';
import { channelHooks } from './hooks.js';
import { InProcessApi } from './inprocess.js';
import { MatrixConnector } from './matrix.js';
import { ChannelMedia } from './media.js';
import type { Complete } from './router.js';
import { channelRoutes } from './routes.js';
import { ChannelService } from './service.js';
import { SlackConnector } from './slack.js';
import { ChannelStore, type ConnectorRow } from './store.js';
import { TelegramConnector } from './telegram.js';

export interface ChannelsExtensionOptions {
  /** The agents extension (for sessions); without it, chats can only use commands that need no agent. */
  agents?: AgentsExtension | null;
  /** The generators extension (media shortcuts, voice notes). */
  generators?: GeneratorsExtension | null;
  /** Test hooks. Never derived from request data or config. */
  test?: {
    /** Addresses attachment downloads treat as public (a local fake platform). */
    allowAddresses?: readonly string[];
    resolver?: Resolver;
    /** Telegram long-poll timeout (seconds) and Matrix sync timeout. */
    pollTimeoutS?: number;
    /** Replace the connector of a row (a scripted fake). */
    factory?: (row: ConnectorRow) => Connector | null;
  };
}

export interface ChannelsExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: ChannelService | null;
}

let warned: unknown = null;

/** The validated `config.channels` section; an invalid edit keeps the defaults (and is logged once). */
export function channelsConfig(ctx: Pick<AppContext, 'config' | 'log'>): ChannelsConfig {
  const raw: unknown = (ctx.config.value as { channels?: unknown }).channels;
  const parsed = ChannelsConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.channels is invalid; using the defaults');
  }
  return ChannelsConfigSchema.parse({});
}

const DEFAULT_API: Record<ConnectorRow['platform'], string> = {
  telegram: 'https://api.telegram.org',
  discord: 'https://discord.com/api/v10',
  slack: 'https://slack.com/api',
  matrix: '',
};

/**
 * Chat connectors: Telegram, Discord, Slack and Matrix (docs/CHANNELS.md). Wired in `src/extensions.ts` after the
 * agents and generators extensions, which it uses in process.
 */
export function channelsExtension(options: ChannelsExtensionOptions = {}): ChannelsExtension {
  let onConfigChange: (() => void) | null = null;

  const extension: ChannelsExtension = {
    name: 'channels',
    configSchema: { section: 'channels', schema: ChannelsConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const config = (): ChannelsConfig => channelsConfig(ctx);
      const store = new ChannelStore(ctx.db, ctx.secrets);
      const test = options.test;

      const factory = (row: ConnectorRow): Connector => {
        const fake = test?.factory?.(row);
        if (fake) return fake;
        const token = row.token ?? '';
        const apiBase = row.options.api_base || DEFAULT_API[row.platform];
        const state = (): Record<string, unknown> => store.getConnector(row.id)?.state ?? row.state;
        const saveState = (next: Record<string, unknown>): void => store.saveConnectorState(row.id, next);
        switch (row.platform) {
          case 'telegram': {
            const base = config().public_base_url.replace(/\/+$/, '');
            return new TelegramConnector({
              token, apiBase, mode: row.options.mode ?? 'polling',
              webhookUrl: base ? `${base}/api/channels/webhook/telegram/${row.id}` : null,
              webhookSecret: row.webhook_secret, registerCommands: row.options.register_commands !== false, state, saveState,
              pollTimeoutS: test?.pollTimeoutS,
            });
          }
          case 'discord':
            return new DiscordConnector({
              token, apiBase, gatewayUrl: row.options.gateway_url || null, registerCommands: row.options.register_commands !== false,
              fetchAttachment: async (url, maxBytes) => {
                const response = await guardedFetch(url, { maxBytes, timeoutMs: 120_000, resolver: test?.resolver, allowAddresses: test?.allowAddresses });
                if (response.status !== 200) throw new Error(`attachment download: HTTP ${response.status}`);
                if (response.truncated) throw new Error('the file is too large');
                return response.body;
              },
            });
          case 'slack':
            return new SlackConnector({ token, appToken: row.app_token ?? '', apiBase });
          case 'matrix':
            if (!apiBase) throw new ApiError(400, 'invalid_request', 'Matrix needs the homeserver address (options.api_base)');
            return new MatrixConnector({
              token, apiBase, state, saveState,
              joinable: (roomId) => (store.getConnector(row.id)?.allow.chat_ids ?? []).includes(roomId),
              pollTimeoutMs: test?.pollTimeoutS !== undefined ? test.pollTimeoutS * 1000 : undefined,
            });
        }
      };

      /** The router's model call, as the identity's credential: queued and accounted like its API traffic. */
      const complete = (actor: Actor): Complete | null => {
        return async (body, signal) => {
          const principal = actor.principal;
          if (principal.kind === 'key') ctx.limits.checkKey(principal.key);
          ctx.limits.checkGlobal();
          const admission = ctx.llm.admit(principal, config().router.model ?? undefined);
          // Streamed (every OpenAI-compatible upstream streams; not all answer tool calls without it), then assembled.
          const stream = await ctx.llm.runStream({
            admission, requestId: `req_${randomId(20)}`, route: '/channels/router', kind: 'chat',
            body: { ...body, model: admission.model.id, stream: true }, clientIp: null, signal,
          });
          return readCompletion(stream.body);
        };
      };

      const bridge = new AgentsBridge(ctx, () => options.agents?.services ?? null);
      const media = new ChannelMedia(ctx, () => options.generators ?? null);
      const service = new ChannelService({ ctx, store, config, bridge, media, api: new InProcessApi(ctx), factory, complete });
      extension.service = service;
      ctx.routes.addAll(channelRoutes(service));
      channelHooks(ctx).attach({
        notify: (owner, message) => service.notify(owner, message),
        services: (): ServiceStatus[] =>
          store.listConnectors().map((row) => {
            const status = service.status(row.id);
            return {
              id: `channel:${row.platform}:${row.name}`.slice(0, 80),
              kind: 'channel',
              state: status.state === 'connected' ? 'running' : status.state === 'connecting' ? 'starting' : status.state === 'backoff' ? 'backoff' : status.state === 'failed' ? 'failed' : 'stopped',
              healthy: status.healthy,
              pid: null,
              started_at: status.connected_at,
              restarts: status.restarts,
              last_exit: status.last_error_at ? { code: null, signal: null, at: status.last_error_at } : null,
              log_file: null,
            };
          }),
      });
      // The Monitor's services list shows each connector beside the child processes.
      monitorHooks(ctx).setServicesProvider('channels', () =>
        channelHooks(ctx).services().map(({ log_file: _log, ...status }) => ({ ...status, uptime_s: status.started_at && status.healthy ? Math.max(0, Math.round(nowS() - status.started_at)) : null, rss_mb: null, model: null })),
      );
      let fingerprint = JSON.stringify(config().enabled);
      onConfigChange = () => {
        const next = JSON.stringify(config().enabled);
        if (next === fingerprint) return;
        fingerprint = next;
        service.reconcile();
      };
      ctx.config.on('change', onConfigChange);
    },

    start() {
      extension.service?.start();
    },

    async stop(ctx: AppContext) {
      if (onConfigChange) ctx.config.off('change', onConfigChange);
      channelHooks(ctx).attach(null);
      monitorHooks(ctx).setServicesProvider('channels', null);
      await extension.service?.stop();
    },
  };
  return extension;
}

export { channelHooks } from './hooks.js';
export type { ChannelHooks, ChannelNotification } from './hooks.js';
export type { ChannelService } from './service.js';

/** Assemble an OpenAI chat-completions SSE stream into the message: text and tool calls (by index). */
export async function readCompletion(body: ReadableStream<Uint8Array>): Promise<{ content: string | null; tool_calls: { id: string; function: { name: string; arguments: string } }[] }> {
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const calls: { id: string; function: { name: string; arguments: string } }[] = [];
  const handle = (line: string): void => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: { error?: { message?: string }; choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[] };
    try {
      chunk = JSON.parse(data) as typeof chunk;
    } catch {
      return;
    }
    if (chunk.error) throw new Error(chunk.error.message ?? 'the model failed');
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === 'string') content += delta.content;
    for (const call of delta.tool_calls ?? []) {
      const index = call.index ?? calls.length;
      const entry = (calls[index] ??= { id: call.id ?? `call_${index}`, function: { name: '', arguments: '' } });
      if (call.id) entry.id = call.id;
      if (call.function?.name) entry.function.name += call.function.name;
      if (call.function?.arguments) entry.function.arguments += call.function.arguments;
    }
  };
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffer.indexOf('\n')) !== -1) {
      handle(buffer.slice(0, at).trimEnd());
      buffer = buffer.slice(at + 1);
    }
  }
  handle(buffer.trim());
  return { content: content || null, tool_calls: calls.filter(Boolean) };
}
