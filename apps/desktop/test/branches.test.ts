/**
 * Edit, regenerate, versions, delete and fork-from-here of desktop sessions (shared/branches.ts, main/branches.ts):
 * the pure version helpers, and a real SessionManager against a fake OpenAI-style server on localhost.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { parseRequest } from '../src/shared/api';
import { LocalEnvironment, type HarnessEvent, type RunResult } from '@moonpie/harness';
import { ApprovalsHub } from '../src/main/approvals';
import type { AppContext } from '../src/main/context';
import { IncognitoArea } from '../src/main/incognito';
import { MediaService } from '../src/main/media';
import { Runtime } from '../src/main/runtime';
import { SessionManager } from '../src/main/sessions';
import {
  ROOT_VERSION,
  branchesOnScreen,
  dropEmptyActive,
  dropForks,
  emptyVersions,
  eventIndexOf,
  exchangeRange,
  inputOf,
  keyAt,
  parseVersions,
  setAside,
  startOf,
  swapIn,
  turnStart,
  type MessageLike,
  type VersionTail,
} from '../src/shared/branches';
import { defaultSettings } from '../src/shared/settings';
import { applyEvents, emptyTranscript, type AssistantItem, type UserItem } from '../src/shared/transcript';
import type { EnvSpec, SessionInfo } from '../src/shared/types';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

/* ------------------------------------------------------------ pure helpers */

describe('IPC contract for edit, regenerate and versions', () => {
  it('accepts good payloads and rejects bad ones', () => {
    expect(() => parseRequest('sessions.editMessage', { sessionId: 's', messageId: 'm', text: 'new text' })).not.toThrow();
    expect(() => parseRequest('sessions.regenerate', { sessionId: 's', messageId: 'm' })).not.toThrow();
    expect(() => parseRequest('sessions.switchVersion', { sessionId: 's', key: 'root', index: 2 })).not.toThrow();
    expect(() => parseRequest('sessions.deleteExchange', { sessionId: 's', messageId: 'm' })).not.toThrow();
    expect(() => parseRequest('sessions.fork', { sessionId: 's', atMessage: 'm' })).not.toThrow();
    for (const [ch, payload] of [
      ['sessions.editMessage', { sessionId: 's', messageId: 'm', text: '   ' }],
      ['sessions.editMessage', { sessionId: 's', messageId: '', text: 'x' }],
      ['sessions.editMessage', { sessionId: 's', messageId: 'm', text: 'x'.repeat(400_001) }],
      ['sessions.switchVersion', { sessionId: 's', key: 'k', index: -1 }],
      ['sessions.switchVersion', { sessionId: 's', key: 'k', index: 21 }],
      ['sessions.switchVersion', { sessionId: 's', key: 'k', index: 1.5 }],
      ['sessions.fork', { sessionId: 's', atMessage: 'x'.repeat(201) }],
    ] as const) expect(() => parseRequest(ch, payload)).toThrow(ZodError);
  });
});

const u = (id: string, text = id, synthetic?: string): MessageLike => ({ role: 'user', content: text, meta: { id, ...(synthetic ? { synthetic } : {}) } });
const a = (id: string, tools = false): MessageLike => ({ role: 'assistant', content: id, meta: { id }, ...(tools ? { tool_calls: [{ id: `c-${id}` }] } : {}) });
const t = (id: string): MessageLike => ({ role: 'tool', content: 'ok', meta: { id } });

