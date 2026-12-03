import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DISCORD_INTENTS } from '../../src/channels/discord.js';
import { startFakeLlm, type FakeLlm } from '../agents/helpers.js';
import { FakeDiscord, waitUntil } from './fakes.js';
import { responder, route, startChannelServer, type ChannelServer, type Scripts } from './helpers.js';

const BEN = '300000000000000001';
const DM = '400000000000000001';
const CHANNEL = '400000000000000009';
const OTHER = '400000000000000010';
const GUILD = '500000000000000001';

describe('channels: Discord', () => {
  let llm: FakeLlm;
  let dc: FakeDiscord;
  let server: ChannelServer;
  let connectorId = '';
  let scripts: Scripts;

  async function say(channel: string, text: string, needle: string | RegExp, extra: Record<string, unknown> = {}): Promise<{ id: string; since: number }> {
    const since = dc.calls.length;
    const id = dc.message(BEN, channel, text, extra);
    await dc.waitContent(needle, since);
    return { id, since };
  }

  beforeAll(async () => {
    llm = await startFakeLlm();
    scripts = { router: [route({ action: 'new', title: 'Discord task' })], agent: [{ content: 'Hello from the agent.' }] };
    llm.responder = (request) => responder(scripts)(request);
    dc = await new FakeDiscord().start();
    server = await startChannelServer({ llmUrl: llm.url });
  });

  afterAll(async () => {
    await server?.close();
    await dc?.close();
    await llm?.close();
  });

  beforeEach(() => {
    scripts.router = [route({ action: 'continue' })];
    scripts.agent = [{ content: 'Hello from the agent.' }];
  });

  it('verifies the token, builds the invite URL and warns when Message Content is off', async () => {
    dc.appFlags = 0;
    const verify = await server.owned('/api/channels/verify', { platform: 'discord', token: dc.token, options: { api_base: dc.api, gateway_url: dc.gateway } });
    expect(verify.json.ok).toBe(true);
    expect(verify.json.invite_url).toContain(`client_id=${dc.appId}`);
    expect(verify.json.invite_url).toContain('scope=bot+applications.commands');
    expect(verify.json.warnings.join(' ')).toContain('Message Content');
    dc.appFlags = 1 << 19;
  });

  it('connects to the gateway with the right intents and registers slash commands', async () => {
    const created = await server.owned('/api/channels/connectors', { platform: 'discord', name: 'My Discord', token: dc.token, options: { api_base: dc.api, gateway_url: dc.gateway }, allow: { chat_ids: [CHANNEL], guild_ids: [], user_ids: [] } });
    expect(created.status).toBe(201);
    connectorId = created.json.id as string;
    expect(created.text).not.toContain(dc.token);
    expect(created.json.invite_url).toContain(dc.appId);
    await waitUntil(() => server.channels.service?.status(connectorId).state === 'connected', 10_000, 'connected');
    expect(dc.identifies[0]?.intents).toBe(DISCORD_INTENTS);
    expect(DISCORD_INTENTS & (1 << 15)).toBeTruthy();
    const commands = await dc.waitFor((call) => call.method === 'PUT' && call.path.endsWith('/commands'), 'command registration');
    expect((commands.body as unknown as { name: string }[]).map((command) => command.name)).toContain('approve');
    await waitUntil(() => dc.heartbeats > 0, 5000, 'a heartbeat');
  });

  it('links in a DM and talks to an agent', async () => {
    const code = await server.owned('/api/channels/link-codes', {});
    await say(DM, `/link ${code.json.code as string}`, 'Linked');
    scripts.router = [route({ action: 'new', title: 'Discord task' })];
    const { since } = await say(DM, 'say hello', 'Hello from the agent.');
    const posted = dc.calls.slice(since).filter((call) => call.method === 'POST' && call.path === `/channels/${DM}/messages`);
    expect(posted.every((call) => JSON.stringify(call.body.allowed_mentions) === '{"parse":[]}')).toBe(true);
    expect(dc.calls.some((call) => call.path === `/channels/${DM}/typing`)).toBe(true);
  });

  it('answers a slash command by editing the deferred reply, with an embed', async () => {
    const since = dc.calls.length;
    dc.slash(BEN, DM, 'status');
    const deferred = await dc.waitFor((call) => dc.calls.indexOf(call) >= since && call.path.startsWith('/interactions/'), 'the deferred answer');
    expect(deferred.body.type).toBe(5);
    const edit = await dc.waitFor((call) => dc.calls.indexOf(call) >= since && call.method === 'PATCH' && call.path.includes('/messages/@original'), 'the edited reply');
    expect(JSON.stringify(edit.body.embeds)).toContain('Server status');
  });

  it('approves a tool call with a button', async () => {
    scripts.agent = [
      { toolCalls: [{ name: 'write', arguments: { path: 'discord.txt', content: 'ok' } }] },
      { content: 'Wrote it from Discord.' },
    ];
    const { since } = await say(DM, 'write discord.txt', 'Approval needed');
    const prompt = dc.calls.slice(since).find((call) => String(call.body.content ?? '').includes('Approval needed'));
    const buttons = (prompt?.body.components as { components: { custom_id: string; label: string; style: number }[] }[])[0]?.components ?? [];
    expect(buttons.map((button) => button.label).join(' ')).toMatch(/Allow.*Deny/);
    expect(buttons.find((button) => button.label.includes('Deny'))?.style).toBe(4);
    const before = dc.calls.length;
    dc.press(BEN, DM, '9999', buttons[0]?.custom_id as string);
    await dc.waitContent('Wrote it from Discord.', before);
    expect(dc.calls.slice(before).some((call) => call.path.startsWith('/interactions/') && call.body.type === 6)).toBe(true);
  });

  it('resumes the gateway session after a dropped connection', async () => {
    const seq = dc.lastSeq;
    dc.drop(4000);
    await waitUntil(() => dc.resumes.length > 0, 10_000, 'a resume');
    expect(dc.resumes[0]).toMatchObject({ token: dc.token, session_id: dc.sessionId });
    expect(Number(dc.resumes[0]?.seq)).toBeGreaterThanOrEqual(seq);
    expect(dc.identifies).toHaveLength(1);
    await waitUntil(() => server.channels.service?.status(connectorId).state === 'connected', 10_000, 'connected again');
    await say(DM, '/help', '/approve');
  });

  it('takes image attachments in and sends long answers as a file', async () => {
    dc.cdn.set('pic.png', Buffer.from('\x89PNG\r\n\x1a\nfake'));
    scripts.agent = [{ content: `${'A long answer line. '.repeat(600)}FIN` }];
    const requests = llm.requests.length;
    const since = dc.calls.length;
    dc.message(BEN, DM, 'what is this?', { attachments: [{ id: '1', filename: 'pic.png', content_type: 'image/png', size: 12, url: `${dc.url}/cdn/pic.png` }] });
    const file = await dc.waitFor((call) => dc.calls.indexOf(call) >= since && Boolean(call.files['files[0]']), 'the answer file');
    expect(file.files['files[0]']?.data.toString('utf8')).toContain('FIN');
    expect(llm.requests.slice(requests).some((request) => JSON.stringify(request.body.messages).includes('image_url'))).toBe(true);
  });

  it('opens a thread per session in an allowed channel and ignores other channels', async () => {
    scripts.router = [route({ action: 'new', title: 'Channel task' })];
    scripts.agent = [{ content: 'Answer in the thread.' }];
    const before = dc.calls.length;
    dc.message(BEN, OTHER, `<@${dc.bot.id}> do something`, { guild_id: GUILD, mentions: [dc.bot] });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(dc.calls.slice(before).filter((call) => call.method === 'POST' && call.path.includes(OTHER))).toHaveLength(0);

    const since = dc.calls.length;
    dc.message(BEN, CHANNEL, `<@${dc.bot.id}> start a channel task`, { guild_id: GUILD, mentions: [dc.bot] });
    const thread = await dc.waitFor((call) => dc.calls.indexOf(call) >= since && /\/threads$/.test(call.path), 'a thread');
    expect(thread.path).toContain(`/channels/${CHANNEL}/messages/`);
    const answer = await dc.waitContent('Answer in the thread.', since);
    expect(answer.path).not.toContain(CHANNEL);
    // Messages in the thread continue that session (the thread counts as part of the allowed channel).
    const threadId = answer.path.split('/')[2] as string;
    scripts.agent = [{ content: 'Still in the thread.' }];
    scripts.router = [route({ action: 'continue' })];
    await say(threadId, 'and more', 'Still in the thread.', { guild_id: GUILD });
  });

  it('waits out a 429 and still sends', async () => {
    dc.floodNext = 1;
    await say(DM, '/whoami', 'Scopes');
    const limited = dc.calls.filter((call) => call.path === `/channels/${DM}/messages` && call.method === 'POST');
    expect(limited.length).toBeGreaterThan(1);
  });

  it('stops for good when Discord refuses the Message Content intent (4014)', async () => {
    dc.refuseIdentify = 4014;
    const created = await server.owned('/api/channels/connectors', { platform: 'discord', name: 'No intent', token: dc.token, options: { api_base: dc.api, gateway_url: dc.gateway }, skip_verify: true });
    await waitUntil(() => server.channels.service?.status(created.json.id as string).state === 'failed', 15_000, 'failed');
    expect(server.channels.service?.status(created.json.id as string).last_error).toContain('Message Content Intent');
    dc.refuseIdentify = null;
    await server.owned(`/api/channels/connectors/${created.json.id as string}`, undefined, 'DELETE');
  });

  it('never logs or returns the token', async () => {
    expect(server.logs()).not.toContain(dc.token);
    const overview = await server.owned('/api/channels');
    expect(overview.text).not.toContain(dc.token);
  });
});
