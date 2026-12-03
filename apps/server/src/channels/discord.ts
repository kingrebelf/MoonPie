import { WebSocket } from 'ws';
import { CHANNEL_COMMANDS, type ChannelBotInfo } from '@moonpie/shared';
import {
  ChatPacer, FatalConnectorError, FloodError, sleep,
  type Button, type ChatRef, type Connector, type InboundAttachment, type InboundEvent, type InboundUser, type OutboundFile, type OutboundMessage,
} from './connector.js';
import { markdownToDiscord, splitMessage } from './format.js';

/**
 * Discord bot connector: a minimal gateway client of our own (identify, heartbeat with zombie detection, resume,
 * reconnect, invalid-session handling) over the `ws` package the server already uses, plus the REST calls we need.
 *
 * Why not discord.js: it pulls in a dozen packages (undici, @discordjs/ws, rest, collection, builders, ...), caches
 * every guild, member and channel it sees, and wants its own process model. The bot needs four gateway opcodes,
 * two dispatch events and about ten REST routes; that is a few hundred lines we can read and test against a fake.
 *
 * Intents: GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES and MESSAGE_CONTENT (privileged: turned on in the developer
 * portal, Bot → Privileged Gateway Intents).
 */

export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
/** View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Embed Links, Attach Files, Read Message History. */
export const DISCORD_PERMISSIONS = (1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 35n) | (1n << 14n) | (1n << 15n) | (1n << 16n);

export function discordInviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot+applications.commands&permissions=${DISCORD_PERMISSIONS.toString()}`;
}

export interface DiscordDeps {
  token: string;
  /** `https://discord.com/api/v10` unless a test fake is used. */
  apiBase: string;
  /** Gateway address; default: what `GET /gateway/bot` says. */
  gatewayUrl: string | null;
  registerCommands: boolean;
  /** Download an attachment (the server's guarded fetch: public addresses only). */
  fetchAttachment: (url: string, maxBytes: number) => Promise<Buffer>;
  maxFloodWaitS?: number;
}

interface DUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

interface DMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DUser;
  content: string;
  mentions?: DUser[];
  attachments?: { id: string; filename: string; content_type?: string; size: number; url: string }[];
  referenced_message?: { id: string; author?: DUser } | null;
  message_reference?: { message_id?: string };
}

interface DInteraction {
  id: string;
  token: string;
  type: number;
  application_id: string;
  channel_id?: string;
  guild_id?: string;
  member?: { user: DUser };
  user?: DUser;
  message?: { id: string };
  data?: { name?: string; custom_id?: string; options?: { name: string; value: unknown }[] };
}

const MAX_TEXT = 2000;
/** Close codes after which reconnecting cannot help. */
const FATAL_CLOSE: Record<number, string> = {
  4004: 'Discord refused the bot token (4004 authentication failed). Reset the token in the developer portal and paste it again.',
  4010: 'Discord: invalid shard (4010).',
  4011: 'Discord: this bot needs sharding (4011); it is in too many servers for one connection.',
  4012: 'Discord: invalid gateway API version (4012).',
  4013: 'Discord: invalid intents (4013).',
  4014: 'Discord refused the Message Content intent (4014 disallowed intents). Developer portal → your application → Bot → Privileged Gateway Intents → turn on "Message Content Intent", save, then restart this connector.',
};

export class DiscordConnector implements Connector {
  readonly platform = 'discord' as const;
  readonly maxText = MAX_TEXT;
  readonly buttons = true;
  private botId: string | null = null;
  private applicationId: string | null = null;
  /** Gateway session, kept across reconnects so the connection can be resumed. */
  private session: { id: string; resumeUrl: string; seq: number | null } | null = null;
  private seq: number | null = null;
  /** A slash command answered "thinking…": the first reply in that channel edits it. */
  private readonly interactions = new Map<string, { token: string; at: number }>();
  /** Threads this bot opened, and the channel each lives in (for the allow-list). */
  private readonly threadParents = new Map<string, string>();
  private readonly pacer = new ChatPacer(250);

