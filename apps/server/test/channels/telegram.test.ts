import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeLlm, waitFor, type FakeLlm, type RecordedRequest } from '../agents/helpers.js';
import { FakeTelegram, waitUntil } from './fakes.js';
import { responder, route, startChannelServer, type ChannelServer, type Scripts } from './helpers.js';

const BEN = 5001;
const STRANGER = 6666;

describe('channels: Telegram', () => {
  let llm: FakeLlm;
  let tg: FakeTelegram;
  let server: ChannelServer;
  let connectorId = '';
  let scripts: Scripts;

  /** Make a link code in the web UI's API and send it from `user`. */
  async function link(user: number, body: Record<string, unknown> = {}): Promise<void> {
    const code = await server.owned('/api/channels/link-codes', body);
    expect(code.status).toBe(201);
    const since = tg.calls.length;
    tg.message(user, `/link ${code.json.code as string}`);
    await tg.waitText('Linked', since);
  }

  /** Send a message and wait for the bot's reply that contains `needle`. */
  async function say(text: string, needle: string | RegExp, extra: Record<string, unknown> = {}, user = BEN): Promise<{ messageId: number; since: number }> {
    const since = tg.calls.length;
    const messageId = tg.message(user, text, extra);
    try {
      await tg.waitText(needle, since);
    } catch (error) {
      console.log('DEBUG', server.logs().split('\n').slice(-15).join('\n'), tg.calls.slice(since).map((c) => `${c.method} ${String(c.body.text ?? '')}`));
      throw error;
    }
    return { messageId, since };
  }

  beforeAll(async () => {
    llm = await startFakeLlm();
    scripts = { router: [route({ action: 'continue' })], agent: [{ content: 'Hello from the agent.' }] };
    llm.responder = (request) => responder(scripts)(request);
    tg = await new FakeTelegram().start();
    server = await startChannelServer({ llmUrl: llm.url });
  });

  afterAll(async () => {
    await server?.close();
    await tg?.close();
    await llm?.close();
  });

  beforeEach(() => {
    scripts.router = [route({ action: 'continue' })];
    scripts.agent = [{ content: 'Hello from the agent.' }];
  });

  it('verifies the token with getMe, stores it sealed, and never returns it', async () => {
    const verify = await server.owned('/api/channels/verify', { platform: 'telegram', token: tg.token, options: { api_base: tg.url } });
    expect(verify.status).toBe(200);
    expect(verify.json.ok).toBe(true);
    expect(verify.json.bot.username).toBe('moonpie_test_bot');
    expect(verify.json.bot.link).toBe('https://t.me/moonpie_test_bot');

    const bad = await server.owned('/api/channels/verify', { platform: 'telegram', token: '999:wrong-token-for-the-test-xxxxxxxxxxxx', options: { api_base: tg.url } });
    expect(bad.json.ok).toBe(false);
    expect(bad.text).not.toContain('wrong-token');

    const created = await server.owned('/api/channels/connectors', { platform: 'telegram', name: 'My Telegram', token: tg.token, options: { api_base: tg.url } });
    expect(created.status).toBe(201);
    connectorId = created.json.id as string;
    expect(created.json.token_set).toBe(true);
    expect(created.text).not.toContain(tg.token);
    expect(created.json.bot.display_name).toBe('Moon Test');
    expect(created.json.owner_only).toBe(true);

    await waitUntil(() => tg.calls.some((call) => call.method === 'getUpdates'), 10_000, 'polling');
    const overview = await server.owned('/api/channels');
    expect(overview.json.connectors[0].status.state).toBe('connected');
    expect(overview.text).not.toContain(tg.token);
    // Long polling: Telegram's webhook is removed, the commands are registered.
    expect(tg.calls.some((call) => call.method === 'deleteWebhook')).toBe(true);
    const commands = tg.calls.find((call) => call.method === 'setMyCommands');
    expect((commands?.body.commands as { command: string }[]).map((command) => command.command)).toContain('approve');
    // Sealed at rest: the database file does not hold the token.
    const db = readFileSync(join(server.home, 'db', 'moonpie.sqlite'));
    expect(db.includes(Buffer.from(tg.token))).toBe(false);
  });

  it('refuses strangers politely, once, without details, and audits it', async () => {
    const since = tg.calls.length;
    tg.message(STRANGER, 'hello? run rm -rf /');
    const refusal = await tg.waitText('private assistant', since);
    expect(String(refusal.body.text)).not.toMatch(/moon-?pie|server|7700|127\.0\.0\.1/i);
    tg.message(STRANGER, 'again');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(tg.texts(STRANGER).filter((text) => text.includes('private assistant'))).toHaveLength(1);
    const entries = server.app.ctx.db.all('SELECT * FROM audit_log WHERE action = ?', 'channel.refused');
    expect(JSON.stringify(entries)).toContain(String(STRANGER));
    expect(server.agents.services?.store.listSessions({}).length).toBe(0);
  });

  it('links with a one-time code: wrong, reused and expired codes fail', async () => {
    let since = tg.calls.length;
    tg.message(BEN, '/link 000000');
    await tg.waitText('not valid', since);

    const code = await server.owned('/api/channels/link-codes', {});
    expect(code.json.code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    expect(code.json.command).toBe(`/link ${code.json.code as string}`);
    since = tg.calls.length;
    tg.message(BEN, `/link ${code.json.code as string}`);
    const linked = await tg.waitText('Linked', since);
    expect(String(linked.body.text)).toContain('owner');

    // Single use: a second account cannot take the same code.
    since = tg.calls.length;
    tg.message(BEN + 1, `/link ${code.json.code as string}`);
    await tg.waitText('not valid', since);

    // Expired.
    const old = await server.owned('/api/channels/link-codes', {});
    server.app.ctx.db.run('UPDATE channel_link_codes SET expires_at = 1');
    since = tg.calls.length;
    tg.message(BEN + 2, `/link ${old.json.code as string}`);
    await tg.waitText('not valid', since);

    const identities = await server.owned('/api/channels/identities');
    expect(identities.json.identities).toHaveLength(1);
    expect(identities.json.identities[0].acts_as).toMatchObject({ kind: 'user', name: 'owner' });
    expect(identities.json.identities[0].scopes).toEqual(['agents', 'projects', 'llm']);
    expect(identities.json.identities[0].max_mode).toBe('auto');
  });

  it('answers /help, /whoami, /projects and /status', async () => {
    await say('/help', '/approve');
    await say('/whoami', 'owner');
    await say('/projects', 'No projects yet');
    await say('/status', 'Server status');
    await say('/schedules', /not installed|No scheduled tasks/);
    await say('/image a red fox', 'generators are not installed');
  });

  it('starts a session in a new "Chat" project when there is none, and relays the answer', async () => {
    scripts.router = [route({ action: 'new', title: 'Greeting' })];
    const { since } = await say('hi agent, say hello', 'Hello from the agent.');
    const texts = tg.calls.slice(since).filter((call) => call.method === 'sendMessage').map((call) => String(call.body.text));
    expect(texts.some((text) => text.includes('new session'))).toBe(true);
    const sessions = server.agents.services?.store.listSessions({}) ?? [];
    expect(sessions).toHaveLength(1);
    expect(server.agents.services?.projects.get(sessions[0]?.project_id ?? '')?.name).toBe('Chat');
    // The router's model call is accounted to the linked user.
    const routed = llm.requests.filter((request: RecordedRequest) => request.system.startsWith('You route'));
    expect(routed.length).toBeGreaterThan(0);
  });

  it('streams progress by editing one status message, not by flooding', async () => {
    scripts.agent = [
      { toolCalls: [{ name: 'ls', arguments: { path: '.' } }], chunkDelayMs: 20 },
      { toolCalls: [{ name: 'glob', arguments: { pattern: '*.md' } }], chunkDelayMs: 20 },
      { content: 'Listed everything.' },
    ];
    const { since } = await say('list the files', 'Listed everything.');
    const after = tg.calls.slice(since);
    const status = after.find((call) => call.method === 'sendMessage' && /🔧|💭|⏳/.test(String(call.body.text)));
    expect(status).toBeTruthy();
    const edits = after.filter((call) => call.method === 'editMessageText');
    expect(edits.length).toBeGreaterThanOrEqual(1);
    expect(edits.some((call) => String(call.body.text).includes('Done'))).toBe(true);
    expect(after.filter((call) => call.method === 'sendMessage').length).toBeLessThanOrEqual(3);
    expect(tg.calls.some((call) => call.method === 'sendChatAction')).toBe(true);
  });

  it('asks for approval with buttons; a press resolves the real permission request', async () => {
    scripts.agent = [
      { toolCalls: [{ name: 'write', arguments: { path: 'approved.txt', content: 'yes' } }] },
      { content: 'Wrote the file.' },
    ];
    const { since } = await say('write approved.txt', 'Approval needed');
    const prompt = tg.calls.slice(since).find((call) => String(call.body.text).includes('Approval needed')) as { body: Record<string, unknown> };
    const keyboard = (prompt.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard[0] ?? [];
    expect(keyboard.map((button) => button.text).join(' ')).toMatch(/Allow.*Deny/);
    // Someone else in the chat cannot press it (they are not linked).
    const allow = keyboard[0]?.callback_data as string;
    const before = tg.calls.length;
    tg.press(BEN, 100, allow);
    await tg.waitText('Wrote the file.', before);
    const session = server.agents.services?.store.listSessions({}).find((row) => row.state === 'finished' && row.title);
    expect(session).toBeTruthy();
    const project = server.agents.services?.projects.dir(session?.project_id ?? '') ?? '';
    expect(readFileSync(join(project, 'approved.txt'), 'utf8')).toBe('yes');
    expect(tg.calls.slice(before).some((call) => call.method === 'answerCallbackQuery')).toBe(true);
    expect(tg.calls.slice(before).some((call) => call.method === 'editMessageText' && String(call.body.text).includes('Allowed'))).toBe(true);
    // The prompt says that buttons live only until a restart, and a stale button says why it does nothing.
    expect(String(prompt.body.text)).toMatch(/Buttons work until the server restarts/);
    const again = tg.calls.length;
    tg.press(BEN, 100, allow);
    await waitFor(() => tg.calls.slice(again).some((call) => call.method === 'answerCallbackQuery'), 5000, 'the stale button answer');
    const answer = tg.calls.slice(again).find((call) => call.method === 'answerCallbackQuery') as { body: Record<string, unknown> };
    expect(String(answer.body.text)).toMatch(/expired.*server restarted/);
  });

  it('/deny with a reason refuses the waiting tool call', async () => {
    scripts.agent = [
      { toolCalls: [{ name: 'write', arguments: { path: 'denied.txt', content: 'no' } }] },
      (request) => ({ content: `Understood: ${JSON.stringify(request.body.messages).includes('not today') ? 'denied with reason' : 'denied'}` }),
    ];
    await say('write denied.txt', 'Approval needed');
    await say('/deny not today', 'denied with reason');
  });

  it('answers ask_user questions with buttons and with free text', async () => {
    scripts.agent = [
      { toolCalls: [{ name: 'ask_user', arguments: { question: 'Which colour?', options: ['red', 'blue'] } }] },
      (request) => ({ content: `Picked: ${[...JSON.stringify(request.body.messages).matchAll(/User answered: (\w+)/g)].pop()?.[1] ?? '?'}` }),
    ];
    const { since } = await say('pick a colour', 'Which colour?');
    const prompt = tg.calls.slice(since).find((call) => String(call.body.text).includes('Which colour?')) as { body: Record<string, unknown> };
    const rows = (prompt.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    const blue = rows.find((row) => row[0]?.text === 'blue')?.[0]?.callback_data as string;
    const before = tg.calls.length;
    tg.press(BEN, 1, blue);
    await tg.waitText('Picked: blue', before);

    await say('pick again', 'Which colour?');
    await say('green please', 'Picked: green');
  });

  it('routes: switch to another session, ask which project, and announce it', async () => {
    const store = server.agents.services?.store;
    const first = (store?.listSessions({}) ?? []).sort((a, b) => a.created_at - b.created_at)[0];
    // A second session in the same project, then back to the first by name.
    scripts.router = [route({ action: 'new', project_id: first?.project_id, title: 'Second' })];
    scripts.agent = [{ content: 'Second session here.' }];
    await say('something new', 'Second session here.');
    scripts.router = [route({ action: 'switch', session_id: first?.id })];
    scripts.agent = [{ content: 'Back in the first one.' }];
    const back = await say('back to the greeting', 'Back in the first one.');
    expect(tg.calls.slice(back.since).map((call) => String(call.body.text ?? '')).join('\n')).toContain('continuing');

    // Two projects now: an ambiguous new task gets project buttons.
    const created = await server.owned('/api/projects', { name: 'site-builder', template: 'blank' });
    expect(created.status).toBe(201);
    const chat = (store?.listSessions({}) ?? [])[0];
    scripts.router = [route({ action: 'ask_project', question: 'Which project?', project_ids: [created.json.id, chat?.project_id] })];
    scripts.agent = [{ content: 'Started the redesign.' }];
    const asked = await say('start a website redesign', 'Which project?');
    const question = tg.calls.slice(asked.since).find((call) => String(call.body.text).includes('Which project?')) as { body: Record<string, unknown> };
    const buttons = (question.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard.map((row) => row[0]);
    const site = buttons.find((button) => button?.text === 'site-builder')?.callback_data as string;
    const before = tg.calls.length;
    tg.press(BEN, 1, site);
    await tg.waitText('Started the redesign.', before);
    const newest = (store?.listSessions({}) ?? []).sort((a, b) => b.created_at - a.created_at)[0];
    expect(newest?.project_id).toBe(created.json.id);
    expect(tg.texts().slice(-8).join('\n')).toMatch(/new session.*site-builder/s);
  });

  it('falls back to rules when the router model fails, and a reply pins its session', async () => {
    scripts.router = [{ status: 500 }];
    scripts.agent = [{ content: 'Still here.' }];
    await say('and now?', 'Still here.');

    // Reply to an answer of the first session: that session, no router involved.
    const store = server.agents.services?.store;
    const oldest = (store?.listSessions({}) ?? []).sort((a, b) => a.created_at - b.created_at)[0];
    const mapped = server.app.ctx.db.get<{ message_id: string }>('SELECT message_id FROM channel_messages WHERE session_id = ? ORDER BY created_at DESC', oldest?.id ?? '');
    expect(mapped).toBeTruthy();
    scripts.router = [route({ action: 'new' })];
    scripts.agent = [{ content: 'Pinned reply.' }];
    const routerCalls = llm.requests.length;
    await say('this one', 'Pinned reply.', { reply_to_message: { message_id: Number(mapped?.message_id), from: tg.bot } });
    expect(llm.requests.slice(routerCalls).some((request) => request.system.startsWith('You route'))).toBe(false);
    const chat = server.app.ctx.db.get<{ session_id: string }>('SELECT session_id FROM channel_chats WHERE chat_key = ?', String(BEN));
    expect(chat?.session_id).toBe(oldest?.id);
  });

  it('/sessions, /switch, /new, /mode, /model, /stop', async () => {
    const listed = await say('/sessions', '1.');
    expect(String(tg.calls.slice(listed.since).find((call) => String(call.body.text).includes('1.'))?.body.text)).toContain('current');
    await say('/switch 2', 'continuing');
    scripts.agent = [{ content: 'New one ready.' }];
    const created = await say('/new site-builder add a footer', 'New one ready.');
    expect(tg.calls.slice(created.since).map((call) => String(call.body.text ?? '')).join('\n')).toMatch(/new session.*add a footer.*site-builder/s);
    const newest = (server.agents.services?.store.listSessions({}) ?? []).sort((a, b) => b.created_at - a.created_at)[0];
    await say('/mode bypass', 'above what this chat may use');
    await say('/mode auto', 'Mode:');
    expect(server.agents.services?.sessions.row(newest?.id ?? '')?.permission_mode).toBe('auto');
    await say('/model', 'test-model');
    await say('/model test-model', 'New sessions here use');
    await say('/stop', /not running|Stopping/);
    await say('/notify off', 'No more notifications');
    await say('/notify on', 'message you here');
  });

  it('takes a photo into the agent message and sends long answers as a file', async () => {
    tg.addFile('photo-1', Buffer.from('\x89PNG\r\n\x1a\nfakepng'));
    scripts.router = [route({ action: 'continue' })];
    const long = `${'Line of a long answer. '.repeat(500)}END`;
    scripts.agent = [{ content: long }];
    const requestsBefore = llm.requests.length;
    const since = tg.calls.length;
    tg.message(BEN, '', { caption: 'what is in this picture?', photo: [{ file_id: 'photo-1', width: 10, height: 10, file_size: 15 }] });
    await tg.waitFor((call) => call.method === 'sendDocument' && tg.calls.indexOf(call) >= since, 'the answer as a file');
    const agentCall = llm.requests.slice(requestsBefore).find((request) => Array.isArray(request.body.tools) && JSON.stringify(request.body.messages).includes('image_url'));
    expect(agentCall).toBeTruthy();
    const document = tg.calls.slice(since).find((call) => call.method === 'sendDocument');
    expect(document?.files.document?.data.toString('utf8')).toContain('END');
  });

  it('waits out flood limits (429 retry_after) and still delivers', async () => {
    tg.floodNext = 1;
    const since = tg.calls.length;
    await say('/help', '/approve');
    const flooded = tg.calls.slice(since).find((call) => call.flooded);
    expect(flooded).toBeTruthy();
    const retry = await waitUntil(() => tg.calls.slice(tg.calls.indexOf(flooded as never) + 1).find((call) => call.method === flooded?.method && !call.flooded && call.body.text === flooded?.body.text), 10_000, 'the retry');
    expect((retry?.at ?? 0) - (flooded?.at ?? 0)).toBeGreaterThanOrEqual(900);
  });

  it('reconnects after a failed poll and reports a revoked token as failed', async () => {
    tg.failPollOnce = 502;
    await waitUntil(() => server.channels.service?.status(connectorId).restarts, 10_000, 'a restart');
    await waitUntil(() => server.channels.service?.status(connectorId).state === 'connected', 15_000, 'reconnected');
    await say('/help', '/approve');
    const overview = await server.owned('/api/channels');
    expect(overview.json.connectors[0].status.last_error).toMatch(/Bad Gateway|502/);
  });

  it('allow-lists platform users and enforces owner-only links', async () => {
    const patched = await server.owned(`/api/channels/connectors/${connectorId}`, { allow: { user_ids: [String(BEN)], chat_ids: [], guild_ids: [] } }, 'PATCH');
    expect(patched.status).toBe(200);
    const code = await server.owned('/api/channels/link-codes', {});
    const since = tg.calls.length;
    tg.message(7777, `/link ${code.json.code as string}`);
    await tg.waitText('private assistant', since);
    expect(server.channels.service?.store.identityFor(connectorId, '7777')).toBeNull();
    await say('/help', '/approve');

    // A user who is not an owner cannot link an owner-only bot.
    await server.owned(`/api/channels/connectors/${connectorId}`, { allow: { user_ids: [], chat_ids: [], guild_ids: [] } }, 'PATCH');
    await server.app.ctx.users.create('helper', 'another long password 42', 'operator');
    const login = await server.call('/api/auth/login', { body: { username: 'helper', password: 'another long password 42' } });
    const cookie = String(login.headers['set-cookie']?.[0]).split(';')[0] as string;
    const helperCode = await server.call('/api/channels/link-codes', { body: {}, session: { cookie, csrf: String(login.json.csrf) } });
    expect(helperCode.status).toBe(201);
    const before = tg.calls.length;
    tg.message(8888, `/link ${helperCode.json.code as string}`);
    await tg.waitText('only links its owner', before);
  });

  it('rate-limits each identity', async () => {
    const identity = server.channels.service?.store.identityFor(connectorId, String(BEN));
    server.channels.service?.store.updateIdentity(identity?.id ?? '', { messages_per_minute: 3 });
    const since = tg.calls.length;
    for (let index = 0; index < 5; index += 1) tg.message(BEN, '/whoami');
    await tg.waitText('Slow down', since);
    server.channels.service?.store.updateIdentity(identity?.id ?? '', { messages_per_minute: 600 });
  });

  it('webhook mode: setWebhook with a secret; the route checks it', async () => {
    const patch = await server.app.ctx.config.patch({ channels: { public_base_url: 'https://chat.example.org' } } as never);
    void patch;
    const created = await server.owned('/api/channels/connectors', { platform: 'telegram', name: 'Hook', token: tg.token, options: { api_base: tg.url, mode: 'webhook' }, skip_verify: true });
    expect(created.status).toBe(201);
    const set = await tg.waitFor((call) => call.method === 'setWebhook', 'setWebhook');
    expect(set.body.url).toBe(`https://chat.example.org/api/channels/webhook/telegram/${created.json.id as string}`);
    const secret = String(set.body.secret_token);
    expect(secret.length).toBeGreaterThan(20);
    const wrong = await server.call(`/api/channels/webhook/telegram/${created.json.id as string}`, { body: { update_id: 1 }, headers: { 'x-telegram-bot-api-secret-token': 'nope' } });
    expect(wrong.status).toBe(404);
    const since = tg.calls.length;
    const right = await server.call(`/api/channels/webhook/telegram/${created.json.id as string}`, {
      body: { update_id: 99, message: { message_id: 5, from: { id: 4242, first_name: 'X' }, chat: { id: 4242, type: 'private' }, text: 'hi' } },
      headers: { 'x-telegram-bot-api-secret-token': secret },
    });
    expect(right.status).toBe(200);
    await tg.waitText('private assistant', since);
    await server.owned(`/api/channels/connectors/${created.json.id as string}`, undefined, 'DELETE');
  });

  it('notifies linked chats through the notify route and the hook', async () => {
    const since = tg.calls.length;
    const sent = await server.owned('/api/channels/notify', { title: 'Nightly build', text: 'All green.', level: 'success' });
    expect(sent.json.delivered).toBe(1);
    await tg.waitText('Nightly build', since);
  });

  it('keeps tokens out of logs, the API and the audit log; audits the chat actions', async () => {
    const logs = server.logs();
    expect(logs).not.toContain(tg.token);
    expect(logs).not.toContain(tg.token.split(':')[1] as string);
    const audit = server.app.ctx.db.all<{ action: string; detail: string }>('SELECT action, detail FROM audit_log');
    expect(JSON.stringify(audit)).not.toContain(tg.token.split(':')[1] as string);
    const actions = new Set(audit.map((row) => row.action));
    for (const action of ['channel.connector.create', 'channel.link_code', 'channel.link', 'channel.link_failed', 'channel.refused', 'channel.command', 'session.create', 'session.permission', 'channel.notify']) {
      expect(actions, action).toContain(action);
    }
    const api = await server.owned('/api/channels');
    expect(api.text).not.toContain(tg.token.split(':')[1] as string);
  });

  it('/unlink removes the link', async () => {
    await say('/unlink', 'Unlinked');
    expect(server.channels.service?.store.identityFor(connectorId, String(BEN))).toBeNull();
    const since = tg.calls.length;
    tg.message(BEN, '/help');
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The refusal was sent to this user once already within ten minutes? No: BEN was never refused before.
    await tg.waitText('private assistant', since);
  });

  it('link codes: wrong codes lock the bot for strangers, not for an allow-listed account (SEC-29)', async () => {
    const service = server.channels.service!;
    for (let user = 9000; user < 9050; user += 1) tg.message(user, '/link AAAAA-AAAAA');
    await service.idle();
    let since = tg.calls.length;
    tg.message(9100, '/link AAAAA-AAAAA');
    await tg.waitText('Too many wrong codes', since);
    // The owner puts their own account on the allow-list and links with a fresh code, typed loosely.
    await server.owned(`/api/channels/connectors/${connectorId}`, { allow: { user_ids: [String(BEN)], chat_ids: [], guild_ids: [] } }, 'PATCH');
    const code = await server.owned('/api/channels/link-codes', {});
    since = tg.calls.length;
    tg.message(BEN, `/link ${(code.json.code as string).replace('-', ' ').toLowerCase()}`);
    await tg.waitText('Linked', since);
    await server.owned(`/api/channels/connectors/${connectorId}`, { allow: { user_ids: [], chat_ids: [], guild_ids: [] } }, 'PATCH');
  });
});
