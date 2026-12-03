import { WebSocket } from 'ws';
import type { ChannelBotInfo } from '@moonpie/shared';
import {
  ChatPacer, FatalConnectorError, FloodError, downloadCapped, sleep,
  type Button, type ChatRef, type Connector, type InboundAttachment, type InboundEvent, type OutboundFile, type OutboundMessage,
} from './connector.js';
import { markdownToSlack, splitMessage } from './format.js';

/**
 * Slack connector in Socket Mode: Slack pushes events over a WebSocket this server opens (with the app-level
 * `xapp-` token), so no public Request URL is needed. Messages go out with the bot token (`xoxb-`) over the Web API.
 * Slash commands arrive as one command, `/moonpie <command> <args>` (register it in the app's settings); in a
 * channel the bot answers in a thread under the message that addressed it.
 */

export interface SlackDeps {
  token: string;
  appToken: string;
  /** `https://slack.com/api` unless a test fake is used. */
  apiBase: string;
}

interface SlackFile {
  id: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

const MAX_TEXT = 3900;

export class SlackConnector implements Connector {
  readonly platform = 'slack' as const;
  readonly maxText = MAX_TEXT;
  readonly buttons = true;
  private botUserId: string | null = null;
  private readonly pacer = new ChatPacer(1000);

  constructor(private readonly deps: SlackDeps) {}

