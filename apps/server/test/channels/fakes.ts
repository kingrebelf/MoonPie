import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

/**
 * Fake chat platforms for the channel tests: a Telegram Bot API server and a Discord gateway + REST API, on loopback
 * ports the OS picks. Nothing here talks to telegram.org or discord.com.
 */

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Parse a JSON or multipart body (multipart through the platform's own `Request.formData`). */
async function parseBody(req: IncomingMessage, raw: Buffer): Promise<{ fields: Record<string, unknown>; files: Record<string, { name: string; type: string; data: Buffer }> }> {
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('multipart/form-data')) {
    const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(raw) }).formData();
    const fields: Record<string, unknown> = {};
    const files: Record<string, { name: string; type: string; data: Buffer }> = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') fields[key] = value;
      else files[key] = { name: value.name, type: value.type, data: Buffer.from(await value.arrayBuffer()) };
    }
    return { fields, files };
  }
  if (raw.length === 0) return { fields: {}, files: {} };
  try {
    return { fields: JSON.parse(raw.toString('utf8')) as Record<string, unknown>, files: {} };
  } catch {
    return { fields: {}, files: {} };
  }
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

export async function waitUntil<T>(check: () => T | undefined | null | false, timeoutMs = 10_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// ---- Telegram ----------------------------------------------------------------------------------------------------

export interface TgCall {
  method: string;
  body: Record<string, unknown>;
  files: Record<string, { name: string; type: string; data: Buffer }>;
  at: number;
  /** This call was answered 429. */
  flooded?: boolean;
}

export class FakeTelegram {
  readonly token: string;
  readonly bot = { id: 777000, is_bot: true, first_name: 'Moon Test', username: 'moonpie_test_bot', can_read_all_group_messages: false };
  calls: TgCall[] = [];
  private updates: Record<string, unknown>[] = [];
  private nextUpdate = 1;
  private nextMessage = 100;
  private waiters: (() => void)[] = [];
  private server: Server | null = null;
  readonly files = new Map<string, { path: string; data: Buffer }>();
  /** The next N send* calls answer 429 with `retry_after` 1. */
  floodNext = 0;
  /** getUpdates answers this HTTP status (once) when set. */
  failPollOnce: number | null = null;
  /** The token is refused (401) from now on. */
  revoked = false;
  url = '';

  constructor(token = '123456789:AAFakeTokenForTestsOnly_abcdefghijkl') {
    this.token = token;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    for (const wake of this.waiters.splice(0)) wake();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
    if (file) {
      const found = [...this.files.values()].find((entry) => entry.path === file[2]);
      if (file[1] !== this.token || !found) return json(res, 404, { ok: false });
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(found.data);
      return;
    }
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return json(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
    if (match[1] !== this.token || this.revoked) return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const method = match[2] as string;
    const { fields, files } = await parseBody(req, raw);
    this.calls.push({ method, body: fields, files, at: Date.now() });
    switch (method) {
      case 'getMe':
        return json(res, 200, { ok: true, result: this.bot });
      case 'deleteWebhook':
      case 'setWebhook':
      case 'setMyCommands':
      case 'sendChatAction':
      case 'answerCallbackQuery':
        return json(res, 200, { ok: true, result: true });
      case 'getUpdates': {
        if (this.failPollOnce) {
          const status = this.failPollOnce;
          this.failPollOnce = null;
          return json(res, status, { ok: false, error_code: status, description: 'Bad Gateway' });
        }
        const offset = Number(fields.offset ?? 0);
        this.updates = this.updates.filter((update) => Number(update.update_id) >= offset);
        if (this.updates.length === 0) {
          const timeout = Math.min(Number(fields.timeout ?? 0), 2) * 1000;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeout);
            this.waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        return json(res, 200, { ok: true, result: this.updates.filter((update) => Number(update.update_id) >= offset) });
      }
      case 'getFile': {
        const entry = this.files.get(String(fields.file_id));
        if (!entry) return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' });
        return json(res, 200, { ok: true, result: { file_id: fields.file_id, file_path: entry.path, file_size: entry.data.length } });
      }
      case 'editMessageText':
        return json(res, 200, { ok: true, result: { message_id: Number(fields.message_id) } });
      default:
        if (method.startsWith('send')) {
          if (this.floodNext > 0) {
            this.floodNext -= 1;
            (this.calls[this.calls.length - 1] as TgCall).flooded = true;
            return json(res, 429, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } });
          }
          const id = this.nextMessage++;
          return json(res, 200, { ok: true, result: { message_id: id, chat: { id: Number(fields.chat_id) }, date: Math.floor(Date.now() / 1000) } });
        }
        return json(res, 400, { ok: false, error_code: 400, description: `Bad Request: unknown method ${method}` });
    }
  }

  private push(update: Record<string, unknown>): number {
    const id = this.nextUpdate++;
    this.updates.push({ update_id: id, ...update });
    for (const wake of this.waiters.splice(0)) wake();
    return id;
  }

  user(id: number, name = 'Ben'): Record<string, unknown> {
    return { id, is_bot: false, first_name: name, username: name.toLowerCase() };
  }

  /** A user writes in a chat (a DM unless `chat` says otherwise). Returns the message id. */
  message(from: number, text: string, extra: Record<string, unknown> = {}): number {
    const messageId = this.nextMessage++;
    const chat = (extra.chat as Record<string, unknown> | undefined) ?? { id: from, type: 'private' };
    this.push({ message: { message_id: messageId, from: this.user(from), chat, date: Math.floor(Date.now() / 1000), ...(text ? { text } : {}), ...extra } });
    return messageId;
  }

  press(from: number, messageId: number, data: string, chatId = from): void {
    this.push({ callback_query: { id: `cb${this.nextUpdate}`, from: this.user(from), message: { message_id: messageId, chat: { id: chatId, type: chatId === from ? 'private' : 'group' }, from: this.bot }, data } });
  }

  addFile(fileId: string, data: Buffer, path = `files/${fileId}`): void {
    this.files.set(fileId, { path, data });
  }

  sent(method = 'sendMessage'): TgCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  texts(chatId?: number): string[] {
    return this.calls.filter((call) => (call.method === 'sendMessage' || call.method === 'editMessageText') && (chatId === undefined || String(call.body.chat_id) === String(chatId))).map((call) => String(call.body.text ?? ''));
  }

  async waitFor(predicate: (call: TgCall) => boolean, what = 'a Telegram call', timeoutMs = 15_000): Promise<TgCall> {
    return waitUntil(() => this.calls.find(predicate), timeoutMs, what);
  }

  /** Wait for a sendMessage / edit whose text contains `needle` (after `since` calls). */
  async waitText(needle: string | RegExp, since = 0, timeoutMs = 15_000): Promise<TgCall> {
    return waitUntil(
      () => this.calls.slice(since).find((call) => (call.method === 'sendMessage' || call.method === 'editMessageText' || call.method.startsWith('send')) && (typeof needle === 'string' ? String(call.body.text ?? call.body.caption ?? '').includes(needle) : needle.test(String(call.body.text ?? call.body.caption ?? '')))),
      timeoutMs,
      `a message containing ${String(needle)}`,
    );
  }
}

