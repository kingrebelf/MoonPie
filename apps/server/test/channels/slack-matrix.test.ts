import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { startFakeLlm, type FakeLlm } from '../agents/helpers.js';
import { waitUntil } from './fakes.js';
import { responder, route, startChannelServer, type ChannelServer, type Scripts } from './helpers.js';

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
  auth: string | undefined;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return { raw };
  }
}

function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** A fake Slack: the Web API methods the connector uses and a Socket Mode WebSocket. */
class FakeSlack {
  readonly token = 'xoxb-1111111111-2222222222-FakeSlackBotTokenForTests';
  readonly appToken = 'xapp-1-A111-2222-FakeSlackAppLevelTokenForTests';
  calls: Call[] = [];
  private server: Server | null = null;
  private sockets = new Set<WebSocket>();
  private ts = 1000;
  url = '';

  async start(): Promise<this> {
    const wss = new WebSocketServer({ noServer: true });
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
      this.sockets.add(ws);
      ws.on('close', () => this.sockets.delete(ws));
      ws.send(JSON.stringify({ type: 'hello' }));
    }));
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await body(req);
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    this.calls.push({ method: req.method ?? 'GET', path, body: parsed, auth: req.headers.authorization });
    const method = path.replace(/^\/api\//, '');
    if (method === 'apps.connections.open') return send(res, 200, req.headers.authorization === `Bearer ${this.appToken}` ? { ok: true, url: `${this.url.replace('http', 'ws')}/socket` } : { ok: false, error: 'invalid_auth' });
    if (req.headers.authorization !== `Bearer ${this.token}`) return send(res, 200, { ok: false, error: 'invalid_auth' });
    if (method === 'auth.test') return send(res, 200, { ok: true, user_id: 'UBOT', user: 'moonpie', team: 'Test team', url: 'https://test.slack.com/' });
    if (method === 'chat.postMessage') return send(res, 200, { ok: true, ts: `${this.ts++}.000100` });
    if (method === 'chat.update') return send(res, 200, { ok: true, ts: parsed.ts });
    return send(res, 200, { ok: false, error: 'unknown_method' });
  }

  emit(envelope: Record<string, unknown>): void {
    for (const socket of this.sockets) socket.send(JSON.stringify({ envelope_id: `env${this.ts++}`, ...envelope }));
  }

  message(user: string, channel: string, text: string): void {
    this.emit({ type: 'events_api', payload: { event: { type: 'message', channel, channel_type: 'im', user, text, ts: `${this.ts++}.000200` } } });
  }

  posted(): Call[] {
    return this.calls.filter((call) => call.path.endsWith('chat.postMessage') || call.path.endsWith('chat.update'));
  }

  async waitText(needle: string, since = 0): Promise<Call> {
    return waitUntil(() => this.posted().slice(since).find((call) => JSON.stringify(call.body).includes(needle)), 15_000, `a Slack message with ${needle}`);
  }

  get connected(): number {
    return this.sockets.size;
  }
}