  async call<T extends { ok: boolean }>(method: string, body: Record<string, unknown>, options: { token?: string; signal?: AbortSignal } = {}): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(`${this.deps.apiBase.replace(/\/+$/, '')}/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token ?? this.deps.token}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: options.signal ?? AbortSignal.timeout(30_000),
      });
      if (response.status === 429) {
        const wait = Number(response.headers.get('retry-after') ?? 1);
        if (attempt < 4 && wait <= 60) {
          await sleep(wait * 1000, options.signal);
          continue;
        }
        throw new FloodError(wait, 'Slack rate limit');
      }
      const parsed = (await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))) as T & { error?: string };
      if (parsed.ok) return parsed;
      if (['invalid_auth', 'not_authed', 'token_revoked', 'account_inactive', 'token_expired'].includes(String(parsed.error))) {
        throw new FatalConnectorError(`Slack refused a token (${parsed.error}). Copy the bot token (xoxb-) and the app-level token (xapp-) again.`);
      }
      throw new Error(`Slack ${method}: ${parsed.error ?? 'failed'}`);
    }
  }

  async verify(): Promise<{ bot: ChannelBotInfo; warnings: string[]; inviteUrl: string | null }> {
    const auth = await this.call<{ ok: boolean; user_id: string; user: string; team: string; url?: string }>('auth.test', {});
    this.botUserId = auth.user_id;
    // The app-level token must be able to open a Socket Mode connection (we do not connect here).
    await this.call('apps.connections.open', {}, { token: this.deps.appToken });
    return { bot: { id: auth.user_id, username: auth.user, display_name: `${auth.user} (${auth.team})`, link: auth.url ?? null }, warnings: [], inviteUrl: null };
  }

  async run(sink: (event: InboundEvent) => void, signal: AbortSignal, onConnected: () => void): Promise<void> {
    if (!this.botUserId) await this.verify();
    const open = await this.call<{ ok: boolean; url: string }>('apps.connections.open', {}, { token: this.deps.appToken });
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(open.url, { handshakeTimeout: 15_000 });
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        socket.terminate();
        if (error) reject(error);
        else resolve();
      };
      const onAbort = (): void => finish();
      signal.addEventListener('abort', onAbort, { once: true });
      socket.on('message', (raw) => {
        let envelope: { type?: string; envelope_id?: string; payload?: Record<string, unknown> };
        try {
          envelope = JSON.parse(raw.toString()) as typeof envelope;
        } catch {
          return;
        }
        if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        if (envelope.type === 'hello') onConnected();
        else if (envelope.type === 'disconnect') finish(new Error('Slack asked for a reconnect'));
        else if (envelope.type === 'events_api') this.onEvent((envelope.payload?.event ?? {}) as Record<string, unknown>, sink);
        else if (envelope.type === 'interactive') this.onInteractive(envelope.payload ?? {}, sink);
        else if (envelope.type === 'slash_commands') this.onSlash(envelope.payload ?? {}, sink);
      });
      socket.on('close', () => finish(signal.aborted ? undefined : new Error('the Slack socket closed')));
      socket.on('error', (error) => finish(new Error(`Slack socket: ${error.message}`)));
    });
  }

  private onEvent(event: Record<string, unknown>, sink: (event: InboundEvent) => void): void {
    if (event.type !== 'message' && event.type !== 'app_mention') return;
    if (event.bot_id || (event.subtype && event.subtype !== 'file_share') || event.user === this.botUserId) return;
    const channel = String(event.channel ?? '');
    const dm = event.channel_type === 'im';
    // In a channel the answer goes in a thread: an app_mention and the plain message of it both arrive; take one.
    if (!dm && event.type === 'message' && this.botUserId && String(event.text ?? '').includes(`<@${this.botUserId}>`)) return;
    let text = String(event.text ?? '');
    let addressed = dm || event.type === 'app_mention';
    if (this.botUserId) text = text.split(`<@${this.botUserId}>`).join('').trim();
    if (/^[!/][A-Za-z]/.test(text)) {
      text = `/${text.slice(1)}`;
      addressed = true;
    }
    const ts = String(event.ts ?? '');
    const thread = typeof event.thread_ts === 'string' ? event.thread_ts : dm ? null : ts;
    const files = (Array.isArray(event.files) ? event.files : []) as SlackFile[];
    const attachments: InboundAttachment[] = files.map((file) => {
      const mime = file.mimetype ?? 'application/octet-stream';
      const kind: InboundAttachment['kind'] = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'voice' : mime.startsWith('video/') ? 'video' : 'document';
      return { kind, name: file.name ?? 'file', mime, size: file.size ?? null, fetch: (max: number) => this.download(file.url_private_download ?? file.url_private ?? '', max) };
    });
    if (!text && attachments.length === 0) return;
    sink({
      kind: 'message',
      chat: { chatId: channel, threadId: thread, type: dm ? 'dm' : 'group' },
      user: { id: String(event.user ?? ''), username: null, displayName: String(event.user ?? 'someone') },
      messageId: ts,
      text,
      replyToMessageId: null,
      replyToBot: false,
      addressed,
      attachments,
    });
  }

  private onInteractive(payload: Record<string, unknown>, sink: (event: InboundEvent) => void): void {
    if (payload.type !== 'block_actions') return;
    const user = payload.user as { id?: string; username?: string; name?: string } | undefined;
    const channel = payload.channel as { id?: string } | undefined;
    const message = payload.message as { ts?: string; thread_ts?: string } | undefined;
    const action = (payload.actions as { value?: string; action_id?: string }[] | undefined)?.[0];
    if (!user?.id || !channel?.id || !message?.ts || !action) return;
    const dm = channel.id.startsWith('D');
    sink({
      kind: 'action',
      chat: { chatId: channel.id, threadId: dm ? null : (message.thread_ts ?? null), type: dm ? 'dm' : 'group' },
      user: { id: user.id, username: user.username ?? null, displayName: user.name ?? user.username ?? user.id },
      messageId: message.ts,
      data: action.value ?? action.action_id ?? '',
      ack: async () => undefined,
    });
  }

  private onSlash(payload: Record<string, unknown>, sink: (event: InboundEvent) => void): void {
    const channel = String(payload.channel_id ?? '');
    const dm = channel.startsWith('D');
    const text = String(payload.text ?? '').trim();
    sink({
      kind: 'message',
      chat: { chatId: channel, threadId: null, type: dm ? 'dm' : 'group' },
      user: { id: String(payload.user_id ?? ''), username: String(payload.user_name ?? '') || null, displayName: String(payload.user_name ?? payload.user_id ?? 'someone') },
      messageId: `slash:${Date.now()}`,
      text: text ? `/${text.replace(/^\//, '')}` : '/help',
      replyToMessageId: null,
      replyToBot: false,
      addressed: true,
      attachments: [],
    });
  }

