/**
 * Incognito mode on the desktop (docs/INCOGNITO.md): an incognito session leaves no transcript, replay log or
 * index entry; its LLM, media and server calls carry the incognito header; closing it (or the app) ends it on the
 * server and deletes its temporary folder; folders of earlier runs are swept at start; and the Studio's incognito
 * switch sends the header, keeps downloads in a temporary folder and deletes them when turned off.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalEnvironment, type RunResult } from '@moonpie/harness';
import { HEADER_INCOGNITO, INCOGNITO_AGENT_NOTE, INCOGNITO_END_PATH } from '@moonpie/shared';
import { ApprovalsHub } from '../src/main/approvals';
import type { AppContext } from '../src/main/context';
import { IncognitoArea, endIncognito, incognitoAuth } from '../src/main/incognito';
import { MediaService } from '../src/main/media';
import { Runtime } from '../src/main/runtime';
import { SessionManager } from '../src/main/sessions';
import { StudioService } from '../src/main/studio';
import { defaultSettings } from '../src/shared/settings';
import type { EnvSpec, SessionInfo } from '../src/shared/types';

/* ------------------------------------------------ a fake Moon-Pie server */

interface Seen {
  method: string;
  url: string;
  incognito: string | undefined;
  body: unknown;
}
let server: Server;
let base = '';
const seen: Seen[] = [];

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return s;
  }
}

/** One streamed chat completion that answers `text` (OpenAI SSE). */
function streamAnswer(res: import('node:http').ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  chunk({ role: 'assistant' });
  chunk({ content: text });
  chunk({}, 'stop');
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    const url = req.url ?? '';
    seen.push({ method: req.method ?? '', url, incognito: req.headers[HEADER_INCOGNITO] as string | undefined, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url === '/v1/chat/completions') return streamAnswer(res, 'Noted, and forgotten.');
    if (url === INCOGNITO_END_PATH) return json(200, { ended: true });
    if (url === '/v1/capabilities') return json(404, { error: { code: 'not_found', message: 'no generators here' } });
    if (url.startsWith('/v1/jobs?')) return json(200, { total: 1, jobs: [{ id: 'img_inc', kind: 'image', state: 'succeeded' }] });
    if (url === '/v1/jobs/img_inc') return json(200, { id: 'img_inc', kind: 'image', state: 'succeeded', name: 'Secret moon', params: {}, files: [], outputs: ['image.png'] });
    if (url === '/v1/jobs/img_inc/result') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('89504e47', 'hex'));
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
});

/* ------------------------------------------------------------ the rig */

function rig() {
  const root = mkdtempSync(nodePath.join(tmpdir(), 'mp-incognito-test-'));
  const tmpBase = nodePath.join(root, 'tmp');
  mkdirSync(tmpBase);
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
  for (const dir of [paths.data, paths.harness, paths.sessions, paths.events, paths.logs]) mkdirSync(dir, { recursive: true });
  const settings = { ...defaultSettings(), activeServerId: 's1' };
  settings.memory = { ...settings.memory, auto: true };
  const ctx: AppContext = { paths, settings: { value: settings } as never, secrets: {} as never, emit: () => {}, log: () => {} };
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }), get: () => ({ scopes: [] }) } as never;
  const recent: string[] = [];
  const leases: LocalEnvironment[] = [];
  const envs = {
    label: (spec: EnvSpec) => (spec.kind === 'local' ? spec.cwd : spec.kind),
    addRecentFolder: (path: string) => (recent.push(path), recent),
    acquire: async (spec: EnvSpec) => {
      if (spec.kind !== 'local') throw new Error('local only in this test');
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
  const rules = { addWorkspaceAllow: async () => {} } as never;
  const computer = { create: () => ({}) as never, setActive: () => {} };
  const area = new IncognitoArea(tmpBase);
  const sessions = new SessionManager(ctx, servers, envs, runtime, new ApprovalsHub(ctx), rules, mcp, computer, area);
  const finished: { session: SessionInfo; result: RunResult }[] = [];
  const waiters: (() => void)[] = [];
  sessions.onFinished = (session, result) => {
    finished.push({ session, result });
    waiters.splice(0).forEach((w) => w());
  };
  /** Send a message and wait for the run to end. */
  const run = async (id: string, text: string) => {
    const done = new Promise<void>((r) => waiters.push(r));
    await sessions.send(id, text);
    await done;
  };
  const cleanup = async () => {
    await sessions.dispose();
    for (const env of leases) await env.dispose().catch(() => {});
  };
  return { root, tmpBase, paths, ctx, sessions, area, recent, run, finished, cleanup, servers, media };
}

const listFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : []);