// ---- Discord -----------------------------------------------------------------------------------------------------

export interface DcCall {
  method: string;
  path: string;
  body: Record<string, unknown>;
  files: Record<string, { name: string; type: string; data: Buffer }>;
  auth: string | undefined;
}

export class FakeDiscord {
  readonly token: string;
  readonly bot = { id: '900000000000000001', username: 'moonpie-test', global_name: 'Moon Test', bot: true };
  readonly appId = '900000000000000002';
  appFlags = 1 << 19;
  calls: DcCall[] = [];
  identifies: Record<string, unknown>[] = [];
  resumes: Record<string, unknown>[] = [];
  heartbeats = 0;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private sockets = new Set<WebSocket>();
  private seq = 0;
  private nextId = 1000;
  readonly sessionId = 'fake-session-1';
  readonly cdn = new Map<string, Buffer>();
  floodNext = 0;
  /** Close code for the next IDENTIFY (4004, 4014) instead of READY. */
  refuseIdentify: number | null = null;
  url = '';

  constructor(token = 'MTAxFakeDiscordBotToken.abcdef.ghijklmnopqrstuvwxyz0123') {
    this.token = token;
  }

  get api(): string {
    return `${this.url}/api/v10`;
  }

  get gateway(): string {
    return `${this.url.replace('http', 'ws')}/gateway`;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      this.wss?.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws));
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    this.wss?.close();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private onSocket(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.on('close', () => this.sockets.delete(ws));
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 400 }, s: null, t: null }));
    ws.on('message', (raw) => {
      const packet = JSON.parse(raw.toString()) as { op: number; d: Record<string, unknown> };
      if (packet.op === 1) {
        this.heartbeats += 1;
        ws.send(JSON.stringify({ op: 11 }));
      } else if (packet.op === 2) {
        this.identifies.push(packet.d);
        if (this.refuseIdentify) {
          ws.close(this.refuseIdentify, 'refused');
          return;
        }
        if (packet.d.token !== this.token) {
          ws.close(4004, 'Authentication failed');
          return;
        }
        this.seq += 1;
        ws.send(JSON.stringify({ op: 0, t: 'READY', s: this.seq, d: { session_id: this.sessionId, resume_gateway_url: this.gateway, user: this.bot, application: { id: this.appId } } }));
      } else if (packet.op === 6) {
        this.resumes.push(packet.d);
        this.seq += 1;
        ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: this.seq, d: {} }));
      }
    });
  }

  /** Send a dispatch event to every connected client. */
  dispatch(type: string, data: Record<string, unknown>): void {
    this.seq += 1;
    for (const socket of this.sockets) socket.send(JSON.stringify({ op: 0, t: type, s: this.seq, d: data }));
  }

  get connected(): number {
    return this.sockets.size;
  }

  /** Drop every gateway connection with a close code (the client should resume). */
  drop(code = 4000): void {
    for (const socket of this.sockets) socket.close(code, 'dropped by the test');
  }

  get lastSeq(): number {
    return this.seq;
  }

  user(id: string, name = 'ben'): Record<string, unknown> {
    return { id, username: name, global_name: name, bot: false };
  }

  message(from: string, channelId: string, content: string, extra: Record<string, unknown> = {}): string {
    const id = String(this.nextId++);
    this.dispatch('MESSAGE_CREATE', { id, channel_id: channelId, author: this.user(from), content, mentions: [], attachments: [], ...extra });
    return id;
  }

  slash(from: string, channelId: string, name: string, options: { name: string; value: string }[] = [], guildId?: string): string {
    const id = String(this.nextId++);
    this.dispatch('INTERACTION_CREATE', { id, token: `itok${id}`, type: 2, application_id: this.appId, channel_id: channelId, ...(guildId ? { guild_id: guildId, member: { user: this.user(from) } } : { user: this.user(from) }), data: { name, options } });
    return id;
  }

  press(from: string, channelId: string, messageId: string, customId: string): void {
    const id = String(this.nextId++);
    this.dispatch('INTERACTION_CREATE', { id, token: `itok${id}`, type: 3, application_id: this.appId, channel_id: channelId, user: this.user(from), message: { id: messageId }, data: { custom_id: customId, component_type: 2 } });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/cdn/')) {
      const data = this.cdn.get(url.pathname.slice(5));
      if (!data) return json(res, 404, {});
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(data);
      return;
    }
    const path = url.pathname.replace(/^\/api\/v10/, '');
    const { fields, files } = await parseBody(req, raw);
    const body = typeof fields.payload_json === 'string' ? { ...(JSON.parse(fields.payload_json) as Record<string, unknown>) } : fields;
    const auth = req.headers.authorization;
    this.calls.push({ method: req.method ?? 'GET', path, body, files, auth });
    const interaction = /^\/(interactions|webhooks)\//.test(path);
    if (!interaction && auth !== `Bot ${this.token}`) return json(res, 401, { message: '401: Unauthorized', code: 0 });
    if (req.method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(path) && this.floodNext > 0) {
      this.floodNext -= 1;
      return json(res, 429, { message: 'You are being rate limited.', retry_after: 0.3, global: false });
    }
    if (req.method === 'GET' && path === '/users/@me') return json(res, 200, this.bot);
    if (req.method === 'GET' && path === '/oauth2/applications/@me') return json(res, 200, { id: this.appId, name: 'Moon Test', flags: this.appFlags });
    if (req.method === 'GET' && path === '/gateway/bot') return json(res, 200, { url: this.gateway, shards: 1 });
    if (req.method === 'PUT' && /^\/applications\/[^/]+\/commands$/.test(path)) return json(res, 200, []);
    if (req.method === 'POST' && /^\/interactions\//.test(path)) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'PATCH' && /^\/webhooks\//.test(path)) return json(res, 200, { id: String(this.nextId++) });
    if (req.method === 'POST' && /^\/channels\/[^/]+\/typing$/.test(path)) {
      res.writeHead(204);
      res.end();
      return;
    }
    const thread = /^\/channels\/([^/]+)\/(messages\/[^/]+\/)?threads$/.exec(path);
    if (req.method === 'POST' && thread) return json(res, 201, { id: String(this.nextId++), type: 11, parent_id: thread[1], name: body.name });
    if (req.method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(path)) return json(res, 200, { id: String(this.nextId++) });
    if (req.method === 'PATCH' && /^\/channels\/[^/]+\/messages\/[^/]+$/.test(path)) return json(res, 200, { id: path.split('/').pop() });
    return json(res, 404, { message: 'Unknown route' });
  }

  posted(channelId?: string): DcCall[] {
    return this.calls.filter((call) => call.method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(call.path) && (!channelId || call.path.includes(`/channels/${channelId}/`)));
  }

  async waitFor(predicate: (call: DcCall) => boolean, what = 'a Discord call', timeoutMs = 15_000): Promise<DcCall> {
    return waitUntil(() => this.calls.find(predicate), timeoutMs, what);
  }

  async waitContent(needle: string | RegExp, since = 0, timeoutMs = 15_000): Promise<DcCall> {
    return waitUntil(
      () => this.calls.slice(since).find((call) => (call.method === 'POST' || call.method === 'PATCH') && (typeof needle === 'string' ? String(call.body.content ?? '').includes(needle) || JSON.stringify(call.body.embeds ?? '').includes(needle) : needle.test(String(call.body.content ?? '')))),
      timeoutMs,
      `a Discord message containing ${String(needle)}`,
    );
  }
}
