import { CHANNEL_COMMANDS, type ChannelBotInfo } from '@moonpie/shared';
import {
  ChatPacer, FatalConnectorError, FloodError, sleep,
  type ChatRef, type Connector, type InboundAttachment, type InboundEvent, type InboundUser, type OutboundFile, type OutboundMessage,
} from './connector.js';
import { markdownToHtml, markdownToPlain, splitMessage } from './format.js';

/**
 * Telegram Bot API connector. Long polling (`getUpdates`) by default: an outbound HTTPS request that Telegram holds
 * open until something arrives, so nothing on this server is exposed. Webhook mode (Telegram POSTs updates to
 * `/api/channels/webhook/telegram/<id>`, checked by the secret token header) needs a public address.
 *
 * Text is sent as Telegram HTML (`parse_mode: HTML`), rendered from Markdown with everything else escaped; a
 * message Telegram cannot parse is sent again as plain text.
 */

export interface TelegramDeps {
  token: string;
  /** `https://api.telegram.org` unless a local Bot API server (or a test fake) is used. */
  apiBase: string;
  mode: 'polling' | 'webhook';
  /** Webhook mode: the public URL and the secret Telegram echoes in `X-Telegram-Bot-Api-Secret-Token`. */
  webhookUrl: string | null;
  webhookSecret: string | null;
  registerCommands: boolean;
  /** Persistent state (`offset`). */
  state: () => Record<string, unknown>;
  saveState: (state: Record<string, unknown>) => void;
  /** Long-poll timeout in seconds (Telegram holds the request this long). */
  pollTimeoutS?: number;
  /** Give up waiting for a flood limit longer than this and report it. */
  maxFloodWaitS?: number;
}

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
}

interface TgFileRef {
  file_id: string;
  file_size?: number;
  mime_type?: string;
  file_name?: string;
}

interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TgUser;
  chat: TgChat;
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number; from?: TgUser };
  photo?: (TgFileRef & { width: number; height: number })[];
  voice?: TgFileRef;
  audio?: TgFileRef;
  video?: TgFileRef;
  video_note?: TgFileRef;
  document?: TgFileRef;
  entities?: { type: string; offset: number; length: number }[];
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; message?: TgMessage; data?: string };
}

const ALLOWED_UPDATES = ['message', 'callback_query'];
const MAX_TEXT = 4096;
/** Split the Markdown source below the limit; HTML escaping lengthens it. */
const SOURCE_PIECE = 3500;

export class TelegramConnector implements Connector {
  readonly platform = 'telegram' as const;
  readonly maxText = MAX_TEXT;
  readonly buttons = true;
  private bot: { id: number; username: string } | null = null;
  private readonly pacer = new ChatPacer(350);
  private pushed: ((update: TgUpdate) => void) | null = null;

  constructor(private readonly deps: TelegramDeps) {}

  private url(method: string): string {
    return `${this.deps.apiBase.replace(/\/+$/, '')}/bot${this.deps.token}/${method}`;
  }