describe('version helpers', () => {
  const msgs = [u('u1'), a('a1', true), t('t1'), a('a2'), u('u2'), u('s1', 'steer', 'steer'), a('a3'), u('u3'), a('a4')];

  it('finds where a turn and an exchange start and end', () => {
    expect(turnStart(msgs, 3)).toBe(0);
    expect(turnStart(msgs, 6)).toBe(4); // the steering message belongs to the turn of u2
    expect(exchangeRange(msgs, 3)).toEqual([0, 4]);
    expect(exchangeRange(msgs, 4)).toEqual([4, 7]);
    expect(exchangeRange(msgs, 8)).toEqual([7, 9]);
    expect(turnStart([u('sum', 'summary', 'summary'), a('x')], 1)).toBe(-1);
  });

  it('keys a fork by the message before it and finds it again', () => {
    expect(keyAt(msgs, 0)).toBe(ROOT_VERSION);
    expect(keyAt(msgs, 4)).toBe('a2');
    expect(startOf(msgs, 'a2')).toBe(4);
    expect(startOf(msgs, ROOT_VERSION)).toBe(0);
    expect(startOf(msgs, 'gone')).toBe(-1);
  });

  it('sets a tail aside, swaps versions and lists switchers', () => {
    const tail: VersionTail<MessageLike, unknown> = { messages: msgs.slice(4), events: ['e1'] };
    let v = setAside(emptyVersions<MessageLike, unknown>(), 'a2', tail);
    expect(v.forks.a2).toMatchObject({ active: 1 });
    expect(v.forks.a2!.tails).toHaveLength(2);
    // The new version is on screen: its first message gets the switcher.
    const now = [...msgs.slice(0, 4), u('u2b'), a('a5')];
    expect(branchesOnScreen(v, now)).toEqual({ u2b: { key: 'a2', index: 1, count: 2 } });
    const swapped = swapIn(v, 'a2', 0, { messages: now.slice(4), events: ['e2'] })!;
    expect(swapped.incoming).toBe(tail);
    expect(swapped.data.forks.a2).toMatchObject({ active: 0 });
    expect(swapped.data.forks.a2!.tails[1]!.events).toEqual(['e2']);
    expect(swapIn(swapped.data, 'a2', 0, tail)).toBeNull();
    expect(swapIn(swapped.data, 'a2', 9, tail)).toBeNull();
    // An empty new version (its run never started) is removed and the one before comes back.
    const back = dropEmptyActive(setAside(emptyVersions<MessageLike, unknown>(), 'a2', tail), 'a2')!;
    expect(back.incoming).toBe(tail);
    expect(back.data.forks).toEqual({});
    expect(dropEmptyActive(emptyVersions(), 'a2')).toBeNull();
    v = dropForks(swapped.data, new Set(['a2']));
    expect(v.forks).toEqual({});
  });

  it('keeps nothing that holds no message and caps the versions', () => {
    const v0 = emptyVersions<MessageLike, unknown>();
    expect(setAside(v0, 'k', { messages: [], events: ['x'] })).toBe(v0);
    let v = v0;
    for (let i = 0; i < 30; i++) v = setAside(v, 'k', { messages: [u(`m${i}`)], events: [] });
    expect(v.forks.k!.tails.length).toBe(20);
    expect(v.forks.k!.tails[19]).toBeNull();
  });

  it('reads the text and images of a stored user message', () => {
    expect(inputOf({ role: 'user', content: 'plain' })).toEqual({ text: 'plain', images: [] });
    expect(inputOf({ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } }, { type: 'image_url', image_url: { url: 'https://x/y.png' } }] })).toEqual({
      text: 'look',
      images: [{ mimeType: 'image/png', data: 'aGk=' }],
    });
  });

  it('finds the first event of a message, root agent only', () => {
    const events = [
      { type: 'user_message', messageId: 'u1', agentId: 'sub', rootAgentId: 'root' },
      { type: 'status_changed', agentId: 'root', rootAgentId: 'root' },
      { type: 'user_message', messageId: 'u1', agentId: 'root', rootAgentId: 'root' },
    ];
    expect(eventIndexOf(events, 'u1')).toBe(2);
    expect(eventIndexOf(events, 'nope')).toBe(-1);
  });

  it('drops malformed forks when parsing', () => {
    const v = parseVersions({ v: 1, forks: { ok: { active: 1, tails: [{ messages: [], events: [] }, null] }, bad: { active: 3, tails: [null] }, worse: { active: 0, tails: [null, 'x'] } } });
    expect(Object.keys(v.forks)).toEqual(['ok']);
    expect(parseVersions(null).forks).toEqual({});
  });
});

