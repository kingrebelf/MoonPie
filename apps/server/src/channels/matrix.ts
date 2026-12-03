import type { ChannelBotInfo } from '@moonpie/shared';
import { randomId } from '../util/crypto.js';
import {
  ChatPacer, FatalConnectorError, FloodError, downloadCapped, sleep,
  type ChatRef, type Connector, type InboundAttachment, type InboundEvent, type OutboundFile, type OutboundMessage,
} from './connector.js';
import { markdownToHtml, markdownToPlain } from './format.js';

/**
 * Matrix connector (client-server API): a `/sync` long-poll loop with a bot account's access token. Works with any
 * homeserver (matrix.org, Synapse, Conduit, ...). Matrix has no buttons for bots, so approvals and questions are
 * answered with `/approve`, `/deny` or a reply; commands may start with `/` or `!` (Element keeps `/` for itself).
 * End-to-end encrypted rooms are not supported (the bot cannot read them): use an unencrypted DM or room.
 */

export interface MatrixDeps {
  token: string;
  /** The homeserver, `https://matrix.example.org`. */
  apiBase: string;
  state: () => Record<string, unknown>;
  saveState: (state: Record<string, unknown>) => void;
  /** Rooms the bot may join when invited (allow-listed chat ids); invitations to a DM are always taken. */
  joinable: (roomId: string) => boolean;
  pollTimeoutMs?: number;
}

interface MEvent {
  type: string;
  event_id: string;
  sender: string;
  content: Record<string, unknown> & { msgtype?: string; body?: string; url?: string; info?: { mimetype?: string; size?: number } };
}

interface SyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<string, { timeline?: { events?: MEvent[] }; summary?: { 'm.joined_member_count'?: number } }>;
    invite?: Record<string, { invite_state?: { events?: { type: string; content?: { is_direct?: boolean; membership?: string }; state_key?: string }[] } }>;
  };
}

export class MatrixConnector implements Connector {
  readonly platform = 'matrix' as const;
  readonly maxText = 30_000;
  readonly buttons = false;
  private userId: string | null = null;
  private readonly members = new Map<string, number>();
  private readonly pacer = new ChatPacer(200);

  constructor(private readonly deps: MatrixDeps) {}

  private url(path: string): string {
    return `${this.deps.apiBase.replace(/\/+$/, '')}${path}`;
  }