/* ------------------------------------------------------------- sessions */

describe('incognito sessions', () => {
  it('write no transcript, replay log or index entry, while an ordinary session does', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const ordinary = await r.sessions.create({ env: { kind: 'local', cwd: work } });
      const inc = await r.sessions.create({ incognito: true, scratch: true });
      expect(inc).toMatchObject({ incognito: true, title: 'Incognito session', swarm: 'off' });
      expect(inc.scratchDir && inc.scratchDir.startsWith(r.tmpBase)).toBe(true);
      expect(existsSync(inc.scratchDir!)).toBe(true);

      await r.run(ordinary.id, 'an ordinary message');
      await r.run(inc.id, 'my secret plan');
      await r.sessions.flush();

      // On disk: only the ordinary session.
      const index = JSON.parse(readFileSync(nodePath.join(r.paths.data, 'session-index.json'), 'utf8')) as { sessions: { id: string }[] };
      expect(index.sessions.map((s) => s.id)).toEqual([ordinary.id]);
      expect(listFiles(r.paths.events)).toEqual([`${ordinary.id}.jsonl`]);
      expect(listFiles(r.paths.sessions).some((f) => f.includes(ordinary.id))).toBe(true);
      expect(listFiles(r.paths.sessions).some((f) => f.includes(inc.id))).toBe(false);
      for (const dir of [r.paths.data]) {
        for (const f of listFiles(dir)) {
          const full = nodePath.join(dir, f);
          if (existsSync(full) && !statSync(full).isDirectory()) expect(readFileSync(full, 'utf8')).not.toContain('my secret plan');
        }
      }
      // Its temporary folder is no recent folder; the ordinary one is.
      expect(r.recent).toEqual([work]);

      // In memory it is all there: the window can show it.
      const opened = await r.sessions.open(inc.id);
      expect(opened.session.incognito).toBe(true);
      expect(opened.events.some((e) => e.type === 'user_message' && e.text === 'my secret plan')).toBe(true);
      expect(r.sessions.incognitoCount(true)).toBe(1);

      // Nothing may keep a copy of it.
      await expect(r.sessions.fork(inc.id)).rejects.toMatchObject({ code: 'incognito_unavailable' });
      await expect(r.sessions.exportText(inc.id, 'md')).rejects.toMatchObject({ code: 'incognito_unavailable' });
      expect(() => r.sessions.pin(inc.id, true)).toThrow(/incognito/);
      await expect(r.sessions.setSwarm(inc.id, { swarm: 'always' })).rejects.toMatchObject({ code: 'incognito_unavailable' });
      await expect(r.sessions.create({ incognito: true, scratch: true, kind: 'orchestrator' })).rejects.toMatchObject({ code: 'incognito_unavailable' });
      await expect(r.sessions.runScheduled(inc.id, 'later', { signal: new AbortController().signal })).rejects.toMatchObject({ code: 'incognito_unavailable' });
    } finally {
      await r.cleanup();
    }
  });

  it('send the incognito header on LLM and media calls, and tell the model', async () => {
    const r = rig();
    try {
      const inc = await r.sessions.create({ incognito: true, scratch: true });
      const ordinary = await r.sessions.create({ incognito: false, env: { kind: 'local', cwd: inc.scratchDir! } });
      await r.run(inc.id, 'hello');
      const llm = seen.filter((s) => s.url === '/v1/chat/completions');
      const caps = seen.filter((s) => s.url === '/v1/capabilities');
      expect(llm.length).toBeGreaterThan(0);
      expect(caps.length).toBeGreaterThan(0);
      const id = llm[0]!.incognito;
      expect(id).toMatch(/^inc_[A-Za-z0-9]{24}$/);
      expect(llm.every((s) => s.incognito === id)).toBe(true);
      expect(caps.every((s) => s.incognito === id)).toBe(true);
      const system = ((llm[0]!.body as { messages: { role: string; content: unknown }[] }).messages.find((m) => m.role === 'system')?.content ?? '') as string;
      expect(JSON.stringify(system)).toContain(INCOGNITO_AGENT_NOTE.slice(0, 40));
      // No title call made from the prompt: every LLM call of the session is its own run.
      expect(r.finished.at(-1)!.session.title).toBe('Incognito session');

      // An ordinary session's calls carry no header.
      seen.length = 0;
      await r.run(ordinary.id, 'plain');
      expect(seen.filter((s) => s.url === '/v1/chat/completions').every((s) => s.incognito === undefined)).toBe(true);
    } finally {
      await r.cleanup();
    }
  });

  it('closing one ends it on the server and deletes its temporary folder; quitting closes the rest', async () => {
    const r = rig();
    try {
      const a = await r.sessions.create({ incognito: true, scratch: true });
      const b = await r.sessions.create({ incognito: true, scratch: true });
      await r.run(a.id, 'first');
      expect(existsSync(a.scratchDir!)).toBe(true);

      await r.sessions.delete(a.id);
      expect(existsSync(a.scratchDir!)).toBe(false);
      const ends = seen.filter((s) => s.url === INCOGNITO_END_PATH);
      expect(ends).toHaveLength(1);
      expect(ends[0]!.incognito).toMatch(/^inc_/);
      expect(ends[0]!.body).toEqual({ session: ends[0]!.incognito });
      expect(r.sessions.list().map((s) => s.id)).toEqual([b.id]);

      // The window closes or the app quits: every incognito session goes, and with it the whole temporary area.
      const area = await r.area.root();
      expect(existsSync(b.scratchDir!)).toBe(true);
      expect(await r.sessions.discardIncognito()).toBe(1);
      expect(existsSync(b.scratchDir!)).toBe(false);
      expect(r.sessions.list()).toEqual([]);
      await r.area.dispose();
      expect(existsSync(area)).toBe(false);
    } finally {
      await r.cleanup();
    }
  });
});