  /** One Bot API call. Waits out flood limits (`retry_after`) up to `maxFloodWaitS`, a few times. */
  async call<T>(method: string, body: Record<string, unknown> | FormData = {}, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const form = body instanceof FormData;
      const response = await fetch(this.url(method), {
        method: 'POST',
        body: form ? body : JSON.stringify(body),
        headers: form ? {} : { 'content-type': 'application/json' },
        signal,
      });
      let parsed: TgResponse<T>;
      try {
        parsed = (await response.json()) as TgResponse<T>;
      } catch {
        throw new Error(`Telegram ${method}: HTTP ${response.status} without a JSON answer`);
      }
      if (parsed.ok) return parsed.result as T;
      const code = parsed.error_code ?? response.status;
      const description = parsed.description ?? `HTTP ${response.status}`;
      if (code === 429) {
        const wait = Math.max(1, parsed.parameters?.retry_after ?? 1);
        if (attempt < 4 && wait <= (this.deps.maxFloodWaitS ?? 60)) {
          await sleep(wait * 1000, options.signal);
          if (options.signal?.aborted) throw new Error('stopped');
          continue;
        }
        throw new FloodError(wait, `Telegram flood limit: retry after ${wait} s`);
      }
      if (code === 401 || (code === 404 && method === 'getMe')) throw new FatalConnectorError(`Telegram refused the bot token (${description}). Paste the token from @BotFather again.`);
      throw new TelegramError(code, `Telegram ${method}: ${description}`);
    }
  }

  async verify(): Promise<{ bot: ChannelBotInfo; warnings: string[]; inviteUrl: string | null }> {
    const me = await this.call<TgUser & { can_read_all_group_messages?: boolean; can_join_groups?: boolean }>('getMe');
    this.bot = { id: me.id, username: me.username ?? '' };
    const warnings: string[] = [];
    if (me.can_read_all_group_messages === false) {
      warnings.push('Group privacy is on (the default): in groups the bot only sees commands, replies to it and @mentions. That is the safe setting; direct messages are not affected.');
    }
    return {
      bot: { id: String(me.id), username: me.username ?? null, display_name: me.first_name ?? me.username ?? 'Telegram bot', link: me.username ? `https://t.me/${me.username}` : null },
      warnings,
      inviteUrl: null,
    };
  }

  async run(sink: (event: InboundEvent) => void, signal: AbortSignal, onConnected: () => void): Promise<void> {
    await this.verify();
    if (this.deps.registerCommands) {
      await this.call('setMyCommands', { commands: CHANNEL_COMMANDS.map((command) => ({ command: command.name, description: command.description.slice(0, 256) })) }, { signal }).catch(() => undefined);
    }
    if (this.deps.mode === 'webhook') {
      if (!this.deps.webhookUrl || !this.deps.webhookSecret) throw new FatalConnectorError('webhook mode needs channels.public_base_url (an https address of this server)');
      await this.call('setWebhook', { url: this.deps.webhookUrl, secret_token: this.deps.webhookSecret, allowed_updates: ALLOWED_UPDATES }, { signal });
      onConnected();
      this.pushed = (update) => this.handle(update, sink);
      try {
        await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));
      } finally {
        this.pushed = null;
      }
      return;
    }
    // Polling and a webhook exclude each other: a webhook left set by an earlier run (or another tool) is removed.
    await this.call('deleteWebhook', { drop_pending_updates: false }, { signal });
    onConnected();
    let offset = Number(this.deps.state().offset ?? 0) || 0;
    const timeoutS = this.deps.pollTimeoutS ?? 25;
    while (!signal.aborted) {
      let updates: TgUpdate[];
      try {
        updates = await this.call<TgUpdate[]>('getUpdates', { offset, timeout: timeoutS, allowed_updates: ALLOWED_UPDATES }, { signal, timeoutMs: (timeoutS + 15) * 1000 });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramError && error.code === 409) {
          throw new Error('Telegram says another program is reading this bot\'s updates (409 Conflict). Stop the other program, or give Moon-Pie its own bot.');
        }
        throw error;
      }
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        this.handle(update, sink);
      }
      if (updates.length > 0) this.deps.saveState({ ...this.deps.state(), offset });
    }
  }

  pushUpdate(update: unknown): void {
    if (this.pushed && update && typeof update === 'object') this.pushed(update as TgUpdate);
  }

  private user(from: TgUser | undefined): InboundUser {
    const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || 'someone';
    return { id: String(from?.id ?? 0), username: from?.username ?? null, displayName: name, isBot: from?.is_bot === true };
  }

  private chatOf(message: TgMessage): { chatId: string; threadId: string | null; type: 'dm' | 'group'; title: string | null } {
    return {
      chatId: String(message.chat.id),
      threadId: message.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : null,
      type: message.chat.type === 'private' ? 'dm' : 'group',
      title: message.chat.title ?? null,
    };
  }

  private handle(update: TgUpdate, sink: (event: InboundEvent) => void): void {
    if (update.callback_query) {
      const query = update.callback_query;
      if (!query.message || !query.data) return;
      sink({
        kind: 'action',
        chat: this.chatOf(query.message),
        user: this.user(query.from),
        messageId: String(query.message.message_id),
        data: query.data,
        ack: async (text) => {
          await this.call('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text: text.slice(0, 200) } : {}) }).catch(() => undefined);
        },
      });
      return;
    }
    const message = update.message;
    if (!message || !message.from || message.from.is_bot) return;
    const chat = this.chatOf(message);
    let text = (message.text ?? message.caption ?? '').trim();
    const username = this.bot?.username ?? '';
    let addressed = chat.type === 'dm';
    const command = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(\s[\s\S]*)?$/.exec(text);
    if (command) {
      const target = command[2];
      if (target && username && target.toLowerCase() !== username.toLowerCase()) return; // a command for another bot
      text = `/${(command[1] as string).toLowerCase()}${command[3] ?? ''}`;
      addressed = true;
    }
    if (username && new RegExp(`@${username}\\b`, 'i').test(text)) {
      addressed = true;
      text = text.replace(new RegExp(`@${username}\\b`, 'ig'), '').trim();
    }
    const replyToBot = Boolean(message.reply_to_message?.from?.is_bot && this.bot && message.reply_to_message.from.id === this.bot.id);
    if (replyToBot) addressed = true;
    const attachments: InboundAttachment[] = [];
    const add = (kind: InboundAttachment['kind'], ref: TgFileRef | undefined, mime: string, name: string): void => {
      if (!ref) return;
      attachments.push({ kind, name: ref.file_name ?? name, mime: ref.mime_type ?? mime, size: ref.file_size ?? null, fetch: (max) => this.download(ref.file_id, max) });
    };
    if (message.photo?.length) add('image', message.photo[message.photo.length - 1], 'image/jpeg', 'photo.jpg');
    add('voice', message.voice, 'audio/ogg', 'voice.ogg');
    add('audio', message.audio, 'audio/mpeg', 'audio.mp3');
    add('video', message.video ?? message.video_note, 'video/mp4', 'video.mp4');
    if (message.document) {
      const mime = message.document.mime_type ?? 'application/octet-stream';
      add(mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : 'document', message.document, mime, 'file');
    }
    if (!text && attachments.length === 0) return;
    sink({
      kind: 'message',
      chat,
      user: this.user(message.from),
      messageId: String(message.message_id),
      text,
      replyToMessageId: message.reply_to_message ? String(message.reply_to_message.message_id) : null,
      replyToBot,
      addressed,
      attachments,
    });
  }

  private async download(fileId: string, maxBytes: number): Promise<Buffer> {
    const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new Error('Telegram did not give a download path for the file');
    if (file.file_size && file.file_size > maxBytes) throw new Error(`the file is too large (${Math.round(file.file_size / 1048576)} MiB)`);
    const response = await fetch(`${this.deps.apiBase.replace(/\/+$/, '')}/file/bot${this.deps.token}/${file.file_path}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`Telegram file download: HTTP ${response.status}`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('the file is too large');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  private render(message: OutboundMessage, text: string): { text: string; parse_mode?: 'HTML' } {
    if (message.format === 'plain') return { text };
    return { text: markdownToHtml(text), parse_mode: 'HTML' };
  }

  private cardText(message: OutboundMessage): string {
    const card = message.card;
    if (!card) return message.text;
    const lines = [`**${card.title}**`];
    if (card.description) lines.push(card.description);
    for (const field of card.fields ?? []) lines.push(`• ${field.name}: ${field.value}`);
    return message.text ? `${message.text}\n\n${lines.join('\n')}` : lines.join('\n');
  }

  private keyboard(message: OutboundMessage): Record<string, unknown> | undefined {
    if (!message.buttons?.length) return undefined;
    return { inline_keyboard: message.buttons.map((row) => row.map((button) => ({ text: button.label.slice(0, 64), callback_data: button.data.slice(0, 64) }))) };
  }

  private base(chat: ChatRef): Record<string, unknown> {
    return { chat_id: chat.chatId, ...(chat.threadId ? { message_thread_id: Number(chat.threadId) } : {}) };
  }

  async send(chat: ChatRef, message: OutboundMessage): Promise<string> {
    const pieces = splitMessage(this.cardText(message) || ' ', message.format === 'plain' ? MAX_TEXT : SOURCE_PIECE);
    let last = '';
    for (const [index, piece] of pieces.entries()) {
      const final = index === pieces.length - 1;
      const body = {
        ...this.base(chat),
        ...this.render(message, piece),
        link_preview_options: { is_disabled: true },
        ...(index === 0 && message.replyTo ? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } } : {}),
        ...(final && this.keyboard(message) ? { reply_markup: this.keyboard(message) } : {}),
      };
      const sent = await this.pacer.run(chat.chatId, () => this.sendText(body, piece));
      last = String(sent.message_id);
    }
    return last;
  }

  /** Send; when Telegram cannot parse the HTML, send the same words as plain text. */
  private async sendText(body: Record<string, unknown>, source: string): Promise<{ message_id: number }> {
    try {
      return await this.call<{ message_id: number }>('sendMessage', body);
    } catch (error) {
      if (error instanceof TelegramError && error.code === 400 && /parse entities|can't find end/i.test(error.message) && body.parse_mode) {
        const { parse_mode: _mode, ...rest } = body;
        return this.call<{ message_id: number }>('sendMessage', { ...rest, text: markdownToPlain(source).slice(0, MAX_TEXT) });
      }
      throw error;
    }
  }

  async edit(chat: ChatRef, messageId: string, message: OutboundMessage): Promise<void> {
    let text = this.cardText(message) || ' ';
    if (text.length > SOURCE_PIECE) text = `${text.slice(0, SOURCE_PIECE - 1)}…`;
    const keyboard = this.keyboard(message);
    const body = { chat_id: chat.chatId, message_id: Number(messageId), ...this.render(message, text), link_preview_options: { is_disabled: true }, reply_markup: keyboard ?? { inline_keyboard: [] } };
    try {
      await this.pacer.run(chat.chatId, () => this.call('editMessageText', body));
    } catch (error) {
      if (error instanceof TelegramError && /not modified/i.test(error.message)) return;
      if (error instanceof TelegramError && /parse entities/i.test(error.message)) {
        await this.call('editMessageText', { ...body, parse_mode: undefined, text: markdownToPlain(text) }).catch(() => undefined);
        return;
      }
      throw error;
    }
  }

  async sendFile(chat: ChatRef, file: OutboundFile, replyTo?: string | null): Promise<string> {
    const method = { photo: 'sendPhoto', audio: 'sendAudio', voice: 'sendVoice', video: 'sendVideo', document: 'sendDocument' }[file.kind];
    const field = file.kind;
    const form = new FormData();
    form.set('chat_id', chat.chatId);
    if (chat.threadId) form.set('message_thread_id', chat.threadId);
    if (file.caption) {
      form.set('caption', markdownToHtml(file.caption).slice(0, 1000));
      form.set('parse_mode', 'HTML');
    }
    if (replyTo) form.set('reply_parameters', JSON.stringify({ message_id: Number(replyTo), allow_sending_without_reply: true }));
    form.set(field, new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
    const sent = await this.pacer.run(chat.chatId, () => this.call<{ message_id: number }>(method, form, { timeoutMs: 180_000 }));
    return String(sent.message_id);
  }

  async typing(chat: ChatRef): Promise<void> {
    await this.call('sendChatAction', { ...this.base(chat), action: 'typing' }).catch(() => undefined);
  }
}

export class TelegramError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

