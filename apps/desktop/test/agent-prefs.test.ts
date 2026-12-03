/**
 * Custom instructions (global, per workspace, per session) and sampling (global, per model, per session): the pure
 * rules in shared/agent-prefs.ts, the settings file and IPC schemas, and a session that really sends them to a fake
 * server.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalEnvironment } from '@moonpie/harness';
import {
  DEFAULT_SAMPLING,
  MAX_INSTRUCTIONS,
  cleanSamplingOverride,
  composeInstructions,
  overrideCount,
  parseSamplingText,
  resolveSampling,
  samplingRequest,
  samplingValueText,
} from '../src/shared/agent-prefs';
import { api, SettingsPatchSchema } from '../src/shared/api';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';
import { workspaceKey, type EnvSpec } from '../src/shared/types';
import { ApprovalsHub } from '../src/main/approvals';
import type { AppContext } from '../src/main/context';
import { Runtime } from '../src/main/runtime';
import { SessionManager, storedPrefs } from '../src/main/sessions';
import { IncognitoArea } from '../src/main/incognito';

/* ------------------------------------------------------------ pure rules */

describe('sampling layers', () => {
  it('resolve global, then model, then session; missing keys inherit and null means not sent', () => {
    const global = { ...DEFAULT_SAMPLING, temperature: 0.7, topP: 0.9, seed: 5 };
    const r = resolveSampling(global, { temperature: 0.2, minP: 0.05 }, { temperature: 1.1, seed: null, thinking: 'off' });
    expect(r).toMatchObject({ temperature: 1.1, topP: 0.9, minP: 0.05, seed: null, thinking: 'off', repeatPenalty: null });
    expect(resolveSampling(global, undefined, null)).toEqual(global);
  });

  it('turn into client options and llama-server body fields, leaving out what is not set', () => {
    const req = samplingRequest({ ...DEFAULT_SAMPLING, temperature: 0.3, topP: 0.8, maxTokens: 512, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.5, frequencyPenalty: -0.5, seed: 42, thinking: 'on' });
    expect(req).toEqual({
      temperature: 0.3,
      topP: 0.8,
      maxTokens: 512,
      extraBody: { top_k: 40, min_p: 0.05, repeat_penalty: 1.1, presence_penalty: 0.5, frequency_penalty: -0.5, seed: 42, chat_template_kwargs: { enable_thinking: true } },
    });
    expect(samplingRequest(DEFAULT_SAMPLING)).toEqual({ extraBody: {} });
    // A seed of 0 and a temperature of 0 are real values.
    expect(samplingRequest({ ...DEFAULT_SAMPLING, temperature: 0, seed: 0 })).toEqual({ temperature: 0, extraBody: { seed: 0 } });
  });

  it('clean a stored layer value by value and count what it sets', () => {
    expect(cleanSamplingOverride({ temperature: 9, topP: 0.5, seed: 1.5, minP: null, thinking: 'maybe', bogus: 1 })).toEqual({ topP: 0.5, minP: null });
    expect(cleanSamplingOverride('junk')).toEqual({});
    expect(cleanSamplingOverride([1])).toEqual({});
    expect(overrideCount({ topP: 0.5, minP: null })).toBe(2);
    expect(overrideCount(undefined)).toBe(0);
  });

  it('parse the editor boxes', () => {
    expect(parseSamplingText('temperature', '')).toEqual({ ok: true, value: undefined });
    expect(parseSamplingText('temperature', ' 0,5 ')).toEqual({ ok: true, value: 0.5 });
    expect(parseSamplingText('temperature', '3')).toEqual({ ok: false, error: 'From 0 to 2.' });
    expect(parseSamplingText('seed', '1.5')).toEqual({ ok: false, error: 'Whole numbers only.' });
    expect(parseSamplingText('minP', 'abc')).toEqual({ ok: false, error: 'Numbers only.' });
    expect(parseSamplingText('presencePenalty', '-1.5')).toEqual({ ok: true, value: -1.5 });
    expect(samplingValueText('topK', null)).toBe('server default');
    expect(samplingValueText('repeatPenalty', 1)).toBe('1 (off)');
  });
});