  private async download(url: string, maxBytes: number): Promise<Buffer> {
    const api = new URL(this.deps.apiBase);
    // The bot token goes only to Slack's own file hosts (or the test fake's host), redirects included (SEC-27).
    const slack = (target: URL): boolean => (target.protocol === 'https:' && (target.hostname === 'files.slack.com' || target.hostname.endsWith('.slack.com'))) || target.host === api.host;
    const target = new URL(url);
    if (!slack(target)) throw new Error('a Slack file outside Slack was refused');
    return downloadCapped(target, { maxBytes, label: 'Slack file download', headersFor: (next) => (slack(next) ? { authorization: `Bearer ${this.deps.token}` } : null), follow: slack, maxRedirects: 3 });
  }

  private blocks(text: string, buttons: Button[][] | undefined, card: OutboundMessage['card']): unknown[] | undefined {
    if (!buttons?.length && !card) return undefined;
    const blocks: unknown[] = [];
    if (text) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2900) } });
    if (card) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${card.title}*${card.description ? `\n${card.description}` : ''}` } });
      if (card.fields?.length) blocks.push({ type: 'section', fields: card.fields.slice(0, 10).map((field) => ({ type: 'mrkdwn', text: `*${field.name}*\n${markdownToSlack(field.value).slice(0, 1900)}` })) });
    }
    for (const row of buttons ?? []) {
      const style = (value: Button['style']): string | undefined => (value === 'danger' ? 'danger' : value === 'success' || value === 'primary' ? 'primary' : undefined);
      blocks.push({ type: 'actions', elements: row.slice(0, 5).map((button) => ({ type: 'button', text: { type: 'plain_text', text: button.label.slice(0, 75) }, value: button.data, action_id: button.data, ...(style(button.style) ? { style: style(button.style) } : {}) })) });
    }
    return blocks;
  }

  async send(chat: ChatRef, message: OutboundMessage): Promise<string> {
    const source = message.format === 'plain' ? message.text : markdownToSlack(message.text);
    const pieces = splitMessage(source || (message.card?.title ?? ' '), MAX_TEXT);
    let last = '';
    for (const [index, piece] of pieces.entries()) {
      const final = index === pieces.length - 1;
      const blocks = final ? this.blocks(piece, message.buttons, message.card) : undefined;
      const sent = await this.pacer.run(chat.chatId, () =>
        this.call<{ ok: boolean; ts: string }>('chat.postMessage', { channel: chat.chatId, text: piece, ...(blocks ? { blocks } : {}), ...(chat.threadId ? { thread_ts: chat.threadId } : {}), unfurl_links: false, mrkdwn: message.format !== 'plain' }),
      );
      last = sent.ts;
    }
    return last;
  }

  async edit(chat: ChatRef, messageId: string, message: OutboundMessage): Promise<void> {
    const text = (message.format === 'plain' ? message.text : markdownToSlack(message.text)).slice(0, MAX_TEXT);
    const blocks = this.blocks(text, message.buttons, message.card);
    await this.pacer.run(chat.chatId, () => this.call('chat.update', { channel: chat.chatId, ts: messageId, text, blocks: blocks ?? [] }));
  }

  async sendFile(chat: ChatRef, file: OutboundFile): Promise<string> {
    const upload = await this.call<{ ok: boolean; upload_url: string; file_id: string }>('files.getUploadURLExternal', { filename: file.name, length: file.data.length });
    const response = await fetch(upload.upload_url, { method: 'POST', body: new Uint8Array(file.data), headers: { 'content-type': file.mime }, signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`Slack upload: HTTP ${response.status}`);
    await this.call('files.completeUploadExternal', {
      files: [{ id: upload.file_id, title: file.name }],
      channel_id: chat.chatId,
      ...(chat.threadId ? { thread_ts: chat.threadId } : {}),
      ...(file.caption ? { initial_comment: markdownToSlack(file.caption) } : {}),
    });
    return upload.file_id;
  }

  async typing(): Promise<void> {
    // Bots have no typing indicator in Slack's Web API.
  }
}