  constructor(private readonly deps: DiscordDeps) {}

  private api(path: string): string {
    return `${this.deps.apiBase.replace(/\/+$/, '')}${path}`;
  }

  /** One REST call. Waits out 429s (`retry_after`) a few times. */
  async rest<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, options: { timeoutMs?: number; auth?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const form = body instanceof FormData;
      const headers: Record<string, string> = { 'user-agent': 'DiscordBot (https://github.com/moonpie, 0.1)' };
      if (options.auth !== false) headers.authorization = `Bot ${this.deps.token}`;
      if (body !== undefined && !form) headers['content-type'] = 'application/json';
      const response = await fetch(this.api(path), {
        method,
        headers,
        body: body === undefined ? undefined : form ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      if (response.ok) return parsed as T;
      if (response.status === 429) {
        const wait = Number(parsed.retry_after ?? response.headers.get('retry-after') ?? 1);
        if (attempt < 4 && wait <= (this.deps.maxFloodWaitS ?? 60)) {
          await sleep(Math.max(50, wait * 1000));
          continue;
        }
        throw new FloodError(wait, `Discord rate limit: retry after ${wait} s`);
      }
      if (response.status === 401) throw new FatalConnectorError('Discord refused the bot token (401). Reset the token in the developer portal and paste it again.');
      const route = path.replace(/\/webhooks\/\d+\/[^/]+/, '/webhooks/…');
      throw new Error(`Discord ${method} ${route}: ${response.status} ${typeof parsed.message === 'string' ? parsed.message : ''}`.trim());
    }
  }

  async verify(): Promise<{ bot: ChannelBotInfo; warnings: string[]; inviteUrl: string | null }> {
    const me = await this.rest<DUser>('GET', '/users/@me');
    const app = await this.rest<{ id: string; flags?: number; name?: string }>('GET', '/oauth2/applications/@me');
    this.botId = me.id;
    this.applicationId = app.id;
    const warnings: string[] = [];
    const flags = app.flags ?? 0;
    if ((flags & ((1 << 18) | (1 << 19))) === 0) {
      warnings.push('The Message Content intent looks off. Developer portal → your application → Bot → Privileged Gateway Intents → turn on "Message Content Intent" and save; without it the bot cannot read what you write (slash commands still work).');
    }
    const invite = discordInviteUrl(app.id);
    return {
      bot: { id: me.id, username: me.username, display_name: me.global_name ?? me.username, link: invite, application_id: app.id },
      warnings,
      inviteUrl: invite,
    };
  }

  private async registerCommands(): Promise<void> {
    if (!this.applicationId) return;
    const commands = CHANNEL_COMMANDS.map((command) => ({
      name: command.name,
      description: command.description.slice(0, 100),
      type: 1,
      options: command.args
        ? [{ type: 3, name: command.name === 'link' ? 'code' : 'text', description: command.args.slice(0, 100), required: command.args.startsWith('<') }]
        : [],
    }));
    await this.rest('PUT', `/applications/${this.applicationId}/commands`, commands);
  }

  async run(sink: (event: InboundEvent) => void, signal: AbortSignal, onConnected: () => void): Promise<void> {
    if (!this.botId) {
      await this.verify();
      if (this.deps.registerCommands) await this.registerCommands().catch(() => undefined);
    }
    const base = this.session?.resumeUrl ?? this.deps.gatewayUrl ?? (await this.rest<{ url: string }>('GET', '/gateway/bot')).url;
    const url = `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: 15_000, maxPayload: 16 * 1024 * 1024 });
      let heartbeat: NodeJS.Timeout | null = null;
      let firstBeat: NodeJS.Timeout | null = null;
      let acked = true;
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (heartbeat) clearInterval(heartbeat);
        if (firstBeat) clearTimeout(firstBeat);
        signal.removeEventListener('abort', onAbort);
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
        if (error) reject(error);
        else resolve();
      };
      const send = (payload: unknown): void => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
      };
      const beat = (): void => {
        if (!acked) {
          // No ACK for the last heartbeat: a zombie connection. Reconnect and resume.
          socket.close(4000, 'heartbeat not acknowledged');
          finish(new Error('Discord did not acknowledge a heartbeat; reconnecting'));
          return;
        }
        acked = false;
        send({ op: 1, d: this.seq });
      };
      const onAbort = (): void => {
        // 1000 ends the session for good; we are stopping.
        this.session = null;
        socket.close(1000, 'stopping');
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      socket.on('message', (raw) => {
        let packet: { op: number; d: unknown; s?: number | null; t?: string | null };
        try {
          packet = JSON.parse(raw.toString()) as typeof packet;
        } catch {
          return;
        }
        if (typeof packet.s === 'number') {
          this.seq = packet.s;
          if (this.session) this.session.seq = packet.s;
        }
        switch (packet.op) {
          case 10: {
            const interval = Number((packet.d as { heartbeat_interval?: number }).heartbeat_interval ?? 41_250);
            firstBeat = setTimeout(() => {
              beat();
              heartbeat = setInterval(beat, interval);
            }, Math.floor(interval * Math.random()));
            if (this.session) {
              send({ op: 6, d: { token: this.deps.token, session_id: this.session.id, seq: this.session.seq ?? this.seq } });
            } else {
              send({ op: 2, d: { token: this.deps.token, intents: DISCORD_INTENTS, properties: { os: process.platform, browser: 'moonpie', device: 'moonpie' } } });
            }
            break;
          }
          case 11:
            acked = true;
            break;
          case 1:
            send({ op: 1, d: this.seq });
            break;
          case 7:
            socket.close(4000, 'reconnect requested');
            finish(new Error('Discord asked for a reconnect'));
            break;
          case 9: {
            if (packet.d !== true) {
              this.session = null;
              this.seq = null;
            }
            finish(new Error('Discord invalidated the session'));
            break;
          }
          case 0:
            this.dispatch(packet.t ?? '', packet.d, sink, onConnected);
            break;
          default:
            break;
        }
      });
      socket.on('close', (code) => {
        const fatal = FATAL_CLOSE[code];
        if (fatal) {
          this.session = null;
          finish(new FatalConnectorError(fatal));
          return;
        }
        if (code === 4007 || code === 4009) {
          this.session = null;
          this.seq = null;
        }
        finish(signal.aborted ? undefined : new Error(`the Discord gateway closed the connection (${code})`));
      });
      socket.on('error', (error) => finish(new Error(`Discord gateway: ${error.message}`)));
    });
  }

  private dispatch(type: string, data: unknown, sink: (event: InboundEvent) => void, onConnected: () => void): void {
    if (type === 'READY') {
      const ready = data as { session_id: string; resume_gateway_url?: string; user?: DUser; application?: { id: string } };
      this.session = { id: ready.session_id, resumeUrl: ready.resume_gateway_url ?? this.deps.gatewayUrl ?? '', seq: this.seq };
      if (ready.user?.id) this.botId = ready.user.id;
      if (ready.application?.id) this.applicationId = ready.application.id;
      onConnected();
      return;
    }
    if (type === 'RESUMED') {
      onConnected();
      return;
    }
    if (type === 'MESSAGE_CREATE') this.onMessage(data as DMessage, sink);
    if (type === 'INTERACTION_CREATE') void this.onInteraction(data as DInteraction, sink);
  }

  private user(user: DUser | undefined): InboundUser {
    return { id: user?.id ?? '0', username: user?.username ?? null, displayName: user?.global_name ?? user?.username ?? 'someone', isBot: user?.bot === true };
  }

  private chatOf(channelId: string, guildId: string | undefined): InboundEvent['chat'] {
    return { chatId: channelId, threadId: null, type: guildId ? 'group' : 'dm', guildId: guildId ?? null, parentId: this.threadParents.get(channelId) ?? null };
  }

  private onMessage(message: DMessage, sink: (event: InboundEvent) => void): void {
    if (message.author.bot) return;
    const chat = this.chatOf(message.channel_id, message.guild_id);
    let text = message.content ?? '';
    // A thread this bot opened for a session is a conversation with it: no mention needed there.
    let addressed = chat.type === 'dm' || this.threadParents.has(message.channel_id);
    if (this.botId) {
      const mention = new RegExp(`<@!?${this.botId}>`, 'g');
      if (mention.test(text) || message.mentions?.some((user) => user.id === this.botId)) {
        addressed = true;
        text = text.replace(mention, '').trim();
      }
    }
    const replyToBot = Boolean(this.botId && message.referenced_message?.author?.id === this.botId);
    if (replyToBot) addressed = true;
    if (/^[/!][A-Za-z]/.test(text)) {
      text = `/${text.slice(1)}`;
      addressed = true;
    }
    const attachments: InboundAttachment[] = (message.attachments ?? []).map((file) => {
      const mime = file.content_type ?? 'application/octet-stream';
      const kind: InboundAttachment['kind'] = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? (/voice|ogg/.test(mime + file.filename) ? 'voice' : 'audio') : mime.startsWith('video/') ? 'video' : 'document';
      return { kind, name: file.filename, mime, size: file.size, fetch: (max: number) => (file.size > max ? Promise.reject(new Error('the file is too large')) : this.deps.fetchAttachment(file.url, max)) };
    });
    if (!text.trim() && attachments.length === 0) return;
    sink({
      kind: 'message',
      chat,
      user: this.user(message.author),
      messageId: message.id,
      text: text.trim(),
      replyToMessageId: message.referenced_message?.id ?? message.message_reference?.message_id ?? null,
      replyToBot,
      addressed,
      attachments,
    });
  }

  private async onInteraction(interaction: DInteraction, sink: (event: InboundEvent) => void): Promise<void> {
    const channelId = interaction.channel_id;
    if (!channelId) return;
    const user = this.user(interaction.member?.user ?? interaction.user);
    const chat = this.chatOf(channelId, interaction.guild_id);
    const respond = (body: unknown): Promise<unknown> =>
      this.rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, body, { auth: false }).catch(() => undefined);
    if (interaction.type === 2 && interaction.data?.name) {
      // Slash command: "thinking…" now (Discord wants an answer within 3 s); the first reply edits it.
      this.interactions.set(channelId, { token: interaction.token, at: Date.now() });
      await respond({ type: 5 });
      const args = (interaction.data.options ?? []).map((option) => String(option.value ?? '')).join(' ').trim();
      sink({ kind: 'message', chat, user, messageId: `i:${interaction.id}`, text: `/${interaction.data.name}${args ? ` ${args}` : ''}`, replyToMessageId: null, replyToBot: false, addressed: true, attachments: [] });
      return;
    }
    if (interaction.type === 3 && interaction.data?.custom_id && interaction.message) {
      await respond({ type: 6 });
      sink({ kind: 'action', chat, user, messageId: interaction.message.id, data: interaction.data.custom_id, ack: async () => undefined });
    }
  }

  private components(buttons: Button[][] | undefined): unknown[] {
    if (!buttons?.length) return [];
    const style = { primary: 1, secondary: 2, success: 3, danger: 4 } as const;
    return buttons.slice(0, 5).map((row) => ({
      type: 1,
      components: row.slice(0, 5).map((button) => ({ type: 2, style: style[button.style ?? 'secondary'], label: button.label.slice(0, 80), custom_id: button.data.slice(0, 100) })),
    }));
  }

  private embeds(message: OutboundMessage): unknown[] {
    const card = message.card;
    if (!card) return [];
    const color = { ok: 0x2ecc71, warn: 0xf1c40f, danger: 0xe74c3c, info: 0x5865f2 }[card.color ?? 'info'];
    return [{ title: card.title.slice(0, 256), description: card.description?.slice(0, 4000), color, fields: (card.fields ?? []).slice(0, 25).map((field) => ({ name: field.name.slice(0, 256), value: field.value.slice(0, 1024) || '—', inline: true })) }];
  }

  async send(chat: ChatRef, message: OutboundMessage): Promise<string> {
    const pieces = message.text ? splitMessage(message.format === 'plain' ? message.text : markdownToDiscord(message.text), MAX_TEXT) : [''];
    let last = '';
    for (const [index, piece] of pieces.entries()) {
      const final = index === pieces.length - 1;
      const body = {
        content: piece,
        allowed_mentions: { parse: [] },
        ...(final ? { components: this.components(message.buttons), embeds: this.embeds(message) } : {}),
        ...(index === 0 && message.replyTo && !message.replyTo.startsWith('i:') ? { message_reference: { message_id: message.replyTo, fail_if_not_exists: false } } : {}),
      };
      const pending = index === 0 ? this.takeInteraction(chat.chatId) : null;
      const sent = await this.pacer.run(chat.chatId, async () =>
        pending && this.applicationId
          ? this.rest<{ id: string }>('PATCH', `/webhooks/${this.applicationId}/${pending}/messages/@original`, body, { auth: false })
          : this.rest<{ id: string }>('POST', `/channels/${chat.chatId}/messages`, body),
      );
      last = sent.id;
    }
    return last;
  }

  private takeInteraction(channelId: string): string | null {
    const pending = this.interactions.get(channelId);
    this.interactions.delete(channelId);
    return pending && Date.now() - pending.at < 14 * 60_000 ? pending.token : null;
  }

  async edit(chat: ChatRef, messageId: string, message: OutboundMessage): Promise<void> {
    let content = message.format === 'plain' ? message.text : markdownToDiscord(message.text);
    if (content.length > MAX_TEXT) content = `${content.slice(0, MAX_TEXT - 1)}…`;
    await this.pacer.run(chat.chatId, () =>
      this.rest('PATCH', `/channels/${chat.chatId}/messages/${messageId}`, { content, components: this.components(message.buttons), embeds: this.embeds(message), allowed_mentions: { parse: [] } }),
    );
  }

  async sendFile(chat: ChatRef, file: OutboundFile, replyTo?: string | null): Promise<string> {
    const form = new FormData();
    form.set('payload_json', JSON.stringify({
      content: file.caption ? markdownToDiscord(file.caption).slice(0, MAX_TEXT) : '',
      allowed_mentions: { parse: [] },
      attachments: [{ id: 0, filename: file.name }],
      ...(replyTo && !replyTo.startsWith('i:') ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
    }));
    form.set('files[0]', new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
    const sent = await this.pacer.run(chat.chatId, () => this.rest<{ id: string }>('POST', `/channels/${chat.chatId}/messages`, form, { timeoutMs: 180_000 }));
    return sent.id;
  }

  async typing(chat: ChatRef): Promise<void> {
    await this.rest('POST', `/channels/${chat.chatId}/typing`).catch(() => undefined);
  }

  async openThread(chat: ChatRef, messageId: string, name: string): Promise<ChatRef | null> {
    const title = name.slice(0, 95) || 'Session';
    const thread = messageId.startsWith('i:')
      ? await this.rest<{ id: string }>('POST', `/channels/${chat.chatId}/threads`, { name: title, type: 11, auto_archive_duration: 1440 })
      : await this.rest<{ id: string }>('POST', `/channels/${chat.chatId}/messages/${messageId}/threads`, { name: title, auto_archive_duration: 1440 });
    this.threadParents.set(thread.id, chat.chatId);
    return { chatId: thread.id, threadId: null };
  }

  /** Threads opened earlier (kept by the service across restarts). */
  rememberThread(threadId: string, parentId: string): void {
    this.threadParents.set(threadId, parentId);
  }
}