describe('custom instructions', () => {
  it('compose in order with headings, skipping empty layers', () => {
    expect(composeInstructions({})).toBeUndefined();
    expect(composeInstructions({ global: '  ', workspace: null, session: '' })).toBeUndefined();
    const text = composeInstructions({ global: 'Be brief.', workspace: 'Use pnpm.', session: 'Only touch src/.' })!;
    expect(text.startsWith('# Custom instructions')).toBe(true);
    expect(text.indexOf('Be brief.')).toBeLessThan(text.indexOf('Use pnpm.'));
    expect(text.indexOf('Use pnpm.')).toBeLessThan(text.indexOf('Only touch src/.'));
    expect(text).toContain('## For this workspace');
    expect(composeInstructions({ session: 'x' })).not.toContain('## For every session');
    expect(composeInstructions({ global: 'y'.repeat(MAX_INSTRUCTIONS + 50) })!.length).toBeLessThan(MAX_INSTRUCTIONS + 200);
  });
});

/* ------------------------------------------------------- settings and IPC */

describe('settings file', () => {
  it('reads an older file without the new fields as defaults', () => {
    const r = migrateSettings({ version: 4, sampling: { temperature: 0.4, topP: 0.9, topK: null, maxTokens: null, thinking: 'on' }, models: { m: { contextWindow: 8192 } } });
    expect(r.settings.sampling).toEqual({ ...DEFAULT_SAMPLING, temperature: 0.4, topP: 0.9, thinking: 'on' });
    expect(r.settings.instructions).toEqual({ global: '', workspaces: {} });
    expect(r.settings.models.m).toEqual({ contextWindow: 8192 });
    expect(defaultSettings().sampling).toEqual(DEFAULT_SAMPLING);
  });

  it('keeps good values, drops bad ones, cuts long text and empty workspaces', () => {
    const r = migrateSettings({
      version: 4,
      sampling: { minP: 0.1, repeatPenalty: 9, seed: 7 },
      models: { m: { vision: true, sampling: { temperature: 0.2, topP: 3 } }, n: { sampling: { topP: 7 } } },
      instructions: { global: 'g'.repeat(MAX_INSTRUCTIONS + 10), workspaces: { 'local:/a': 'use pnpm', 'local:/b': '   ' } },
    });
    expect(r.settings.sampling).toMatchObject({ minP: 0.1, repeatPenalty: null, seed: 7 });
    expect(r.settings.models.m).toEqual({ vision: true, sampling: { temperature: 0.2 } });
    expect(r.settings.models.n?.sampling).toBeUndefined();
    expect(r.settings.instructions.global).toHaveLength(MAX_INSTRUCTIONS);
    expect(r.settings.instructions.workspaces).toEqual({ 'local:/a': 'use pnpm' });
    // Bad instructions fall back without touching the rest.
    expect(migrateSettings({ version: 4, instructions: 'nope', sampling: { minP: 0.2 } }).settings).toMatchObject({ instructions: { global: '', workspaces: {} }, sampling: { minP: 0.2 } });
  });

  it('accepts the new patch fields and refuses bad ones', () => {
    expect(SettingsPatchSchema.safeParse({ sampling: { minP: 0.05, repeatPenalty: 1.1, presencePenalty: -1, frequencyPenalty: 0.5, seed: 123 } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ sampling: { seed: -1 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ sampling: { minP: 2 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ sampling: { mirostat: 2 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ models: { m: { sampling: { topK: 20, thinking: 'off' } } } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ models: { m: { sampling: { topK: 1.5 } } } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ instructions: { global: 'hi', workspaces: { 'local:/a': 'x' } } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ instructions: { global: 'x'.repeat(MAX_INSTRUCTIONS + 1) } }).success).toBe(false);
    const s = applySettingsPatch(defaultSettings(), { sampling: { minP: 0.05 }, instructions: { global: 'Be brief.' } });
    expect(s.sampling).toMatchObject({ minP: 0.05, temperature: null });
    expect(s.instructions).toEqual({ global: 'Be brief.', workspaces: {} });
    const t = applySettingsPatch(s, { instructions: { workspaces: { 'local:/a': 'Use pnpm.' } } });
    expect(t.instructions).toEqual({ global: 'Be brief.', workspaces: { 'local:/a': 'Use pnpm.' } });
  });

  it('validates the session channel', () => {
    const schema = api['sessions.setAgentPrefs'].schema;
    expect(schema.safeParse({ sessionId: 's1', instructions: 'x', sampling: { seed: 3 } }).success).toBe(true);
    expect(schema.safeParse({ sessionId: 's1', instructions: null, sampling: null }).success).toBe(true);
    expect(schema.safeParse({ sessionId: 's1', sampling: { temperature: 5 } }).success).toBe(false);
    expect(schema.safeParse({ sessionId: 's1', instructions: 'x'.repeat(MAX_INSTRUCTIONS + 1) }).success).toBe(false);
  });

  it('reads stored session values defensively', () => {
    expect(storedPrefs({ instructions: 'keep', sampling: { topP: 0.5, temperature: 'hot' } })).toEqual({ instructions: 'keep', sampling: { topP: 0.5 } });
    expect(storedPrefs({ instructions: 5, sampling: 'x' })).toEqual({ instructions: undefined, sampling: undefined });
  });
});

/* ------------------------------------------- a session against a fake server */

interface Seen {
  url: string;
  body: Record<string, unknown>;
}
let server: Server;
let base = '';
const seen: Seen[] = [];

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  try {
    return s ? (JSON.parse(s) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    const url = req.url ?? '';
    seen.push({ url, body });
    if (url === '/v1/chat/completions') {
      if (body.stream === false || !body.stream) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'A title' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      chunk({ role: 'assistant' });
      chunk({ content: 'Done.' });
      chunk({}, 'stop');
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: url } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
});

function rig() {
  const root = mkdtempSync(nodePath.join(tmpdir(), 'mp-agent-prefs-test-'));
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
  const ctx: AppContext = { paths, settings: { value: settings } as never, secrets: {} as never, emit: () => {}, log: () => {} };
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }), get: () => ({ scopes: [] }) } as never;
  const leases: LocalEnvironment[] = [];
  const envs = {
    label: (spec: EnvSpec) => (spec.kind === 'local' ? spec.cwd : spec.kind),
    addRecentFolder: () => [],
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
  const rules = { addWorkspaceAllow: async () => {} } as never;
  const computer = { create: () => ({}) as never, setActive: () => {} };
  const sessions = new SessionManager(ctx, servers, envs, runtime, new ApprovalsHub(ctx), rules, mcp, computer, new IncognitoArea(nodePath.join(root, 'tmp')));
  const waiters: (() => void)[] = [];
  sessions.onFinished = () => waiters.splice(0).forEach((w) => w());
  const run = async (id: string, text: string) => {
    const done = new Promise<void>((r) => waiters.push(r));
    await sessions.send(id, text);
    await done;
  };
  const cleanup = async () => {
    await sessions.dispose();
    for (const env of leases) await env.dispose().catch(() => {});
  };
  return { root, paths, settings, sessions, runtime, run, cleanup };
}

/** The streamed (agent) chat requests seen so far. */
const agentCalls = () => seen.filter((s) => s.url === '/v1/chat/completions' && s.body.stream === true);
const systemOf = (body: Record<string, unknown>) => String((body.messages as { role: string; content: unknown }[])[0]?.content ?? '');

describe('a session with instructions and sampling', () => {
  it('sends the layered instructions and the resolved sampling, and applies session changes at the next message', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const env: EnvSpec = { kind: 'local', cwd: work };
      const model = r.settings.defaults.model;
      r.settings.instructions = { global: 'GLOBAL-RULE', workspaces: { [workspaceKey(env)]: 'WORKSPACE-RULE', 'local:/elsewhere': 'OTHER-RULE' } };
      r.settings.sampling = { ...DEFAULT_SAMPLING, temperature: 0.7, topK: 40, minP: 0.05 };
      r.settings.models = { [model]: { sampling: { temperature: 0.3, repeatPenalty: 1.1 } } };

      const s = await r.sessions.create({ env });
      await r.run(s.id, 'first');
      let call = agentCalls().at(-1)!;
      let system = systemOf(call.body);
      expect(system).toContain('# Custom instructions');
      expect(system).toContain('GLOBAL-RULE');
      expect(system).toContain('WORKSPACE-RULE');
      expect(system).not.toContain('OTHER-RULE');
      expect(call.body).toMatchObject({ temperature: 0.3, top_k: 40, min_p: 0.05, repeat_penalty: 1.1 });
      expect(call.body.seed).toBeUndefined();

      const info = await r.sessions.setAgentPrefs(s.id, { instructions: 'SESSION-RULE', sampling: { temperature: 1.2, seed: 99, repeatPenalty: null, thinking: 'off' } });
      expect(info).toMatchObject({ instructions: 'SESSION-RULE', sampling: { temperature: 1.2, seed: 99, repeatPenalty: null, thinking: 'off' } });
      await r.run(s.id, 'second');
      call = agentCalls().at(-1)!;
      system = systemOf(call.body);
      expect(system.indexOf('WORKSPACE-RULE')).toBeLessThan(system.indexOf('SESSION-RULE'));
      expect(call.body).toMatchObject({ temperature: 1.2, seed: 99, top_k: 40, min_p: 0.05, chat_template_kwargs: { enable_thinking: false } });
      expect(call.body.repeat_penalty).toBeUndefined();

      // Kept in the session index, and cleared with null.
      await r.sessions.flush();
      const index = JSON.parse(readFileSync(nodePath.join(r.paths.data, 'session-index.json'), 'utf8')) as { sessions: { id: string; instructions?: string; sampling?: unknown }[] };
      expect(index.sessions.find((x) => x.id === s.id)).toMatchObject({ instructions: 'SESSION-RULE', sampling: { seed: 99 } });
      const cleared = await r.sessions.setAgentPrefs(s.id, { instructions: null, sampling: null });
      expect(cleared.instructions).toBeUndefined();
      expect(cleared.sampling).toBeUndefined();
      await r.run(s.id, 'third');
      call = agentCalls().at(-1)!;
      expect(systemOf(call.body)).not.toContain('SESSION-RULE');
      expect(call.body).toMatchObject({ temperature: 0.3 });
      expect(call.body.seed).toBeUndefined();

      // A fork keeps the session's own values.
      await r.sessions.setAgentPrefs(s.id, { instructions: 'FORKED-RULE' });
      const fork = await r.sessions.fork(s.id);
      expect(fork.instructions).toBe('FORKED-RULE');
    } finally {
      await r.cleanup();
    }
  });

  it('keeps the conversation of an incognito session when its values change', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const s = await r.sessions.create({ env: { kind: 'local', cwd: work }, incognito: true });
      await r.run(s.id, 'REMEMBER-ME');
      await r.sessions.setAgentPrefs(s.id, { instructions: 'INCOGNITO-RULE' });
      await r.run(s.id, 'second');
      const call = agentCalls().at(-1)!;
      expect(systemOf(call.body)).toContain('INCOGNITO-RULE');
      // The agent was rebuilt, but an incognito session has no transcript file: the messages must carry over.
      expect(JSON.stringify(call.body.messages)).toContain('REMEMBER-ME');
    } finally {
      await r.cleanup();
    }
  });

  it('adds nothing to the prompt when there are no instructions', async () => {
    const r = rig();
    try {
      const work = nodePath.join(r.root, 'work');
      mkdirSync(work);
      const s = await r.sessions.create({ env: { kind: 'local', cwd: work } });
      await r.run(s.id, 'hello');
      const call = agentCalls().at(-1)!;
      expect(systemOf(call.body)).not.toContain('# Custom instructions');
      expect(call.body.min_p).toBeUndefined();
      expect(call.body.temperature).toBeUndefined();
    } finally {
      await r.cleanup();
    }
  });

  it('gives the runtime the same layering for fleets and other callers', () => {
    const r = rig();
    const spec: EnvSpec = { kind: 'local', cwd: '/w' };
    r.settings.instructions = { global: 'G', workspaces: { [workspaceKey(spec)]: 'W' } };
    r.settings.sampling = { ...DEFAULT_SAMPLING, topP: 0.5 };
    r.settings.models = { m: { sampling: { topP: 0.6 } } };
    expect(r.runtime.instructions(spec)).toContain('W');
    expect(r.runtime.instructions(null)).not.toContain('W');
    expect(r.runtime.instructions(spec, 'S')).toContain('## For this session\nS');
    expect(r.runtime.sampling('m').topP).toBe(0.6);
    expect(r.runtime.sampling('other').topP).toBe(0.5);
    expect(r.runtime.sampling('m', { topP: null }).topP).toBeNull();
    // Different sampling, different client; same sampling, the same shared client.
    expect(r.runtime.llm('s1', 'm')).toBe(r.runtime.llm('s1', 'm'));
    expect(r.runtime.llm('s1', 'm', null, { seed: 1 })).not.toBe(r.runtime.llm('s1', 'm'));
    void r.cleanup();
  });
});