describe('incognito approvals', () => {
  it('are answered like any other but not written to the permission log', async () => {
    const r = rig();
    try {
      const hub = new ApprovalsHub(r.ctx);
      const request = { requestId: 'r1', toolCallId: 't1', tool: 'bash', risk: 'exec', summary: 'rm -rf my-secret-dir', reason: null, dangerous: false, suggestedRule: null, args: {} } as never;
      for (const [key, incognito] of [['s:a:r1', true], ['s:b:r1', false]] as const) {
        hub.add({ key, source: 'session', sessionId: key.split(':')[1]!, fleetId: null, taskId: null, label: 'x', envLabel: 'y', request, createdAt: 1, ...(incognito ? { incognito: true } : {}) }, { workspace: 'w', mode: 'ask' }, () => true);
        hub.settled(key, { decision: 'allow_once' });
      }
      const log = await hub.readLog();
      expect(log).toHaveLength(1);
      expect(readFileSync(nodePath.join(r.paths.logs, 'permissions.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
    } finally {
      await r.cleanup();
    }
  });
});

/* -------------------------------------------------------- the temp area */

describe('incognito temporary area', () => {
  it('sweeps folders of earlier runs at start, but not those of a run still going', async () => {
    const base = mkdtempSync(nodePath.join(tmpdir(), 'mp-incognito-sweep-'));
    const dead = nodePath.join(base, 'moonpie-incognito-999999999-abc123');
    const alive = nodePath.join(base, `moonpie-incognito-${process.ppid}-def456`);
    const other = nodePath.join(base, 'something-else');
    for (const d of [dead, alive, other]) mkdirSync(nodePath.join(d, 's-x'), { recursive: true });
    const area = new IncognitoArea(base);
    const removed = await area.sweep();
    expect(removed).toEqual([dead]);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(alive)).toBe(true);
    expect(existsSync(other)).toBe(true);

    const root = await area.root();
    expect(nodePath.basename(root)).toMatch(new RegExp(`^moonpie-incognito-${process.pid}-`));
    const folder = await area.folder('s-one');
    expect(area.contains(folder)).toBe(true);
    expect(area.contains(base)).toBe(false);
    // Its own folder survives its own sweep; a later run (another pid) would remove it.
    await area.sweep();
    expect(existsSync(root)).toBe(true);
    await area.remove('s-one');
    expect(existsSync(folder)).toBe(false);
    await area.dispose();
    expect(existsSync(root)).toBe(false);
  });

  it('adds the header to a server and ends a session on it', async () => {
    const auth = incognitoAuth({ url: base, apiKey: 'k' }, 'inc_abcdefghijkl');
    expect(auth.headers).toEqual({ [HEADER_INCOGNITO]: 'inc_abcdefghijkl' });
    expect(await endIncognito(auth, 'inc_abcdefghijkl')).toBe(true);
    expect(seen.at(-1)).toMatchObject({ url: INCOGNITO_END_PATH, incognito: 'inc_abcdefghijkl' });
    expect(await endIncognito({ url: 'http://127.0.0.1:1', apiKey: null }, 'inc_abcdefghijkl')).toBe(false);
  });
});

/* ---------------------------------------------------------------- Studio */

describe('incognito Studio', () => {
  it('sends the header, saves into a temporary folder and deletes it when turned off', async () => {
    const base0 = mkdtempSync(nodePath.join(tmpdir(), 'mp-incognito-studio-'));
    const events: unknown[] = [];
    const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => {}, emit: (e: unknown) => events.push(e) } as never;
    const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
    const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
    const sessions: SessionInfo[] = [{ id: 'plain', incognito: false } as SessionInfo, { id: 'inc', incognito: true } as SessionInfo];
    const studio = new StudioService({ ctx, servers, media, window: () => null, incognito: new IncognitoArea(base0), sessions: () => sessions });

    await studio.jobs({});
    expect(seen.at(-1)!.incognito).toBeUndefined();

    const on = await studio.setIncognito(true);
    expect(on).toMatchObject({ on: true, files: 0 });
    await studio.jobs({ kind: 'image' });
    const id = seen.at(-1)!.incognito;
    expect(id).toMatch(/^inc_/);

    // Downloads never open the save dialog: they go into the temporary folder.
    const saved = await studio.download('img_inc');
    expect(saved.path && saved.path.startsWith(base0)).toBe(true);
    expect(existsSync(saved.path!)).toBe(true);
    expect(studio.incognitoState().files).toBe(1);
    expect(seen.filter((s) => s.url.startsWith('/v1/jobs/img_inc')).every((s) => s.incognito === id)).toBe(true);

    // Saved voices and ordinary sessions would keep something.
    await expect(studio.voiceCreate({} as never)).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(studio.voiceRemove('vc_1')).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(studio.sendToSession('img_inc', 'plain')).rejects.toMatchObject({ code: 'incognito_unavailable' });

    const off = await studio.setIncognito(false);
    expect(off).toEqual({ on: false, since: null, folder: null, files: 0 });
    expect(existsSync(saved.path!)).toBe(false);
    expect(seen.filter((s) => s.url === INCOGNITO_END_PATH).map((s) => s.incognito)).toEqual([id]);
    expect(events.filter((e) => (e as { type: string }).type === 'studio.incognito').length).toBeGreaterThanOrEqual(2);

    await studio.jobs({});
    expect(seen.at(-1)!.incognito).toBeUndefined();
  });
});
