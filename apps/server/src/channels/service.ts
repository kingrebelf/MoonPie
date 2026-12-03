import type {
  AgentPermissionRequest, AgentQuestion, AgentRunSummary, AgentStreamEvent, ChannelConnector, ChannelConnectorStatus, ChannelIdentity, ChannelMode,
  ChannelPlatform, ChannelScope, ChannelsConfig,
} from '@moonpie/shared';
import { PERMISSION_MODE_RANK } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { principalActor, principalAllows } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { toApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import type { SessionRow } from '../agents/store.js';
import type { Actor, AgentsBridge } from './bridge.js';
import { CommandRunner, parseCommand } from './commands.js';
import {
  ConnectorRunner, scrubber,
  type Button, type ChatRef, type Connector, type InboundAction, type InboundChat, type InboundEvent, type InboundMessage, type OutboundFile, type OutboundMessage,
} from './connector.js';
import { oneLine } from './format.js';
import { LINK_CODE_RE, normalizeLinkCode } from './link-code.js';
import type { InProcessApi } from './inprocess.js';
import type { ChannelMedia } from './media.js';
import { routeMessage, type Complete, type RouteDecision, type RouterInput, type RouterSession } from './router.js';
import type { ChannelStore, ChatRow, ConnectorRow, IdentityRow } from './store.js';

export interface Runtime {
  row: ConnectorRow;
  connector: Connector;
  runner: ConnectorRunner;
}

export interface ChannelServiceDeps {
  ctx: AppContext;
  store: ChannelStore;
  config: () => ChannelsConfig;
  bridge: AgentsBridge;
  media: ChannelMedia;
  api: InProcessApi;
  /** Build the platform connector of a stored row (tests point it at fake platforms through `options.api_base`). */
  factory: (row: ConnectorRow) => Connector;
  /** The router's model call as an actor; null = the rules only. */
  complete: (actor: Actor) => Complete | null;
}

/** What a button press resolves to. Kept in memory: the requests behind them do not survive a restart either. */
type PendingAction =
  | { kind: 'perm'; sessionId: string; requestId: string; promptId: string }
  | { kind: 'question'; sessionId: string; requestId: string; options: string[]; promptId: string }
  | { kind: 'project'; projectIds: string[]; text: string; images: { mime_type: string; data: string }[]; replyTo: string }
  | { kind: 'switch'; sessionIds: string[] };

/** What a pressed button answers when the server no longer knows it (it restarted, or the prompt was answered). */
export const BUTTON_EXPIRED = 'This button has expired: the prompt was answered, or the server restarted (which also stops the run that asked). Send /sessions to see what is waiting.';
/** Under every approval prompt with buttons: they are kept in memory only. */
export const BUTTONS_NOTE = '_Buttons work until the server restarts; /approve and /deny [reason] always work._';

interface ActionEntry {
  id: string;
  identityId: string;
  connectorId: string;
  chatKey: string;
  at: number;
  action: PendingAction;
}

const ACTION_TTL_MS = 24 * 3600_000;
const REFUSAL = 'Sorry, this is a private assistant. If it is yours, link this account first: send /link followed by the code from your settings page.';

export function chatKeyOf(chat: ChatRef): string {
  return chat.threadId ? `${chat.chatId}#${chat.threadId}` : chat.chatId;
}

/**
 * The chat gateway: connectors in, agents out. Owns the connector runners, links identities, applies the
 * allow-lists, caps and rate limits, routes messages to sessions, and relays the agent's progress, approvals,
 * questions and answers back to the chat.
 */
export class ChannelService {
  readonly runtimes = new Map<string, Runtime>();
  private readonly actions = new Map<string, ActionEntry>();
  private readonly follows = new Map<string, SessionFollow>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly rate = new Map<string, number[]>();
  private readonly linkFailures = new Map<string, number[]>();
  private readonly refused = new Map<string, number>();
  readonly commands: CommandRunner;
  private pruneTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(readonly deps: ChannelServiceDeps) {
    this.commands = new CommandRunner(this);
  }

  get ctx(): AppContext {
    return this.deps.ctx;
  }

  get store(): ChannelStore {
    return this.deps.store;
  }

  get config(): ChannelsConfig {
    return this.deps.config();
  }

  // ---- lifecycle ----

  start(): void {
    this.stopping = false;
    if (this.config.enabled) for (const row of this.store.listConnectors()) if (row.enabled) this.startConnector(row);
    this.pruneTimer = setInterval(() => this.prune(), 3600_000);
    this.pruneTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    for (const follow of this.follows.values()) follow.close();
    this.follows.clear();
    await Promise.all([...this.runtimes.keys()].map((id) => this.stopConnector(id)));
  }

  /** `channels.enabled` turned off or on, or a connector changed: bring the runners in line. */
  reconcile(): void {
    if (this.stopping) return;
    const enabled = this.config.enabled;
    for (const row of this.store.listConnectors()) {
      const running = this.runtimes.has(row.id);
      if (enabled && row.enabled && !running) this.startConnector(row);
      if ((!enabled || !row.enabled) && running) void this.stopConnector(row.id);
    }
    for (const id of this.runtimes.keys()) if (!this.store.getConnector(id)) void this.stopConnector(id);
  }

  private prune(): void {
    const cutoff = Date.now() - ACTION_TTL_MS;
    for (const [id, entry] of this.actions) if (entry.at < cutoff) this.actions.delete(id);
    this.store.pruneMessages(nowS() - 90 * 86_400);
    for (const [key, at] of this.refused) if (at < Date.now() - 3600_000) this.refused.delete(key);
  }

  scrub(row: ConnectorRow): (text: string) => string {
    return scrubber(() => [row.token, row.app_token, row.webhook_secret]);
  }

  startConnector(row: ConnectorRow): Runtime {
    const existing = this.runtimes.get(row.id);
    if (existing) return existing;
    const connector = this.deps.factory(row);
    const scrub = this.scrub(row);
    const runner = new ConnectorRunner(
      row.id,
      connector,
      (event) => this.onEvent(row.id, event),
      scrub,
      (message) => this.ctx.log.warn({ connector: row.id, platform: row.platform, error: message }, 'chat connector problem'),
    );
    const runtime: Runtime = { row, connector, runner };
    this.runtimes.set(row.id, runtime);
    // Threads opened in earlier runs (Discord) keep counting as part of their allowed channel.
    const threads = (row.state.threads ?? {}) as Record<string, string>;
    const remember = (connector as { rememberThread?: (thread: string, parent: string) => void }).rememberThread;
    if (remember) for (const [thread, parent] of Object.entries(threads)) remember.call(connector, thread, parent);
    runner.start();
    return runtime;
  }

  async stopConnector(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    this.runtimes.delete(id);
    await runtime.runner.stop();
  }

  async restartConnector(id: string): Promise<void> {
    await this.stopConnector(id);
    const row = this.store.getConnector(id);
    if (row && row.enabled && this.config.enabled) this.startConnector(row);
  }

  status(id: string): ChannelConnectorStatus {
    const runtime = this.runtimes.get(id);
    if (runtime) return { ...runtime.runner.status };
    const row = this.store.getConnector(id);
    return {
      state: row && !row.enabled ? 'disabled' : 'stopped', healthy: false, last_error: null, last_error_at: null, connected_at: null, last_event_at: null,
      last_message_at: null, restarts: 0, messages_in: 0, messages_out: 0,
    };
  }

  // ---- API shapes ----

  connectorApi(row: ConnectorRow): ChannelConnector {
    const invite = row.platform === 'discord' && row.bot?.application_id ? row.bot.link : null;
    return {
      id: row.id, platform: row.platform, name: row.name, enabled: row.enabled, owner_only: row.owner_only, options: row.options, allow: row.allow,
      token_set: Boolean(row.token), app_token_set: Boolean(row.app_token), bot: row.bot, invite_url: invite, status: this.status(row.id),
      identities: this.store.countIdentities(row.id), created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  identityApi(row: IdentityRow): ChannelIdentity {
    const connector = this.store.getConnector(row.connector_id);
    let actsAs: ChannelIdentity['acts_as'];
    if (row.acts_kind === 'key') {
      actsAs = { kind: 'key', id: row.acts_id, name: this.ctx.keys.get(row.acts_id)?.name ?? '(deleted key)' };
    } else {
      const user = this.ctx.users.get(row.acts_id);
      actsAs = { kind: 'user', id: row.acts_id, name: user?.username ?? '(deleted user)', role: user?.role ?? null };
    }
    return {
      id: row.id, connector_id: row.connector_id, platform: (connector?.platform ?? 'telegram') as ChannelPlatform, platform_user_id: row.platform_user_id,
      platform_name: row.platform_name, acts_as: actsAs, scopes: row.scopes, max_mode: this.identityCap(row), messages_per_minute: row.messages_per_minute,
      notify: row.notify, enabled: row.enabled, dm_chat_id: row.dm_chat_id, created_at: row.created_at, last_seen_at: row.last_seen_at,
    };
  }

  /** The identity's ceiling: `bypass` only while `channels.allow_bypass` is on. */
  identityCap(row: IdentityRow): ChannelMode {
    return row.max_mode === 'bypass' && !this.config.allow_bypass ? 'auto' : row.max_mode;
  }

  // ---- identities ----

  /** The credential an identity acts as, checked now (a disabled user or key stops its chat at once). */
  principalFor(row: IdentityRow): Principal | null {
    if (row.acts_kind === 'key') {
      const key = this.ctx.keys.get(row.acts_id);
      if (!key || !this.ctx.keys.usable(key)) return null;
      return { kind: 'key', key: this.ctx.keys.cap(key) };
    }
    const user = this.ctx.users.get(row.acts_id);
    if (!user || user.disabled) return null;
    return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
  }

  actorFor(identity: IdentityRow, connector: ConnectorRow, principal: Principal): Actor {
    return {
      identityId: identity.id,
      principal,
      owner: principalActor(principal),
      maxMode: this.identityCap(identity),
      via: { connector: connector.id, platform: connector.platform, platform_user_id: identity.platform_user_id },
    };
  }

  /** May this identity use `scope`: its own list and the credential behind it both say yes. */
  allowed(identity: IdentityRow, principal: Principal, scope: string): boolean {
    return identity.scopes.includes(scope as ChannelScope) && principalAllows(principal, scope as ChannelScope);
  }

  // ---- inbound ----

  private onEvent(connectorId: string, event: InboundEvent): void {
    const runtime = this.runtimes.get(connectorId);
    if (!runtime) return;
    const key = `${connectorId}|${chatKeyOf(event.chat)}`;
    const previous = this.chatQueues.get(key) ?? Promise.resolve();
    // One message at a time per chat, in order; a slow one does not hold up other chats.
    const next = previous.then(() => this.handle(runtime, event)).catch((error: unknown) => {
      this.ctx.log.warn({ connector: connectorId, error: runtime.runner ? this.scrub(runtime.row)(errorMessage(error)) : 'error' }, 'chat message failed');
    });
    this.chatQueues.set(key, next);
    void next.finally(() => {
      if (this.chatQueues.get(key) === next) this.chatQueues.delete(key);
    });
  }

  /** Wait until every chat queue is empty (tests). */
  async idle(): Promise<void> {
    while (this.chatQueues.size > 0) await Promise.all([...this.chatQueues.values()]);
  }

  private chatAllowed(row: ConnectorRow, chat: InboundChat): boolean {
    if (chat.type === 'dm') return row.options.dms !== false;
    const ids = row.allow.chat_ids;
    if (ids.includes(chat.chatId) || (chat.parentId && ids.includes(chat.parentId))) return true;
    return Boolean(chat.guildId && row.allow.guild_ids.includes(chat.guildId));
  }

  private async handle(runtime: Runtime, event: InboundEvent): Promise<void> {
    const row = this.store.getConnector(runtime.row.id);
    if (!row || !row.enabled) return;
    runtime.row = row;
    if (!this.chatAllowed(row, event.chat)) return; // not a place this bot talks in: stay silent
    if (event.kind === 'message' && event.chat.type === 'group' && row.options.require_mention !== false && !event.addressed) return;
    if (event.kind === 'message') runtime.runner.status.last_message_at = nowS();
    const userAllowed = row.allow.user_ids.length === 0 || row.allow.user_ids.includes(event.user.id);
    const command = event.kind === 'message' ? parseCommand(event.text) : null;
    if (userAllowed && command?.name === 'link' && event.kind === 'message') {
      await this.link(runtime, event, command.args);
      return;
    }
    const identity = userAllowed ? this.store.identityFor(row.id, event.user.id) : null;
    const principal = identity?.enabled ? this.principalFor(identity) : null;
    const ownerOk = principal !== null && identity !== null && (!row.owner_only || (principal.kind === 'session' ? principal.user.role === 'owner' : this.ownerCreated(identity)));
    if (!identity || !identity.enabled || !principal || !ownerOk) {
      if (event.kind === 'action') {
        await event.ack('Not linked');
        return;
      }
      await this.refuse(runtime, event, identity && !principal ? 'the linked account is disabled' : !userAllowed ? 'not on the allow-list' : !identity ? 'not linked' : 'not allowed');
      return;
    }
    if (!this.takeRate(identity)) {
      if (event.kind === 'action') await event.ack('Slow down a little');
      else await this.reply(runtime, event.chat, { text: `Slow down a little: at most ${identity.messages_per_minute} messages a minute.`, format: 'plain' });
      return;
    }
    const seen: Parameters<ChannelStore['updateIdentity']>[1] = { last_seen_at: nowS(), platform_name: event.user.displayName.slice(0, 100) };
    if (event.chat.type === 'dm' && identity.dm_chat_id !== event.chat.chatId) seen.dm_chat_id = event.chat.chatId;
    this.store.updateIdentity(identity.id, seen);
    const actor = this.actorFor(identity, row, principal);
    const chat = this.store.chat(row.id, chatKeyOf(event.chat));
    chat.identity_id = identity.id;
    if (event.kind === 'action') {
      await this.onAction(runtime, event, identity, actor, chat);
      return;
    }
    if (command) {
      this.ctx.audit.record({ action: 'channel.command', actor: principal, target: row.id, detail: { command: command.name, platform: row.platform, platform_user_id: event.user.id } });
      await this.commands.run(runtime, event, command, { identity, actor, chat });
      return;
    }
    await this.converse(runtime, event, identity, actor, chat);
  }

  /** A key-backed identity on an owner-only connector: it was linked by an owner. */
  private ownerCreated(identity: IdentityRow): boolean {
    if (!identity.created_by?.startsWith('user:')) return false;
    return this.ctx.users.get(identity.created_by.slice(5))?.role === 'owner';
  }

  private takeRate(identity: IdentityRow): boolean {
    const now = Date.now();
    const recent = (this.rate.get(identity.id) ?? []).filter((at) => at > now - 60_000);
    if (recent.length >= identity.messages_per_minute) {
      this.rate.set(identity.id, recent);
      return false;
    }
    recent.push(now);
    this.rate.set(identity.id, recent);
    return true;
  }

  /** A polite refusal, at most one per sender per 10 minutes; nothing about the server. Audited. */
  private async refuse(runtime: Runtime, event: InboundEvent, reason: string): Promise<void> {
    const key = `${runtime.row.id}|${event.user.id}`;
    const last = this.refused.get(key) ?? 0;
    if (Date.now() - last < 600_000) return;
    this.refused.set(key, Date.now());
    this.ctx.audit.record({ action: 'channel.refused', actor: 'system', target: runtime.row.id, ok: false, detail: { platform: runtime.row.platform, platform_user_id: event.user.id, reason } });
    await this.reply(runtime, event.chat, { text: REFUSAL, format: 'plain' });
  }

  // ---- linking ----

  private linkAllowed(runtime: Runtime, userId: string): boolean {
    const now = Date.now();
    const window = 15 * 60_000;
    const own = (this.linkFailures.get(`${runtime.row.id}|${userId}`) ?? []).filter((at) => at > now - window);
    const all = (this.linkFailures.get(runtime.row.id) ?? []).filter((at) => at > now - window);
    // An account on the connector's own allow-list is not locked out by other people's wrong codes (SEC-29); its own
    // failures still count.
    const listed = runtime.row.allow.user_ids.includes(userId);
    return own.length < 5 && (listed || all.length < 50);
  }

  private linkFailed(runtime: Runtime, userId: string): void {
    for (const key of [`${runtime.row.id}|${userId}`, runtime.row.id]) {
      const list = this.linkFailures.get(key) ?? [];
      list.push(Date.now());
      this.linkFailures.set(key, list.slice(-60));
    }
  }

  private async link(runtime: Runtime, event: InboundMessage, args: string): Promise<void> {
    const row = runtime.row;
    const code = normalizeLinkCode(args);
    const say = (text: string): Promise<void> => this.reply(runtime, event.chat, { text, format: 'plain', replyTo: event.messageId }).then(() => undefined);
    if (event.chat.type !== 'dm') {
      await say('Please send /link in a direct message to me, not in a group: the code is a secret.');
      return;
    }
    if (!this.linkAllowed(runtime, event.user.id)) {
      await say('Too many wrong codes. Wait a few minutes, then make a new code and try again.');
      return;
    }
    const taken = LINK_CODE_RE.test(code) ? this.store.takeLinkCode(this.ctx.secrets.mac(`channel-link:${code}`)) : null;
    if (!taken || (taken.connector_id && taken.connector_id !== row.id)) {
      this.linkFailed(runtime, event.user.id);
      this.ctx.audit.record({ action: 'channel.link_failed', actor: 'system', target: row.id, ok: false, detail: { platform: row.platform, platform_user_id: event.user.id } });
      await say('That code is not valid (codes work once, for a few minutes). Make a new one in the web UI and send /link <code> again.');
      return;
    }
    const creator = taken.created_by.startsWith('user:') ? this.ctx.users.get(taken.created_by.slice(5)) : null;
    if (row.owner_only && creator?.role !== 'owner') {
      this.ctx.audit.record({ action: 'channel.link_failed', actor: 'system', target: row.id, ok: false, detail: { platform: row.platform, platform_user_id: event.user.id, reason: 'owner_only' } });
      await say('This bot only links its owner. Ask the owner to turn off "owner only" for it, or use your own bot.');
      return;
    }
    const defaults = this.config.defaults;
    const identity = this.store.upsertIdentity({
      connector_id: row.id,
      platform_user_id: event.user.id,
      platform_name: event.user.displayName.slice(0, 100),
      acts_kind: taken.acts_kind,
      acts_id: taken.acts_id,
      scopes: taken.scopes ?? defaults.scopes,
      max_mode: taken.max_mode ?? defaults.max_mode,
      messages_per_minute: defaults.messages_per_minute,
      notify: true,
      enabled: true,
      dm_chat_id: event.chat.chatId,
      created_by: taken.created_by,
    });
    const principal = this.principalFor(identity);
    this.ctx.audit.record({ action: 'channel.link', actor: principal ?? 'system', target: identity.id, detail: { connector: row.id, platform: row.platform, platform_user_id: event.user.id, acts_as: `${taken.acts_kind}:${taken.acts_id}` } });
    const api = this.identityApi(identity);
    await this.reply(runtime, event.chat, {
      text: `✅ Linked. You act as **${api.acts_as.name}** with ${api.scopes.join(', ')} (agents up to "${api.max_mode}" mode).\nJust write what you need, or send /help for the commands.`,
      replyTo: event.messageId,
    });
  }

  // ---- conversation ----

  private async converse(runtime: Runtime, event: InboundMessage, identity: IdentityRow, actor: Actor, chat: ChatRow): Promise<void> {
    const cfg = this.config;
    let text = event.text;
    const images: { mime_type: string; data: string }[] = [];
    const notes: string[] = [];
    const maxBytes = cfg.media.max_download_mb * 1024 * 1024;
    for (const attachment of event.attachments.slice(0, 8)) {
      try {
        if (attachment.kind === 'image') {
          const data = await attachment.fetch(maxBytes);
          images.push({ mime_type: /^image\/(png|jpeg|gif|webp)$/.test(attachment.mime) ? attachment.mime : 'image/jpeg', data: data.toString('base64') });
        } else if (attachment.kind === 'voice' || attachment.kind === 'audio') {
          if (!cfg.media.transcribe_voice) {
            notes.push('Voice notes are not transcribed on this server (channels.media.transcribe_voice is off).');
            continue;
          }
          const audio = await attachment.fetch(maxBytes);
          const heard = await this.deps.media.transcribe(actor.principal, audio, (scope) => this.allowed(identity, actor.principal, scope));
          if (heard === null) {
            notes.push('I cannot listen to voice notes here: the voice worker is not installed. Please type it.');
            continue;
          }
          if (!heard) {
            notes.push('I could not make out any words in that voice note.');
            continue;
          }
          await this.reply(runtime, event.chat, { text: `🎤 “${oneLine(heard, 600)}”`, format: 'plain', replyTo: event.messageId });
          text = text ? `${text}\n\n${heard}` : heard;
        } else if (attachment.kind === 'document' && /^(text\/|application\/(json|xml|x-yaml|yaml|toml))/.test(attachment.mime) && (attachment.size ?? 0) <= 200_000) {
          const body = (await attachment.fetch(200_000)).toString('utf8');
          text = `${text}\n\nAttached file \`${attachment.name}\`:\n\`\`\`\n${body}\n\`\`\``.trim();
        } else {
          notes.push(`I cannot take ${attachment.kind === 'video' ? 'videos' : `“${attachment.name}”`} yet; pictures, voice notes and small text files work.`);
        }
      } catch (error) {
        notes.push(`I could not read “${attachment.name}”: ${oneLine(errorMessage(error), 160)}`);
      }
    }
    if (notes.length) await this.reply(runtime, event.chat, { text: notes.join('\n'), format: 'plain' });
    if (!text.trim() && images.length === 0) return;
    if (!text.trim()) text = 'Please look at the attached picture.';

    // An agent asked a question in this chat: free text answers it.
    const question = this.pendingQuestion(runtime.row.id, chat.chat_key, identity.id);
    if (question) {
      const action = question.action as Extract<PendingAction, { kind: 'question' }>;
      const row = this.deps.bridge.sessionOrNull(actor, action.sessionId, true);
      if (row) {
        try {
          this.deps.bridge.resolveQuestion(row, action.requestId, text);
          this.actions.delete(question.id);
          this.follows.get(this.followKey(runtime.row.id, chat.chat_key, row.id))?.questionAnswered(action.requestId, text, event.user.displayName);
          return;
        } catch {
          this.actions.delete(question.id);
        }
      }
    }

    if (!this.deps.bridge.available || !this.allowed(identity, actor.principal, 'agents')) {
      await this.reply(runtime, event.chat, { text: this.deps.bridge.available ? 'This chat account may not run agents (no "agents" scope). /help shows what it can do.' : 'Agents are turned off on this server.', format: 'plain' });
      return;
    }

    // A reply to one of the bot's messages pins the session that message belongs to.
    let pinned: SessionRow | null = null;
    if (event.replyToMessageId) {
      const sessionId = this.store.sessionOfMessage(runtime.row.id, event.chat.chatId, event.replyToMessageId);
      pinned = this.deps.bridge.sessionOrNull(actor, sessionId, true);
    }
    const current = this.deps.bridge.sessionOrNull(actor, chat.session_id, true);
    let decision: RouteDecision;
    if (pinned) {
      decision = current?.id === pinned.id ? { action: 'continue' } : { action: 'switch', session_id: pinned.id };
    } else {
      const input = this.routerInput(actor, identity, chat, current, text, images.length > 0);
      const result = await routeMessage(input, cfg.router.enabled ? this.deps.complete(actor) : null, this.routerTools(actor, identity), { timeoutS: cfg.router.timeout_s, maxSteps: cfg.router.max_steps, stickyS: cfg.router.sticky_s });
      decision = result.decision;
      if (result.by === 'fallback' && result.reason && cfg.router.enabled) this.ctx.log.debug({ reason: result.reason }, 'channel router fell back to rules');
    }
    await this.execute(runtime, event, identity, actor, chat, decision, text, images);
  }

  routerInput(actor: Actor, identity: IdentityRow, chat: ChatRow, current: SessionRow | null, text: string, hasImages: boolean): RouterInput {
    const now = nowS();
    const describe = (row: SessionRow): RouterSession => ({
      id: row.id, title: row.title, project_id: row.project_id, project: this.deps.bridge.projectName(row.project_id), state: row.state,
      idle_s: Math.max(0, now - Math.max(row.updated_at, row.id === current?.id ? (chat.last_activity ?? 0) : 0)), note: this.store.sessionNote(row.id),
    });
    const projects = this.allowed(identity, actor.principal, 'projects') || this.allowed(identity, actor.principal, 'agents') ? this.deps.bridge.projects(actor) : [];
    return {
      text,
      hasImages,
      current: current ? { ...describe(current), idle_s: chat.last_activity ? Math.max(0, now - chat.last_activity) : describe(current).idle_s } : null,
      sessions: this.deps.bridge.recentSessions(actor, 15).filter((row) => row.id !== current?.id).map(describe),
      projects: projects.map((project) => ({ id: project.id, name: project.name, description: project.description, sessions: project.session_count })),
      media: this.deps.media.kinds(actor.principal, (scope) => this.allowed(identity, actor.principal, scope)),
    };
  }

  private routerTools(actor: Actor, identity: IdentityRow): Parameters<typeof routeMessage>[2] {
    const schedules = this.deps.api.has('GET', '/api/schedules')
      ? async () => {
          try {
            const list = await this.deps.api.call<{ schedules?: { name: string; enabled: boolean; next_run_at: number | null; last_run?: { state?: string } | null }[] }>(actor.principal, 'GET', '/api/schedules', { allowed: (scope) => this.allowed(identity, actor.principal, scope) });
            return (list.schedules ?? []).map((item) => ({ name: item.name, enabled: item.enabled, next: item.next_run_at ? new Date(item.next_run_at * 1000).toISOString() : null, last: item.last_run?.state ?? null }));
          } catch {
            return null;
          }
        }
      : undefined;
    return { listSchedules: schedules, listFleets: () => this.deps.bridge.fleets(actor) };
  }

  private async execute(runtime: Runtime, event: InboundMessage, identity: IdentityRow, actor: Actor, chat: ChatRow, decision: RouteDecision, text: string, images: { mime_type: string; data: string }[]): Promise<void> {
    const bridge = this.deps.bridge;
    switch (decision.action) {
      case 'status':
        await this.commands.status(runtime, event.chat, actor, identity);
        return;
      case 'answer':
        await this.reply(runtime, event.chat, { text: decision.text, replyTo: event.messageId });
        return;
      case 'oneoff':
        await this.commands.media(runtime, event, actor, identity, decision.kind, decision.prompt);
        return;
      case 'ask_project': {
        const projects = bridge.projects(actor).filter((project) => decision.project_ids.includes(project.id)).slice(0, 8);
        const id = this.addAction(identity.id, runtime.row.id, chat.chat_key, { kind: 'project', projectIds: projects.map((project) => project.id), text, images, replyTo: event.messageId });
        const buttons: Button[][] = projects.map((project, index) => [{ label: project.name.slice(0, 40), data: `${id}:${index}`, style: 'primary' }]);
        const list = projects.map((project, index) => `${index + 1}. ${project.name}`).join('\n');
        await this.reply(runtime, event.chat, { text: `${decision.question}\n${runtime.connector.buttons ? '' : `${list}\nAnswer with /new <project> <your message>.`}`.trim(), buttons, replyTo: event.messageId });
        this.saveChat(chat);
        return;
      }
      case 'new': {
        const row = await this.newSession(runtime, event.chat, actor, identity, chat, decision.project_id, decision.title ?? oneLine(text, 60));
        if (!row) return;
        await this.deliver(runtime, event.chat, event.messageId, actor, chat, row, text, images, 'new');
        return;
      }
      case 'switch': {
        const row = bridge.sessionOrNull(actor, decision.session_id, true);
        if (!row) {
          await this.reply(runtime, event.chat, { text: 'That session is gone. Send /sessions to see yours.', format: 'plain' });
          return;
        }
        await this.deliver(runtime, event.chat, event.messageId, actor, chat, row, text, images, 'switch');
        return;
      }
      case 'continue': {
        const row = bridge.sessionOrNull(actor, chat.session_id, true);
        if (!row) {
          await this.execute(runtime, event, identity, actor, chat, { action: 'new', project_id: null }, text, images);
          return;
        }
        await this.deliver(runtime, event.chat, event.messageId, actor, chat, row, text, images, 'continue');
        return;
      }
    }
  }

  /** Start a session for this chat; `projectId` null = the identity's only project, or a new "Chat" project. */
  async newSession(runtime: Runtime, where: ChatRef, actor: Actor, identity: IdentityRow, chat: ChatRow, projectId: string | null, title: string): Promise<SessionRow | null> {
    const bridge = this.deps.bridge;
    let project = projectId;
    if (!project) {
      const list = bridge.projects(actor);
      if (list.length === 1) project = (list[0] as { id: string }).id;
      else if (list.length > 1) project = list.find((candidate) => candidate.name === 'Chat')?.id ?? (list[0] as { id: string }).id;
      else if (this.allowed(identity, actor.principal, 'projects')) project = (await bridge.createProject(actor, 'Chat')).id;
      else {
        await this.reply(runtime, where, { text: 'You have no project to work in, and this chat account may not create one. Create a project in the web UI first.', format: 'plain' });
        return null;
      }
    }
    try {
      const mode = chat.mode && PERMISSION_MODE_RANK[chat.mode as ChannelMode] !== undefined ? (chat.mode as ChannelMode) : null;
      return bridge.create(actor, project, { title, model: chat.model, mode });
    } catch (error) {
      await this.reply(runtime, where, { text: `I could not start a session: ${toApiError(error).message}`, format: 'plain' });
      return null;
    }
  }

  saveChat(chat: ChatRow): void {
    chat.last_activity = nowS();
    this.store.saveChat(chat);
  }

  /** Make `row` the chat's current session, say so when it changed, and send it the message. */
  async deliver(runtime: Runtime, where: InboundChat | ChatRef, triggerId: string, actor: Actor, chat: ChatRow, row: SessionRow, text: string, images: { mime_type: string; data: string }[], how: 'new' | 'switch' | 'continue'): Promise<void> {
    const bridge = this.deps.bridge;
    let target: ChatRef = { chatId: where.chatId, threadId: where.threadId ?? null };
    const project = bridge.projectName(row.project_id);
    // Discord channels: a thread per new session keeps the channel readable.
    if (how === 'new' && 'type' in where && where.type === 'group' && runtime.connector.openThread && runtime.row.options.threads !== false && !where.parentId) {
      try {
        const thread = await runtime.connector.openThread(target, triggerId, row.title);
        if (thread) {
          const state = { ...runtime.row.state, threads: { ...((runtime.row.state.threads ?? {}) as Record<string, string>), [thread.chatId]: target.chatId } };
          this.store.saveConnectorState(runtime.row.id, state);
          runtime.row.state = state;
          await this.reply(runtime, target, { text: `→ new session **${row.title}** in *${project}*: continuing in the thread.`, replyTo: triggerId });
          target = thread;
          const threadChat = this.store.chat(runtime.row.id, chatKeyOf(thread));
          threadChat.identity_id = chat.identity_id;
          threadChat.session_id = row.id;
          threadChat.model = chat.model;
          threadChat.mode = chat.mode;
          this.saveChat(threadChat);
          chat = threadChat;
          how = 'continue';
        }
      } catch (error) {
        this.ctx.log.debug({ error: errorMessage(error) }, 'could not open a thread; staying in the channel');
      }
    }
    const changed = chat.session_id !== row.id;
    chat.session_id = row.id;
    this.saveChat(chat);
    if (how === 'new') await this.reply(runtime, target, { text: `→ new session **${row.title}** (project *${project}*)`, replyTo: triggerId });
    else if (changed) await this.reply(runtime, target, { text: `→ continuing **${row.title}** (project *${project}*)`, replyTo: triggerId });
    this.store.mapMessage(runtime.row.id, target.chatId, triggerId, row.id);
    const follow = await this.follow(runtime, target, chat.identity_id ?? '', row, triggerId);
    try {
      const sent = await bridge.send(actor, row, text, images);
      if (sent.lowered) await this.reply(runtime, target, { text: `(This session was lowered to "${sent.lowered}" mode: the most a chat may use.)`, format: 'plain' });
      if (sent.delivery === 'steered') await this.reply(runtime, target, { text: '↪ added to the running task.', format: 'plain', replyTo: triggerId });
    } catch (error) {
      follow.closeIfIdle();
      await this.reply(runtime, target, { text: `I could not send that to the agent: ${toApiError(error).message}`, format: 'plain' });
    }
  }

  // ---- following a session: progress, approvals, questions, the answer ----

  followKey(connectorId: string, chatKey: string, sessionId: string): string {
    return `${connectorId}|${chatKey}|${sessionId}`;
  }

  async follow(runtime: Runtime, where: ChatRef, identityId: string, row: SessionRow, replyTo: string | null): Promise<SessionFollow> {
    const key = this.followKey(runtime.row.id, chatKeyOf(where), row.id);
    let follow = this.follows.get(key);
    if (follow && !follow.closed) {
      follow.replyTo = replyTo;
      return follow;
    }
    follow = new SessionFollow(this, runtime.row.id, where, identityId, row, replyTo, () => this.follows.delete(key));
    this.follows.set(key, follow);
    await follow.open();
    return follow;
  }

  addAction(identityId: string, connectorId: string, chatKey: string, action: PendingAction): string {
    const id = randomId(10);
    this.actions.set(id, { id, identityId, connectorId, chatKey, at: Date.now(), action });
    return id;
  }

  dropAction(id: string): void {
    this.actions.delete(id);
  }

  /** The open free-text question of this chat, if any. */
  private pendingQuestion(connectorId: string, chatKey: string, identityId: string): ActionEntry | null {
    let found: ActionEntry | null = null;
    for (const entry of this.actions.values()) {
      if (entry.connectorId === connectorId && entry.chatKey === chatKey && entry.identityId === identityId && entry.action.kind === 'question') {
        if (!found || entry.at > found.at) found = entry;
      }
    }
    return found;
  }

  /** The oldest open approval of this chat (for `/approve`, `/deny`). */
  pendingPermission(connectorId: string, chatKey: string, identityId: string): ActionEntry | null {
    let found: ActionEntry | null = null;
    for (const entry of this.actions.values()) {
      if (entry.connectorId === connectorId && entry.chatKey === chatKey && entry.identityId === identityId && entry.action.kind === 'perm') {
        if (!found || entry.at < found.at) found = entry;
      }
    }
    return found;
  }

  private async onAction(runtime: Runtime, event: InboundAction, identity: IdentityRow, actor: Actor, chat: ChatRow): Promise<void> {
    const [id, choice = ''] = event.data.split(':');
    const entry = id ? this.actions.get(id) : undefined;
    if (!entry || entry.connectorId !== runtime.row.id) {
      // Buttons live in this server's memory, and a restart also interrupts the run that asked: nothing is waiting
      // for this answer any more.
      await event.ack(BUTTON_EXPIRED);
      return;
    }
    // Only the person the prompt was for may press it (others in a group cannot approve for them).
    if (entry.identityId !== identity.id) {
      await event.ack('This is not your prompt');
      return;
    }
    const action = entry.action;
    if (action.kind === 'perm') {
      const decision = choice === 'a' ? 'allow_once' : choice === 'A' ? 'allow_always' : 'deny';
      await this.resolvePermission(runtime, actor, entry, decision, undefined, event.user.displayName);
      await event.ack(decision === 'deny' ? 'Denied' : 'Allowed');
      return;
    }
    if (action.kind === 'question') {
      const option = action.options[Number(choice)];
      const row = this.deps.bridge.sessionOrNull(actor, action.sessionId, true);
      this.actions.delete(entry.id);
      if (!row || option === undefined) {
        await event.ack('This question is no longer open');
        return;
      }
      try {
        this.deps.bridge.resolveQuestion(row, action.requestId, option);
        this.follows.get(this.followKey(runtime.row.id, entry.chatKey, row.id))?.questionAnswered(action.requestId, option, event.user.displayName);
        await event.ack('Answered');
      } catch {
        await event.ack('This question is no longer open');
      }
      return;
    }
    if (action.kind === 'project') {
      this.actions.delete(entry.id);
      const projectId = action.projectIds[Number(choice)];
      if (!projectId) {
        await event.ack('Unknown choice');
        return;
      }
      await event.ack('Starting');
      await runtime.connector.edit(event.chat, event.messageId, { text: `Project: **${this.deps.bridge.projectName(projectId)}**` }).catch(() => undefined);
      const row = await this.newSession(runtime, event.chat, actor, identity, chat, projectId, oneLine(action.text, 60));
      if (row) await this.deliver(runtime, event.chat, action.replyTo, actor, chat, row, action.text, action.images, 'new');
      return;
    }
    if (action.kind === 'switch') {
      const sessionId = action.sessionIds[Number(choice)];
      const row = sessionId ? this.deps.bridge.sessionOrNull(actor, sessionId, true) : null;
      if (!row) {
        await event.ack('That session is gone');
        return;
      }
      chat.session_id = row.id;
      this.saveChat(chat);
      await event.ack('Switched');
      await this.reply(runtime, event.chat, { text: `→ continuing **${row.title}** (project *${this.deps.bridge.projectName(row.project_id)}*)` });
    }
  }

  async resolvePermission(runtime: Runtime, actor: Actor, entry: ActionEntry, decision: 'allow_once' | 'allow_always' | 'deny', feedback: string | undefined, who: string): Promise<boolean> {
    const action = entry.action as Extract<PendingAction, { kind: 'perm' }>;
    this.actions.delete(entry.id);
    const row = this.deps.bridge.sessionOrNull(actor, action.sessionId, true);
    if (!row) return false;
    try {
      this.deps.bridge.resolvePermission(actor, row, action.requestId, decision, feedback);
    } catch {
      return false;
    }
    this.follows.get(this.followKey(runtime.row.id, entry.chatKey, row.id))?.permissionAnswered(action.requestId, decision, who);
    return true;
  }

  // ---- outbound ----

  async reply(runtime: Runtime, where: ChatRef, message: OutboundMessage): Promise<string | null> {
    try {
      const id = await runtime.connector.send({ chatId: where.chatId, threadId: where.threadId ?? null }, message);
      runtime.runner.status.messages_out += 1;
      return id;
    } catch (error) {
      this.ctx.log.warn({ connector: runtime.row.id, error: this.scrub(runtime.row)(errorMessage(error)) }, 'could not send a chat message');
      return null;
    }
  }

  async replyFile(runtime: Runtime, where: ChatRef, file: OutboundFile, replyTo?: string | null): Promise<string | null> {
    try {
      const id = await runtime.connector.sendFile({ chatId: where.chatId, threadId: where.threadId ?? null }, file, replyTo);
      runtime.runner.status.messages_out += 1;
      return id;
    } catch (error) {
      this.ctx.log.warn({ connector: runtime.row.id, error: this.scrub(runtime.row)(errorMessage(error)) }, 'could not send a file');
      // A photo the platform refuses (too large, odd format) may still go as a document.
      if (file.kind !== 'document') return this.replyFile(runtime, where, { ...file, kind: 'document' }, replyTo);
      return null;
    }
  }

  /**
   * Notify the chats of an owner (`key:<id>` or `user:<id>`): every enabled identity with notifications on and a
   * direct-message chat. For scheduled tasks, finished jobs and the `POST /api/channels/notify` route.
   */
  async notify(owner: string, message: { title?: string; text: string; level?: 'info' | 'success' | 'failure'; files?: OutboundFile[] }): Promise<number> {
    const [kind, id] = owner.split(':') as [string, string];
    if ((kind !== 'user' && kind !== 'key') || !id) return 0;
    let delivered = 0;
    const icon = message.level === 'failure' ? '❌' : message.level === 'success' ? '✅' : '🔔';
    for (const identity of this.store.listIdentities({ acts_kind: kind, acts_id: id })) {
      if (!identity.enabled || !identity.notify || !identity.dm_chat_id) continue;
      const runtime = this.runtimes.get(identity.connector_id);
      if (!runtime || runtime.runner.status.state !== 'connected') continue;
      const where = { chatId: identity.dm_chat_id };
      const sent = await this.reply(runtime, where, { text: `${icon} ${message.title ? `**${message.title}**\n` : ''}${message.text}` });
      for (const file of message.files ?? []) await this.replyFile(runtime, where, file);
      if (sent) delivered += 1;
    }
    return delivered;
  }

  /** Send a test message to one identity (or every identity of a connector). */
  async test(connectorId: string, identityId: string | undefined, text: string): Promise<{ sent: number; problems: string[] }> {
    const runtime = this.runtimes.get(connectorId);
    if (!runtime) return { sent: 0, problems: ['the connector is not running'] };
    const identities = this.store.listIdentities({ connector_id: connectorId }).filter((identity) => !identityId || identity.id === identityId);
    const problems: string[] = [];
    let sent = 0;
    if (identities.length === 0) problems.push('nobody is linked yet: make a link code and send /link <code> to the bot');
    for (const identity of identities) {
      if (!identity.dm_chat_id) {
        problems.push(`${identity.platform_name || identity.platform_user_id} has no direct-message chat with the bot yet`);
        continue;
      }
      const id = await this.reply(runtime, { chatId: identity.dm_chat_id }, { text, format: 'plain' });
      if (id) sent += 1;
      else problems.push(`sending to ${identity.platform_name || identity.platform_user_id} failed: ${runtime.runner.status.last_error ?? 'see the server log'}`);
    }
    return { sent, problems };
  }
}

/**
 * One chat watching one session: a status message edited with the current step (not a message per step), a typing
 * indicator while it works, approvals and questions as buttons, and the answer when the run ends.
 */
export class SessionFollow {
  closed = false;
  private unsubscribe: (() => void) | null = null;
  private statusId: string | null = null;
  private step = '⏳ Working…';
  private shownStep = '';
  private lastEdit = 0;
  private editTimer: NodeJS.Timeout | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  private running = false;
  private title: string;
  private readonly prompts = new Map<string, { messageId: string | null; actionId: string; text: string; kind: 'perm' | 'question' }>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly service: ChannelService,
    private readonly connectorId: string,
    private readonly where: ChatRef,
    private readonly identityId: string,
    private readonly row: SessionRow,
    public replyTo: string | null,
    private readonly onClose: () => void,
  ) {
    this.title = row.title;
  }

  private get runtime(): Runtime | undefined {
    return this.service.runtimes.get(this.connectorId);
  }

  async open(): Promise<void> {
    this.unsubscribe = await this.service.deps.bridge.subscribe(this.row, undefined, (event) => this.enqueue(event), () => this.close());
  }

  /** Events are handled one at a time, in order (they arrive synchronously; sending is async). */
  private enqueue(event: AgentStreamEvent): void {
    this.chain = this.chain.then(() => this.onEvent(event)).catch((error: unknown) => this.service.ctx.log.debug({ error: errorMessage(error) }, 'chat relay error'));
  }

  private async onEvent(event: AgentStreamEvent): Promise<void> {
    if (this.closed) return;
    if (event.kind === 'session') {
      const session = event.session;
      this.title = session.title || this.title;
      if (session.state === 'queued') this.setStep('⏳ Waiting for a free agent slot…');
      if (session.state === 'running' || session.state === 'queued') this.startTyping();
      if (session.state === 'awaiting_permission' || session.state === 'awaiting_input') this.stopTyping();
      for (const request of session.pending_permissions) if (!this.prompts.has(request.id)) await this.promptPermission(request);
      for (const question of session.pending_questions) if (!this.prompts.has(question.id)) await this.promptQuestion(question);
      const open = new Set([...session.pending_permissions.map((request) => request.id), ...session.pending_questions.map((question) => question.id)]);
      for (const [requestId, prompt] of this.prompts) {
        if (!open.has(requestId)) {
          this.service.dropAction(prompt.actionId);
          this.prompts.delete(requestId);
          if (prompt.messageId) await this.editPrompt(prompt.messageId, `${prompt.text}\n\n_answered elsewhere_`);
        }
      }
      return;
    }
    if (event.kind === 'agent') {
      const e = event.event;
      if (e.type === 'tool_call_started') this.setStep(`🔧 ${oneLine(String(e.summary || e.name || 'tool'), 140)}`);
      else if (e.type === 'queue_position' && Number(e.position) > 0) this.setStep(`⏳ In the model queue (#${Number(e.position)})`);
      else if (e.type === 'subagent_started') this.setStep(`🧩 Sub-agent: ${oneLine(String(e.description ?? ''), 100)}`);
      else if (e.type === 'context_compacted') this.setStep('🗜 Compacting the conversation…');
      else if (e.type === 'turn_started' && !this.statusId) this.setStep('💭 Thinking…');
      else if (e.type === 'llm_retry') this.setStep(`↻ The model is busy; retrying (${Number(e.attempt)})`);
      else if (e.type === 'session_title' && typeof e.title === 'string') this.title = e.title;
      return;
    }
    await this.finish(event.run);
  }

  private setStep(step: string): void {
    this.step = step;
    this.running = true;
    this.scheduleEdit();
  }

  private scheduleEdit(): void {
    if (this.editTimer || this.closed) return;
    const interval = this.service.config.relay.edit_interval_ms;
    const wait = Math.max(0, this.lastEdit + interval - Date.now());
    this.editTimer = setTimeout(() => {
      this.editTimer = null;
      this.chain = this.chain.then(() => this.flushStep()).catch(() => undefined);
    }, wait);
  }

  private statusText(step: string): OutboundMessage {
    return { text: `${step}\n_${oneLine(this.title, 80)}_`, card: undefined };
  }

  private async flushStep(): Promise<void> {
    const runtime = this.runtime;
    if (!runtime || this.closed || !this.running || this.step === this.shownStep) return;
    this.lastEdit = Date.now();
    this.shownStep = this.step;
    if (!this.statusId) {
      this.statusId = await this.service.reply(runtime, this.where, { ...this.statusText(this.step), replyTo: this.replyTo });
      if (this.statusId) this.service.store.mapMessage(this.connectorId, this.where.chatId, this.statusId, this.row.id);
    } else {
      await runtime.connector.edit(this.where, this.statusId, this.statusText(this.step)).catch(() => undefined);
    }
  }

  private startTyping(): void {
    if (this.typingTimer || !this.service.config.relay.typing) return;
    const beat = (): void => void this.runtime?.connector.typing(this.where).catch(() => undefined);
    beat();
    this.typingTimer = setInterval(beat, 4500);
    this.typingTimer.unref();
  }

  private stopTyping(): void {
    if (this.typingTimer) clearInterval(this.typingTimer);
    this.typingTimer = null;
  }

  private async promptPermission(request: AgentPermissionRequest): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) return;
    const actionId = this.service.addAction(this.identityId, this.connectorId, chatKeyOf(this.where), { kind: 'perm', sessionId: this.row.id, requestId: request.id, promptId: '' });
    const text = [
      `🔐 **Approval needed** — _${oneLine(this.title, 60)}_`,
      `\`${request.tool}\`: ${oneLine(request.summary, 300)}`,
      request.reason ? `Why it asks: ${oneLine(request.reason, 200)}` : '',
      runtime.connector.buttons ? BUTTONS_NOTE : 'Reply /approve or /deny [reason].',
    ].filter(Boolean).join('\n');
    this.prompts.set(request.id, { messageId: null, actionId, text, kind: 'perm' });
    const messageId = await this.service.reply(runtime, this.where, {
      text,
      buttons: [[
        { label: '✅ Allow', data: `${actionId}:a`, style: 'success' },
        { label: '♾ Always (session)', data: `${actionId}:A`, style: 'primary' },
        { label: '⛔ Deny', data: `${actionId}:d`, style: 'danger' },
      ]],
    });
    const prompt = this.prompts.get(request.id);
    if (prompt) prompt.messageId = messageId;
    if (messageId) this.service.store.mapMessage(this.connectorId, this.where.chatId, messageId, this.row.id);
  }

  private async promptQuestion(question: AgentQuestion): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) return;
    const options = question.options.slice(0, 10);
    const actionId = this.service.addAction(this.identityId, this.connectorId, chatKeyOf(this.where), { kind: 'question', sessionId: this.row.id, requestId: question.id, options, promptId: '' });
    const text = `❓ ${question.question}${options.length ? (runtime.connector.buttons ? '\n_Pick one, or write your own answer._' : `\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}\n_Write your answer._`) : '\n_Write your answer._'}`;
    this.prompts.set(question.id, { messageId: null, actionId, text, kind: 'question' });
    const messageId = await this.service.reply(runtime, this.where, {
      text,
      buttons: options.map((option, index) => [{ label: oneLine(option, 60), data: `${actionId}:${index}`, style: 'secondary' as const }]),
    });
    const prompt = this.prompts.get(question.id);
    if (prompt) prompt.messageId = messageId;
    if (messageId) this.service.store.mapMessage(this.connectorId, this.where.chatId, messageId, this.row.id);
  }

  private async editPrompt(messageId: string, text: string): Promise<void> {
    await this.runtime?.connector.edit(this.where, messageId, { text, buttons: [] }).catch(() => undefined);
  }

  permissionAnswered(requestId: string, decision: string, who: string): void {
    const prompt = this.prompts.get(requestId);
    if (!prompt) return;
    this.prompts.delete(requestId);
    const verdict = decision === 'deny' ? '⛔ Denied' : decision === 'allow_always' ? '♾ Allowed for this session' : '✅ Allowed once';
    if (prompt.messageId) this.chain = this.chain.then(() => this.editPrompt(prompt.messageId as string, `${prompt.text}\n\n${verdict} by ${who}`)).catch(() => undefined);
  }

  questionAnswered(requestId: string, answer: string, who: string): void {
    const prompt = this.prompts.get(requestId);
    if (!prompt) return;
    this.prompts.delete(requestId);
    if (prompt.messageId) this.chain = this.chain.then(() => this.editPrompt(prompt.messageId as string, `${prompt.text}\n\n↳ ${oneLine(answer, 200)} (${who})`)).catch(() => undefined);
  }

  private async finish(run: AgentRunSummary): Promise<void> {
    const runtime = this.runtime;
    this.stopTyping();
    if (this.editTimer) clearTimeout(this.editTimer);
    this.editTimer = null;
    this.running = false;
    if (!runtime) return this.close();
    const tokens = run.usage.total_tokens >= 1000 ? `${(run.usage.total_tokens / 1000).toFixed(1)}k` : String(run.usage.total_tokens);
    const verdict = run.status === 'completed' ? '✅ Done' : run.status === 'aborted' ? '⏹ Stopped' : run.status === 'max_turns' ? '⚠️ Stopped at the turn limit' : '❌ Failed';
    const summary = `${verdict} · ${run.turns} turn${run.turns === 1 ? '' : 's'} · ${tokens} tokens\n_${oneLine(this.title, 80)}_`;
    if (this.statusId) await runtime.connector.edit(this.where, this.statusId, { text: summary }).catch(() => undefined);
    const answer = run.final_text.trim();
    if (answer) {
      this.service.store.setSessionNote(this.row.id, answer.slice(-400));
      const limit = this.service.config.relay.answer_as_file_chars;
      let messageId: string | null;
      if (answer.length > limit) {
        messageId = await this.service.reply(runtime, this.where, { text: `${answer.slice(0, 1500)}…\n\n_(the whole answer is in the attached file)_`, replyTo: this.replyTo });
        await this.service.replyFile(runtime, this.where, { kind: 'document', name: 'answer.md', mime: 'text/markdown', data: Buffer.from(answer, 'utf8') });
      } else {
        messageId = await this.service.reply(runtime, this.where, { text: answer, replyTo: this.statusId ? null : this.replyTo });
      }
      if (messageId) this.service.store.mapMessage(this.connectorId, this.where.chatId, messageId, this.row.id);
    } else if (!this.statusId) {
      await this.service.reply(runtime, this.where, { text: summary });
    }
    if (run.status === 'error' && run.error) await this.service.reply(runtime, this.where, { text: `❌ ${oneLine(run.error.message, 400)}`, format: 'plain' });
    this.close();
  }

  /** The send failed before a run started: nothing will come. */
  closeIfIdle(): void {
    if (!this.running && this.prompts.size === 0) this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTyping();
    if (this.editTimer) clearTimeout(this.editTimer);
    this.unsubscribe?.();
    for (const prompt of this.prompts.values()) this.service.dropAction(prompt.actionId);
    this.onClose();
  }
}