/** A fake Matrix homeserver: whoami, profile, a sync long-poll, send and typing. */
class FakeMatrix {
  readonly token = 'syt_bW9vbnBpZQ_FakeMatrixAccessTokenForTests_0001';
  calls: Call[] = [];
  private server: Server | null = null;
  private pending: { room: string; event: Record<string, unknown> }[] = [];
  /** Rooms and their members; `summary: false` leaves the member count out of the sync (as after a restart). */
  rooms: Record<string, { members: string[]; summary: boolean }> = { '!dm:test': { members: ['@ben:test', '@moonpie:test'], summary: true } };
  private batch = 1;
  private event = 1;
  private waiters: (() => void)[] = [];
  url = '';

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
    const parsed = await body(req);
    const url = new URL(req.url ?? '/', 'http://x');
    this.calls.push({ method: req.method ?? 'GET', path: url.pathname, body: parsed, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${this.token}`) return send(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Unknown token' });
    if (url.pathname === '/_matrix/client/v3/account/whoami') return send(res, 200, { user_id: '@moonpie:test' });
    if (url.pathname.startsWith('/_matrix/client/v3/profile/')) return send(res, 200, { displayname: 'Moon Test' });
    if (url.pathname === '/_matrix/client/v3/sync') {
      if (!url.searchParams.get('since')) return send(res, 200, { next_batch: `b${this.batch++}` });
      if (this.pending.length === 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(Number(url.searchParams.get('timeout') ?? 0), 1000));
          this.waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      const events = this.pending.splice(0);
      const join: Record<string, unknown> = {};
      for (const { room, event } of events) {
        const info = this.rooms[room] ?? { members: [], summary: false };
        const entry = (join[room] ??= { ...(info.summary ? { summary: { 'm.joined_member_count': info.members.length } } : {}), timeline: { events: [] } }) as { timeline: { events: unknown[] } };
        entry.timeline.events.push(event);
      }
      return send(res, 200, { next_batch: `b${this.batch++}`, rooms: events.length ? { join } : {} });
    }
    const members = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/joined_members$/.exec(url.pathname);
    if (members) {
      const info = this.rooms[decodeURIComponent(members[1] as string)];
      return info ? send(res, 200, { joined: Object.fromEntries(info.members.map((member) => [member, {}])) }) : send(res, 404, { errcode: 'M_FORBIDDEN' });
    }
    if (req.method === 'PUT' && /\/send\/m\.room\.message\//.test(url.pathname)) return send(res, 200, { event_id: `$e${this.event++}` });
    if (req.method === 'PUT' && /\/typing\//.test(url.pathname)) return send(res, 200, {});
    return send(res, 404, { errcode: 'M_UNRECOGNIZED' });
  }

  message(sender: string, text: string, room = '!dm:test'): void {
    this.pending.push({ room, event: { type: 'm.room.message', event_id: `$in${this.event++}`, sender, content: { msgtype: 'm.text', body: text } } });
    for (const wake of this.waiters.splice(0)) wake();
  }

  sent(): Call[] {
    return this.calls.filter((call) => call.method === 'PUT' && call.path.includes('/send/m.room.message/'));
  }

  async waitText(needle: string, since = 0): Promise<Call> {
    return waitUntil(() => this.sent().slice(since).find((call) => JSON.stringify(call.body).includes(needle)), 15_000, `a Matrix message with ${needle}`);
  }
}

describe('channels: Slack (Socket Mode) and Matrix', () => {
  let llm: FakeLlm;
  let slack: FakeSlack;
  let matrix: FakeMatrix;
  let server: ChannelServer;
  const scripts: Scripts = { router: [route({ action: 'new', title: 'Chat task' })], agent: [{ content: 'Hello from the agent.' }] };

  beforeAll(async () => {
    llm = await startFakeLlm();
    llm.responder = (request) => responder(scripts)(request);
    slack = await new FakeSlack().start();
    matrix = await new FakeMatrix().start();
    server = await startChannelServer({ llmUrl: llm.url });
  });

  afterAll(async () => {
    await server?.close();
    await slack?.close();
    await matrix?.close();
    await llm?.close();
  });

  it('Slack: needs both tokens, connects over Socket Mode, links and relays, with buttons for approvals', async () => {
    const missing = await server.owned('/api/channels/connectors', { platform: 'slack', name: 'Slack', token: slack.token, options: { api_base: `${slack.url}/api` } });
    expect(missing.status).toBe(400);
    const created = await server.owned('/api/channels/connectors', { platform: 'slack', name: 'Slack', token: slack.token, app_token: slack.appToken, options: { api_base: `${slack.url}/api` } });
    expect(created.status).toBe(201);
    expect(created.json.app_token_set).toBe(true);
    expect(created.text).not.toContain('FakeSlack');
    await waitUntil(() => server.channels.service?.status(created.json.id as string).state === 'connected', 10_000, 'connected');

    const code = await server.owned('/api/channels/link-codes', {});
    let since = slack.posted().length;
    slack.message('U100', 'D100', `/link ${code.json.code as string}`);
    await slack.waitText('Linked', since);

    since = slack.posted().length;
    slack.message('U100', 'D100', 'say hello');
    await slack.waitText('Hello from the agent.', since);

    scripts.router = [route({ action: 'continue' })];
    scripts.agent = [{ toolCalls: [{ name: 'write', arguments: { path: 'slack.txt', content: 'x' } }] }, { content: 'Wrote it from Slack.' }];
    since = slack.posted().length;
    slack.message('U100', 'D100', 'write slack.txt');
    const prompt = await slack.waitText('Approval needed', since);
    const actions = (prompt.body.blocks as { type: string; elements?: { value: string; text: { text: string } }[] }[]).find((block) => block.type === 'actions');
    const allow = actions?.elements?.[0]?.value as string;
    since = slack.posted().length;
    slack.emit({ type: 'interactive', payload: { type: 'block_actions', user: { id: 'U100', name: 'ben' }, channel: { id: 'D100' }, message: { ts: '1.0' }, actions: [{ action_id: allow, value: allow }] } });
    await slack.waitText('Wrote it from Slack.', since);
    expect(server.logs()).not.toContain(slack.token);
    expect(server.logs()).not.toContain(slack.appToken);
  });

  it('Matrix: syncs, links, relays, and takes /approve where there are no buttons', async () => {
    scripts.router = [route({ action: 'new', title: 'Matrix task' })];
    scripts.agent = [{ content: 'Hello from the agent.' }];
    const created = await server.owned('/api/channels/connectors', { platform: 'matrix', name: 'Matrix', token: matrix.token, options: { api_base: matrix.url } });
    expect(created.status).toBe(201);
    expect(created.json.bot.username).toBe('@moonpie:test');
    await waitUntil(() => server.channels.service?.status(created.json.id as string).state === 'connected', 10_000, 'connected');
    const code = await server.owned('/api/channels/link-codes', {});
    let since = matrix.sent().length;
    matrix.message('@ben:test', `!link ${code.json.code as string}`);
    await matrix.waitText('Linked', since);
    since = matrix.sent().length;
    matrix.message('@ben:test', 'say hello');
    await matrix.waitText('Hello from the agent.', since);

    scripts.router = [route({ action: 'continue' })];
    scripts.agent = [{ toolCalls: [{ name: 'write', arguments: { path: 'matrix.txt', content: 'x' } }] }, { content: 'Wrote it from Matrix.' }];
    since = matrix.sent().length;
    matrix.message('@ben:test', 'write matrix.txt');
    await matrix.waitText('Reply /approve', since);
    since = matrix.sent().length;
    matrix.message('@ben:test', '/approve');
    await matrix.waitText('Wrote it from Matrix.', since);
    expect(server.logs()).not.toContain(matrix.token);
  });

  it('Matrix: a room whose size the sync does not say is a group, not a DM (SEC-27)', async () => {
    scripts.router = [route({ action: 'continue' })];
    scripts.agent = [{ content: 'Hello group.' }];
    matrix.rooms['!group:test'] = { members: ['@ben:test', '@eve:test', '@moonpie:test'], summary: false };
    const connector = (await server.owned('/api/channels')).json.connectors.find((row: { platform: string }) => row.platform === 'matrix') as { id: string };
    const sentTo = (room: string, since: number) => matrix.sent().slice(since).filter((call) => call.path.includes(encodeURIComponent(room)));
    // Not on allow.chat_ids: the bot stays silent there, whoever writes (as a DM it would have answered).
    let since = matrix.sent().length;
    matrix.message('@ben:test', 'hello there', '!group:test');
    const code = await server.owned('/api/channels/link-codes', {});
    matrix.message('@eve:test', `!link ${code.json.code as string}`, '!group:test');
    await waitUntil(() => matrix.calls.some((call) => call.path.endsWith('/joined_members')), 10_000, 'a joined_members lookup');
    matrix.message('@ben:test', 'ping', '!dm:test');
    await waitUntil(() => matrix.sent().length > since, 15_000, 'an answer in the DM');
    await server.channels.service?.idle();
    expect(sentTo('!group:test', since)).toEqual([]);
    expect(server.channels.service?.store.identityFor(connector.id, '@eve:test')).toBeNull();
    // Allowed as a group: /link is refused there, an unaddressed message is ignored.
    await server.owned(`/api/channels/connectors/${connector.id}`, { allow: { user_ids: [], chat_ids: ['!group:test'], guild_ids: [] } }, 'PATCH');
    since = matrix.sent().length;
    matrix.message('@eve:test', `!link ${code.json.code as string}`, '!group:test');
    await matrix.waitText('direct message', since);
    matrix.message('@ben:test', 'not for the bot', '!group:test');
    await server.channels.service?.idle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await server.channels.service?.idle();
    expect(sentTo('!group:test', since)).toHaveLength(1);
    expect(matrix.calls.filter((call) => call.path.endsWith('/joined_members'))).toHaveLength(1);
  });
});
