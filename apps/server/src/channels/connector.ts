import { EventEmitter } from 'node:events';
import type { ChannelBotInfo, ChannelConnectorState, ChannelConnectorStatus, ChannelPlatform } from '@moonpie/shared';
import { errorMessage, nowS } from '../util/misc.js';

/**
 * The one interface every chat platform implements. A connector only moves messages: it knows nothing about
 * sessions, identities or commands (that is `ChannelService`). Adding a platform = one file implementing this.
 */

/** Where a message goes: a chat (DM, group, channel, room) and, on platforms that have them, a thread in it. */
export interface ChatRef {
  chatId: string;
  /** Telegram forum topic, Discord thread (its channel id is the thread id, so this stays null there), Slack thread ts. */
  threadId?: string | null;
}

export interface InboundUser {
  id: string;
  username: string | null;
  displayName: string;
  isBot?: boolean;
}

export interface InboundAttachment {
  kind: 'image' | 'audio' | 'voice' | 'video' | 'document';
  name: string;
  mime: string;
  size: number | null;
  /** Download the bytes (bounded by the caller's `maxBytes`). */
  fetch(maxBytes: number): Promise<Buffer>;
}

export interface InboundChat extends ChatRef {
  type: 'dm' | 'group';
  /** Discord guild, for the allow-list. */
  guildId?: string | null;
  /** The channel a thread lives in (Discord threads), for the allow-list. */
  parentId?: string | null;
  title?: string | null;
}

export interface InboundMessage {
  kind: 'message';
  chat: InboundChat;
  user: InboundUser;
  messageId: string;
  /** Text with commands normalised to `/name args` (a Discord slash command arrives as one). */
  text: string;
  replyToMessageId: string | null;
  /** The message replies to one of the bot's own. */
  replyToBot: boolean;
  /** A DM, a command, a mention of the bot, or a reply to it. */
  addressed: boolean;
  attachments: InboundAttachment[];
}

/** A button press (`data` is what the button carried). */
export interface InboundAction {
  kind: 'action';
  chat: InboundChat;
  user: InboundUser;
  /** The message that holds the button. */
  messageId: string;
  data: string;
  /** Tell the platform the press was seen (a short toast where the platform has one). */
  ack(text?: string): Promise<void>;
}

export type InboundEvent = InboundMessage | InboundAction;

export interface Button {
  label: string;
  data: string;
  style?: 'primary' | 'success' | 'danger' | 'secondary';
}

/** A compact status card: an embed on Discord, a few bold lines elsewhere. */
export interface Card {
  title: string;
  description?: string;
  fields?: { name: string; value: string }[];
  color?: 'ok' | 'warn' | 'danger' | 'info';
}

export interface OutboundMessage {
  /** Markdown as models write it; each connector renders it for its platform (and escapes it). */
  text: string;
  /** `plain`: send the text as it is, nothing interpreted. */
  format?: 'markdown' | 'plain';
  buttons?: Button[][];
  card?: Card;
  replyTo?: string | null;
}

export interface OutboundFile {
  kind: 'photo' | 'audio' | 'voice' | 'video' | 'document';
  name: string;
  mime: string;
  data: Buffer;
  caption?: string;
}

export interface Connector {
  readonly platform: ChannelPlatform;
  /** Longest text one message may carry. */
  readonly maxText: number;
  /** Does the platform show buttons. */
  readonly buttons: boolean;
  /** Check the token with the platform; throws (a message without the token) when it is refused. */
  verify(): Promise<{ bot: ChannelBotInfo; warnings: string[]; inviteUrl: string | null }>;
  /**
   * Receive until `signal` aborts. Resolves when stopped; rejects when the connection is lost (the runner reconnects
   * with backoff). `onConnected` is called once the platform accepted the connection.
   */
  run(sink: (event: InboundEvent) => void, signal: AbortSignal, onConnected: () => void): Promise<void>;
  send(chat: ChatRef, message: OutboundMessage): Promise<string>;
  edit(chat: ChatRef, messageId: string, message: OutboundMessage): Promise<void>;
  sendFile(chat: ChatRef, file: OutboundFile, replyTo?: string | null): Promise<string>;
  typing(chat: ChatRef): Promise<void>;
  /** Open a thread for a session (Discord); null when the platform or chat has none. */
  openThread?(chat: ChatRef, messageId: string, name: string): Promise<ChatRef | null>;
  /** Telegram webhook mode: an update the HTTP route received. */
  pushUpdate?(update: unknown): void;
}

/** A connector error that reconnecting will not fix (a revoked token, a missing intent). */
export class FatalConnectorError extends Error {}

/** Thrown for a platform's flood limit after the retries ran out. */
export class FloodError extends Error {
  constructor(readonly retryAfterS: number, message: string) {
    super(message);
  }
}