/* ------------------------------------------------- a fake model server */

let server: Server;
let base = '';
const asked = new Map<string, number>();

async function bodyOf(req: IncomingMessage): Promise<{ messages?: { role: string; content: unknown }[] }> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

function lastUserText(body: { messages?: { role: string; content: unknown }[] }): string {
  const m = [...(body.messages ?? [])].reverse().find((x) => x.role === 'user');
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return (m.content as { type: string; text?: string }[]).filter((p) => p.type === 'text').map((p) => p.text).join('');
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url !== '/v1/chat/completions') return json(404, { error: { code: 'not_found', message: 'nothing here' } });
    // Each question is answered "<question> → answer N", N counting how often it was asked.
    const q = lastUserText(body);
    const n = (asked.get(q) ?? 0) + 1;
    asked.set(q, n);
    const text = `${q.slice(0, 40)} → answer ${n}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ role: 'assistant' });
    chunk({ content: text });
    chunk({}, 'stop');
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function rig(root = mkdtempSync(nodePath.join(tmpdir(), 'mp-branches-test-'))) {
  const paths = {
    data: nodePath.join(root, 'data'),
    harness: nodePath.join(root, 'data', 'harness'),
    sessions: nodePath.join(root, 'data', 'sessions'),
    events: nodePath.join(root, 'data', 'events'),
    fleets: nodePath.join(root, 'data', 'fleets'),
    logs: nodePath.join(root, 'data', 'logs'),
    knownHosts: nodePath.join(root, 'data', 'known_hosts'),
    resources: root,
    home: root,
  };
  for (const dir of [paths.data, paths.harness, paths.sessions, paths.events, paths.logs, nodePath.join(root, 'tmp')]) mkdirSync(dir, { recursive: true });
  const settings = { ...defaultSettings(), activeServerId: 's1' };
  settings.memory = { ...settings.memory, auto: false };
  const ctx: AppContext = { paths, settings: { value: settings } as never, secrets: {} as never, emit: () => {}, log: () => {} };
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_key' }), get: () => ({ scopes: [] }) } as never;
  const leases: LocalEnvironment[] = [];
  const flags = { failAcquire: false };
  const envs = {
    label: (spec: EnvSpec) => (spec.kind === 'local' ? spec.cwd : spec.kind),
    addRecentFolder: () => [],
    acquire: async (spec: EnvSpec) => {
      if (spec.kind !== 'local') throw new Error('local only in this test');
      if (flags.failAcquire) throw new Error('the folder is gone');
      const env = new LocalEnvironment({ cwd: spec.cwd, id: `local:${spec.cwd}` });
      leases.push(env);
      return { env, release: async () => {} };
    },
  } as never;
  const mcp = { manager: undefined, noteCall: () => {} } as never;
  const skills = { registryFor: async () => false } as never;
  const runtime = new Runtime(ctx, servers, mcp, skills);
  const media = new MediaService({ ctx, servers, envs, sessions: () => sessions.list() });
  runtime.mediaTools = (serverId, incognito) => media.toolsFor(serverId, incognito);
  const computer = { create: () => ({}) as never, setActive: () => {} };
  const sessions = new SessionManager(ctx, servers, envs, runtime, new ApprovalsHub(ctx), { addWorkspaceAllow: async () => {} } as never, mcp, computer, new IncognitoArea(nodePath.join(root, 'tmp')));
  const waiters: (() => void)[] = [];
  sessions.onFinished = (_s: SessionInfo, _r: RunResult) => waiters.splice(0).forEach((w) => w());
  /** Do something that starts a run, and wait for that run to end. */
  const andWait = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const done = new Promise<void>((r) => waiters.push(r));
    const out = await fn();
    await done;
    return out;
  };
  const view = async (id: string) => {
    const res = await sessions.open(id);
    const tr = applyEvents(emptyTranscript(), res.events as HarnessEvent[]);
    const users = tr.items.filter((i): i is UserItem => i.kind === 'user');
    const answers = tr.items.filter((i): i is AssistantItem => i.kind === 'assistant');
    return { users, answers, lines: tr.items.filter((i) => i.kind === 'user' || i.kind === 'assistant').map((i) => (i as UserItem).text) };
  };
  const stored = (id: string) =>
    readFileSync(nodePath.join(paths.sessions, `${id}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; messages?: { role: string }[] })
      .filter((r) => r.type === 'compaction')
      .pop();
  const cleanup = async () => {
    await sessions.dispose();
    for (const env of leases) await env.dispose().catch(() => {});
  };
  return { root, paths, sessions, andWait, view, stored, cleanup, flags };
}