  async call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, options: { signal?: AbortSignal; timeoutMs?: number; raw?: { data: Buffer; type: string } } = {}): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      const response = await fetch(this.url(path), {
        method,
        headers: { authorization: `Bearer ${this.deps.token}`, 'content-type': options.raw ? options.raw.type : 'application/json' },
        body: options.raw ? new Uint8Array(options.raw.data) : body === undefined ? undefined : JSON.stringify(body),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (response.ok) return parsed as T;
      if (response.status === 429 || parsed.errcode === 'M_LIMIT_EXCEEDED') {
        const wait = Number(parsed.retry_after_ms ?? 1000);
        if (attempt < 4 && wait <= 60_000) {
          await sleep(wait, options.signal);
          continue;
        }
        throw new FloodError(wait / 1000, 'Matrix rate limit');
      }
      if (response.status === 401 || parsed.errcode === 'M_UNKNOWN_TOKEN') throw new FatalConnectorError('the Matrix homeserver refused the access token; log the bot in again and paste the new token');
      throw new Error(`Matrix ${method} ${path.split('?')[0]}: ${response.status} ${String(parsed.errcode ?? '')} ${String(parsed.error ?? '')}`.trim());
    }
  }

  async verify(): Promise<{ bot: ChannelBotInfo; warnings: string[]; inviteUrl: string | null }> {
    const me = await this.call<{ user_id: string }>('GET', '/_matrix/client/v3/account/whoami');
    this.userId = me.user_id;
    const profile = await this.call<{ displayname?: string }>('GET', `/_matrix/client/v3/profile/${encodeURIComponent(me.user_id)}`).catch(() => ({ displayname: undefined }));
    return { bot: { id: me.user_id, username: me.user_id, display_name: profile.displayname ?? me.user_id, link: `https://matrix.to/#/${me.user_id}` }, warnings: ['Encrypted rooms are not supported: talk to the bot in an unencrypted direct message or room.'], inviteUrl: null };
  }

  /** Member counts survive a restart (connector state), so a known group room is never taken for a DM. */
  private remember(roomId: string, count: number): void {
    if (this.members.get(roomId) === count) return;
    this.members.set(roomId, count);
    this.deps.saveState({ ...this.deps.state(), members: Object.fromEntries(this.members) });
  }

  /**
   * A room whose size the sync did not say (no summary: after a restart, or a homeserver that omits it) is asked once
   * (`joined_members`). Until that answers, and if it fails, the room counts as a group: a DM is only what is known
   * to have two members (SEC-27).
   */
  private async memberCount(roomId: string, signal: AbortSignal): Promise<void> {
    try {
      const reply = await this.call<{ joined?: Record<string, unknown> }>('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`, undefined, { signal, timeoutMs: 15_000 });
      if (reply.joined && typeof reply.joined === 'object') this.remember(roomId, Object.keys(reply.joined).length);
    } catch {
      // Stays unknown: treated as a group, asked again on its next message.
    }
  }

  async run(sink: (event: InboundEvent) => void, signal: AbortSignal, onConnected: () => void): Promise<void> {
    await this.verify();
    const saved = this.deps.state().members;
    if (saved && typeof saved === 'object') {
      for (const [roomId, count] of Object.entries(saved as Record<string, unknown>)) if (typeof count === 'number') this.members.set(roomId, count);
    }
    let since = typeof this.deps.state().since === 'string' ? (this.deps.state().since as string) : null;
    if (!since) {
      // First start: take the current position and skip the history.
      const first = await this.call<SyncResponse>('GET', `/_matrix/client/v3/sync?timeout=0&filter=${encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 1 } } }))}`, undefined, { signal });
      since = first.next_batch;
      this.deps.saveState({ ...this.deps.state(), since });
    }
    onConnected();
    const timeout = this.deps.pollTimeoutMs ?? 25_000;
    while (!signal.aborted) {
      let sync: SyncResponse;
      try {
        sync = await this.call<SyncResponse>('GET', `/_matrix/client/v3/sync?timeout=${timeout}&since=${encodeURIComponent(since)}`, undefined, { signal, timeoutMs: timeout + 30_000 });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      for (const [roomId, invite] of Object.entries(sync.rooms?.invite ?? {})) {
        const direct = invite.invite_state?.events?.some((event) => event.type === 'm.room.member' && event.state_key === this.userId && event.content?.is_direct === true);
        if (direct || this.deps.joinable(roomId)) await this.call('POST', `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {}).catch(() => undefined);
      }
      for (const [roomId, room] of Object.entries(sync.rooms?.join ?? {})) {
        const count = room.summary?.['m.joined_member_count'];
        if (typeof count === 'number') this.remember(roomId, count);
        else if (!this.members.has(roomId) && room.timeline?.events?.some((event) => event.type === 'm.room.message')) await this.memberCount(roomId, signal);
        for (const event of room.timeline?.events ?? []) this.handle(roomId, event, sink);
      }
      since = sync.next_batch;
      this.deps.saveState({ ...this.deps.state(), since });
    }
  }

  private handle(roomId: string, event: MEvent, sink: (event: InboundEvent) => void): void {
    if (event.type !== 'm.room.message' || event.sender === this.userId) return;
    const content = event.content;
    if ((content['m.relates_to'] as { rel_type?: string } | undefined)?.rel_type === 'm.replace') return; // an edit
    const dm = (this.members.get(roomId) ?? 3) <= 2; // unknown size = a group (SEC-27)
    let text = content.msgtype === 'm.text' || content.msgtype === 'm.notice' ? String(content.body ?? '') : '';
    // Replies quote the original ("> <@user> ...") before the answer.
    text = text.split('\n').filter((line) => !line.startsWith('> ')).join('\n').trim();
    let addressed = dm;
    if (this.userId && text.includes(this.userId)) {
      addressed = true;
      text = text.split(this.userId).join('').replace(/^[:,\s]+/, '').trim();
    }
    if (/^[!/][A-Za-z]/.test(text)) {
      text = `/${text.slice(1)}`;
      addressed = true;
    }
    const attachments: InboundAttachment[] = [];
    if (content.url && typeof content.url === 'string' && content.msgtype && content.msgtype !== 'm.text') {
      const mime = content.info?.mimetype ?? 'application/octet-stream';
      const kind: InboundAttachment['kind'] = content.msgtype === 'm.image' ? 'image' : content.msgtype === 'm.audio' ? 'voice' : content.msgtype === 'm.video' ? 'video' : 'document';
      const mxc = content.url;
      attachments.push({ kind, name: String(content.body ?? 'file'), mime, size: content.info?.size ?? null, fetch: (max) => this.download(mxc, max) });
    }
    const reply = (content['m.relates_to'] as { 'm.in_reply_to'?: { event_id?: string } } | undefined)?.['m.in_reply_to']?.event_id ?? null;
    if (reply) addressed = true;
    if (!text && attachments.length === 0) return;
    sink({
      kind: 'message',
      chat: { chatId: roomId, threadId: null, type: dm ? 'dm' : 'group' },
      user: { id: event.sender, username: event.sender, displayName: event.sender.replace(/^@/, '').split(':')[0] ?? event.sender },
      messageId: event.event_id,
      text,
      replyToMessageId: reply,
      replyToBot: false,
      addressed,
      attachments,
    });
  }

  private async download(mxc: string, maxBytes: number): Promise<Buffer> {
    const match = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(mxc);
    if (!match) throw new Error('not a Matrix media address');
    const home = new URL(this.deps.apiBase);
    // The access token goes only to the homeserver; a redirect to a media host elsewhere is followed without it.
    return downloadCapped(new URL(this.url(`/_matrix/client/v1/media/download/${encodeURIComponent(match[1] as string)}/${encodeURIComponent(match[2] as string)}`)), {
      maxBytes,
      label: 'Matrix media download',
      headersFor: (url): Record<string, string> => (url.host === home.host ? { authorization: `Bearer ${this.deps.token}` } : {}),
      follow: (url) => url.protocol === 'https:' || url.host === home.host,
      maxRedirects: 3,
    });
  }

  private content(message: OutboundMessage): Record<string, unknown> {
    let text = message.text;
    if (message.card) text = [text, `**${message.card.title}**`, message.card.description ?? '', ...(message.card.fields ?? []).map((field) => `• ${field.name}: ${field.value}`)].filter(Boolean).join('\n');
    if (message.format === 'plain') return { msgtype: 'm.text', body: text };
    return { msgtype: 'm.text', body: markdownToPlain(text), format: 'org.matrix.custom.html', formatted_body: markdownToHtml(text).replace(/\n/g, '<br>') };
  }

  async send(chat: ChatRef, message: OutboundMessage): Promise<string> {
    const content = this.content(message);
    if (message.replyTo) content['m.relates_to'] = { 'm.in_reply_to': { event_id: message.replyTo } };
    const sent = await this.pacer.run(chat.chatId, () => this.call<{ event_id: string }>('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(chat.chatId)}/send/m.room.message/${randomId(16)}`, content));
    return sent.event_id;
  }

  async edit(chat: ChatRef, messageId: string, message: OutboundMessage): Promise<void> {
    const fresh = this.content(message);
    const content = { ...fresh, body: `* ${String(fresh.body)}`, 'm.new_content': fresh, 'm.relates_to': { rel_type: 'm.replace', event_id: messageId } };
    await this.pacer.run(chat.chatId, () => this.call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(chat.chatId)}/send/m.room.message/${randomId(16)}`, content));
  }

  async sendFile(chat: ChatRef, file: OutboundFile): Promise<string> {
    const uploaded = await this.call<{ content_uri: string }>('POST', `/_matrix/media/v3/upload?filename=${encodeURIComponent(file.name)}`, undefined, { raw: { data: file.data, type: file.mime }, timeoutMs: 180_000 });
    const msgtype = file.kind === 'photo' ? 'm.image' : file.kind === 'video' ? 'm.video' : file.kind === 'document' ? 'm.file' : 'm.audio';
    const sent = await this.pacer.run(chat.chatId, () =>
      this.call<{ event_id: string }>('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(chat.chatId)}/send/m.room.message/${randomId(16)}`, {
        msgtype, body: file.caption ? markdownToPlain(file.caption) : file.name, filename: file.name, url: uploaded.content_uri, info: { mimetype: file.mime, size: file.data.length },
      }),
    );
    return sent.event_id;
  }

  async typing(chat: ChatRef): Promise<void> {
    if (!this.userId) return;
    await this.call('PUT', `/_matrix/client/v3/rooms/${encodeURIComponent(chat.chatId)}/typing/${encodeURIComponent(this.userId)}`, { typing: true, timeout: 6000 }).catch(() => undefined);
  }
}