/** Remove every secret from a message before it is stored, logged or shown. */
export function scrubber(secrets: () => (string | null | undefined)[]): (text: string) => string {
  return (text) => {
    let out = text;
    for (const secret of secrets()) if (secret && secret.length >= 6) out = out.split(secret).join('***');
    // Bot API paths carry the token; never show one even if it is not ours.
    return out.replace(/bot\d{3,}:[A-Za-z0-9_-]{20,}/g, 'bot***').replace(/\b(xox[abp]|xapp)-[A-Za-z0-9-]{10,}/g, '$1-***');
  };
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * Messages to one chat leave one at a time with a small gap: Telegram allows about one a second per chat (20 a
 * minute in groups), Discord a few per second per channel. Bursts wait here instead of hitting 429.
 */
export class ChatPacer {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly last = new Map<string, number>();

  constructor(private readonly gapMs: number) {}

  run<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(chatId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const wait = (this.last.get(chatId) ?? 0) + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.last.set(chatId, Date.now());
      }
    });
    this.tails.set(chatId, next);
    void next.finally(() => {
      if (this.tails.get(chatId) === next) this.tails.delete(chatId);
    }).catch(() => undefined);
    return next;
  }
}

interface RunnerEvents {
  state: [ChannelConnectorStatus];
}

/**
 * Keeps one connector running: reconnects with exponential backoff (1 s to 60 s, reset after a minute connected),
 * stops for good on a `FatalConnectorError`, and keeps the status the API and the monitor show.
 */
export class ConnectorRunner extends EventEmitter<RunnerEvents> {
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  readonly status: ChannelConnectorStatus = {
    state: 'stopped', healthy: false, last_error: null, last_error_at: null, connected_at: null, last_event_at: null,
    last_message_at: null, restarts: 0, messages_in: 0, messages_out: 0,
  };

  constructor(
    readonly id: string,
    readonly connector: Connector,
    private readonly sink: (event: InboundEvent) => void,
    private readonly scrub: (text: string) => string,
    private readonly onError: (message: string) => void,
    private readonly backoff = { minMs: 1000, maxMs: 60_000 },
  ) {
    super();
  }

  private setState(state: ChannelConnectorState, error?: string): void {
    this.status.state = state;
    this.status.healthy = state === 'connected';
    if (state === 'connected') this.status.connected_at = nowS();
    if (error !== undefined) {
      this.status.last_error = error;
      this.status.last_error_at = nowS();
    }
    this.emit('state', this.status);
  }

  get running(): boolean {
    return this.loop !== null;
  }

  start(): void {
    if (this.loop) return;
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.supervise(abort.signal).finally(() => {
      if (this.abort === abort) {
        this.loop = null;
        this.abort = null;
      }
    });
  }

  private async supervise(signal: AbortSignal): Promise<void> {
    let delay = this.backoff.minMs;
    while (!signal.aborted) {
      this.setState('connecting');
      let connectedAt = 0;
      try {
        await this.connector.run(
          (event) => {
            this.status.last_event_at = nowS();
            if (event.kind === 'message') this.status.messages_in += 1;
            try {
              this.sink(event);
            } catch (error) {
              this.onError(this.scrub(errorMessage(error)));
            }
          },
          signal,
          () => {
            connectedAt = Date.now();
            delay = this.backoff.minMs;
            this.setState('connected');
          },
        );
        if (signal.aborted) break;
        throw new Error('the connection closed');
      } catch (error) {
        if (signal.aborted) break;
        const message = this.scrub(errorMessage(error));
        if (error instanceof FatalConnectorError) {
          this.setState('failed', message);
          this.onError(message);
          return;
        }
        if (connectedAt && Date.now() - connectedAt > 60_000) delay = this.backoff.minMs;
        this.status.restarts += 1;
        this.setState('backoff', message);
        this.onError(message);
        await sleep(delay + Math.floor(Math.random() * 250), signal);
        delay = Math.min(delay * 2, this.backoff.maxMs);
      }
    }
    this.setState('stopped');
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop?.catch(() => undefined);
    this.setState('stopped');
  }
}

/**
 * Download an attachment with a hard byte cap (SEC-27): refused early on a declared Content-Length above the cap,
 * aborted while streaming once the cap is passed. Redirects are followed by hand, at most `maxRedirects` hops, only
 * where `follow` allows, and `headersFor` decides per address what is sent (the platform token only to the
 * platform's own host; null refuses the address).
 */
export async function downloadCapped(start: URL, options: {
  maxBytes: number;
  label: string;
  headersFor: (url: URL) => Record<string, string> | null;
  follow?: (url: URL) => boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<Buffer> {
  const doFetch = options.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  let url = start;
  for (let hop = 0; ; hop += 1) {
    const headers = options.headersFor(url);
    if (headers === null) throw new Error(`${options.label}: ${url.host} was refused`);
    const response = await doFetch(url, { headers, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      const next = location ? new URL(location, url) : null;
      if (!next || hop >= (options.maxRedirects ?? 0) || !(options.follow?.(next) ?? false)) throw new Error(`${options.label}: a redirect${next ? ` to ${next.host}` : ''} was refused`);
      url = next;
      continue;
    }
    if (!response.ok || !response.body) throw new Error(`${options.label}: HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new Error('the file is too large');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > options.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('the file is too large');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
}