describe('edit, regenerate and versions in a session', () => {
  it('edits a sent message, keeps the old version, and switches between them', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const s = await r.sessions.create({ env: { kind: 'local', cwd: work } });
      await r.andWait(() => r.sessions.send(s.id, 'first question'));
      await r.andWait(() => r.sessions.send(s.id, 'second question'));
      let v = await r.view(s.id);
      expect(v.lines).toEqual(['first question', 'first question → answer 1', 'second question', 'second question → answer 1']);
      let versions = await r.sessions.versions(s.id);
      expect(versions.enabled).toBe(true);
      expect(versions.branches).toEqual({});
      for (const m of [...v.users, ...v.answers]) expect(versions.messageIds).toContain(m.id);

      // Edit the second question: the agent answers the new text; the old exchange becomes version 1 of 2.
      const oldSecond = v.users[1]!.id;
      versions = await r.andWait(() => r.sessions.editMessage(s.id, oldSecond, 'second question, edited'));
      await r.sessions.flush();
      v = await r.view(s.id);
      expect(v.lines).toEqual(['first question', 'first question → answer 1', 'second question, edited', 'second question, edited → answer 1']);
      versions = await r.sessions.versions(s.id);
      const sw = versions.branches[v.users[1]!.id]!;
      expect(sw).toMatchObject({ index: 1, count: 2 });
      expect(r.stored(s.id)?.messages).toHaveLength(2);
      expect(r.sessions.list().find((x) => x.id === s.id)?.messageCount).toBe(4);

      // Back to version 1: the old question and its answer return, in the transcript and in what the model sees.
      versions = await r.sessions.switchVersion(s.id, sw.key, 0);
      v = await r.view(s.id);
      expect(v.lines).toEqual(['first question', 'first question → answer 1', 'second question', 'second question → answer 1']);
      expect(versions.branches[oldSecond]).toMatchObject({ index: 0, count: 2 });
      expect(r.stored(s.id)?.messages).toHaveLength(4);

      // A new message continues the version on screen.
      await r.andWait(() => r.sessions.send(s.id, 'third question'));
      v = await r.view(s.id);
      expect(v.lines.slice(-2)).toEqual(['third question', 'third question → answer 1']);

      // The versions survive a restart of the app.
      await r.sessions.flush();
      const again = rig(r.root);
      try {
        await again.sessions.load();
        expect((await again.sessions.versions(s.id)).branches[oldSecond]).toMatchObject({ index: 0, count: 2 });
      } finally {
        await again.cleanup();
      }
    } finally {
      await r.cleanup();
    }
  });

  it('regenerates an answer, deletes an exchange, and forks from an answer', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const s = await r.sessions.create({ env: { kind: 'local', cwd: work } });
      await r.andWait(() => r.sessions.send(s.id, 'tell me a joke'));
      await r.andWait(() => r.sessions.send(s.id, 'another one'));
      let v = await r.view(s.id);
      const firstAnswer = v.answers[0]!.id;

      // Fork from the first answer: a new session holding just that exchange.
      const fork = await r.sessions.fork(s.id, undefined, firstAnswer);
      expect(fork.parentId).toBe(s.id);
      const fv = await r.view(fork.id);
      expect(fv.lines).toEqual(['tell me a joke', 'tell me a joke → answer 1']);

      // Regenerate the last answer: asked again, the model gives answer 2; answer 1 is kept as a version.
      await r.andWait(() => r.sessions.regenerate(s.id, v.answers[1]!.id));
      v = await r.view(s.id);
      expect(v.lines).toEqual(['tell me a joke', 'tell me a joke → answer 1', 'another one', 'another one → answer 2']);
      const versions = await r.sessions.versions(s.id);
      expect(versions.branches[v.users[1]!.id]).toMatchObject({ index: 1, count: 2 });

      // Delete the first exchange: question and answer go, the rest stays.
      await r.sessions.deleteExchange(s.id, v.users[0]!.id);
      v = await r.view(s.id);
      expect(v.lines).toEqual(['another one', 'another one → answer 2']);
      expect(r.stored(s.id)?.messages?.map((m) => m.role)).toEqual(['user', 'assistant']);
      // The versions hung off the deleted answer: they are gone with it.
      expect((await r.sessions.versions(s.id)).branches).toEqual({});

      await expect(r.sessions.editMessage(s.id, 'no-such-message', 'x')).rejects.toMatchObject({ code: 'not_found' });
      await expect(r.sessions.editMessage(s.id, v.answers[0]!.id, 'x')).rejects.toMatchObject({ code: 'invalid_request' });

      // Deleting the session removes its versions file too.
      await r.andWait(() => r.sessions.regenerate(s.id, v.answers[0]!.id));
      await r.sessions.flush();
      const file = nodePath.join(r.paths.events, `${s.id}.versions.json`);
      expect(existsSync(file)).toBe(true);
      await r.sessions.delete(s.id);
      expect(existsSync(file)).toBe(false);
    } finally {
      await r.cleanup();
    }
  });

  it('is turned off for incognito sessions and refused while the agent works', async () => {
    const r = rig();
    try {
      const inc = await r.sessions.create({ incognito: true, scratch: true });
      const v = await r.sessions.versions(inc.id);
      expect(v).toMatchObject({ enabled: false, messageIds: [] });
      expect(v.reason).toMatch(/incognito/i);
      await expect(r.sessions.editMessage(inc.id, 'm1', 'x')).rejects.toMatchObject({ code: 'unsupported' });

      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const s = await r.sessions.create({ env: { kind: 'local', cwd: work } });
      let started!: () => void;
      const sent = new Promise<void>((res) => (started = res));
      const running = r.andWait(async () => {
        const out = await r.sessions.send(s.id, 'busy question');
        started();
        return out;
      });
      await sent;
      await expect(r.sessions.switchVersion(s.id, ROOT_VERSION, 0)).rejects.toMatchObject({ code: 'busy' });
      await running;

      // A message sent while a change is being made is refused, not started on half-rewritten files.
      const before0 = await r.view(s.id);
      const change = r.andWait(() => r.sessions.regenerate(s.id, before0.answers[0]!.id));
      await expect(r.sessions.send(s.id, 'sneaky')).rejects.toMatchObject({ code: 'busy' });
      await change;
      expect((await r.view(s.id)).lines).not.toContain('sneaky');

      // A regenerate whose run cannot start puts the earlier answer back.
      const before = await r.view(s.id);
      const branchesBefore = (await r.sessions.versions(s.id)).branches;
      expect(Object.values(branchesBefore)).toEqual([{ key: ROOT_VERSION, index: 1, count: 2 }]);
      r.flags.failAcquire = true;
      await expect(r.sessions.regenerate(s.id, before.answers[0]!.id)).rejects.toThrow(/folder is gone/);
      r.flags.failAcquire = false;
      expect((await r.view(s.id)).lines).toEqual(before.lines);
      expect((await r.sessions.versions(s.id)).branches).toEqual(branchesBefore);
    } finally {
      await r.cleanup();
    }
  });
});
