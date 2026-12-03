import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { McpManager } from '../src/mcp/manager.js';
import { ALWAYS_ASK_TOOLS, PermissionEngine, alwaysAllowRule, type PermissionQuery } from '../src/permissions/engine.js';
import { FilePermissionStore } from '../src/permissions/store.js';
import type { PermissionMode } from '../src/types.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { exists, tmpDir } from './helpers/tmp.js';

const ROOT = '/work/proj';
const HOME = '/home/dev';
const posix = process.platform !== 'win32';
const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));

function engine(mode: PermissionMode, extra: Partial<ConstructorParameters<typeof PermissionEngine>[0]> = {}): PermissionEngine {
  return new PermissionEngine({ mode, workspaceRoots: [ROOT], home: HOME, os: 'linux', ...extra });
}
const bash = (command: string): PermissionQuery => ({ tool: 'bash', risk: 'exec', command, cwd: ROOT });
const edit = (path: string, realPath?: string): PermissionQuery => ({ tool: 'edit', risk: 'write', path, realPath });

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
const managers: McpManager[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
  for (const m of managers.splice(0)) await m.close();
});

async function rig(config: Partial<AgentConfig> = {}) {
  const dir = await tmpDir('mp-audit-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: 'ask',
    memory: false,
    skills: false,
    contextWindow: 32_000,
    ...config,
  });
  agent.on((e) => events.push(e));
  const of = <T extends HarnessEventType>(type: T) => events.filter((e): e is HarnessEventOf<T> => e.type === type);
  return { agent, dir, env, events, of };
}

describe('"always allow" rules', () => {
  it('accepts the suggested rule and narrowings of it on the same tool only', () => {
    expect(alwaysAllowRule('bash', 'bash(git status:*)', undefined)).toEqual({ ok: true, rule: 'bash(git status:*)' });
    expect(alwaysAllowRule('bash', 'bash(git status:*)', 'bash(git status --short)')).toEqual({ ok: true, rule: 'bash(git status --short)' });
    expect(alwaysAllowRule('bash', 'bash(git status:*)', 'bash(git status --short:*)')).toMatchObject({ ok: true });
    expect(alwaysAllowRule('edit', 'edit(src/**)', 'edit(src/lib/**)')).toEqual({ ok: true, rule: 'edit(src/lib/**)' });
    expect(alwaysAllowRule('edit', 'edit(**)', 'edit(docs/*.md)')).toMatchObject({ ok: true });
    expect(alwaysAllowRule('web_fetch', 'web_fetch(domain:example.com)', 'web_fetch(domain:api.example.com)')).toMatchObject({ ok: true });
    expect(alwaysAllowRule('mcp__gh__issue', 'mcp__gh__issue', 'mcp__gh__issue')).toMatchObject({ ok: true });
  });

  it('refuses wildcards, bare tools, other tools and widenings', () => {
    const cases: [string, string, string][] = [
      ['bash', 'bash(git status:*)', '*'],
      ['bash', 'bash(git status:*)', 'bash'],
      ['bash', 'bash(git status:*)', 'bash(*)'],
      ['bash', 'bash(git status:*)', 'bash(git:*)'],
      ['bash', 'bash(git status:*)', 'bash(git status*)'],
      ['bash', 'bash(git status:*)', 'edit(**)'],
      ['mcp__gh__issue', 'mcp__gh__issue', 'mcp__*'],
      ['mcp__gh__issue', 'mcp__gh__issue', 'mcp__gh__*'],
      ['edit', 'edit(src/**)', 'edit(**)'],
      ['edit', 'edit(src/**)', 'edit(src/../**)'],
      ['edit', 'edit(src/**)', 'edit(/etc/**)'],
      ['edit', 'edit(src/**)', 'edit(srcx/**)'],
      ['edit', 'edit(**)', 'edit(/etc/passwd)'],
      ['edit', 'edit(**)', 'edit(~/x)'],
      ['web_fetch', 'web_fetch(domain:example.com)', 'web_fetch(domain:evil.com)'],
      ['web_fetch', 'web_fetch(domain:example.com)', 'web_fetch(domain:*)'],
      // No suggestion (dangerous or unparseable calls): nothing can be saved.
      ['bash', '', 'bash(rm:*)'],
    ];
    for (const [tool, suggested, rule] of cases) expect(alwaysAllowRule(tool, suggested || null, rule), `${tool} ${suggested} ${rule}`).toMatchObject({ ok: false });
  });

  it('never always-allows a tool that always asks, and saved rules do not let one through', async () => {
    expect(ALWAYS_ASK_TOOLS.has('schedule_task')).toBe(true);
    expect(alwaysAllowRule('schedule_task', 'schedule_task', 'schedule_task')).toMatchObject({ ok: false });
    const e = engine('auto');
    await expect(e.addAllowRule('schedule_task')).rejects.toThrow(/always asks/);
    await expect(e.addAllowRule('*')).rejects.toThrow(/one tool/);
    await expect(e.addAllowRule('mcp__*')).rejects.toThrow(/one tool/);
    const q: PermissionQuery = { tool: 'schedule_task', risk: 'network' };
    const dir = await tmpDir();
    const store = new FilePermissionStore(nodePath.join(dir, 'permissions.json'));
    await store.addRule('allow', 'schedule_task');
    await store.addRule('allow', '*');
    await store.addRule('allow', 'bash(git status:*)');
    const saved = engine('auto', { store });
    await saved.loadPersisted();
    // `*` and the saved schedule_task rule are both ignored for it: it asks before any saved allow rule counts.
    expect(saved.check(q).behavior).toBe('ask');
    expect(saved.check(bash('git status')).behavior).toBe('allow');
    // Only a rule the host configured lets it run without asking.
    expect(engine('auto', { rules: { allow: ['schedule_task'] } }).check(q).behavior).toBe('allow');
  });

  it('the agent saves no rule for "always allow" with `*`; the call runs once', async () => {
    let prompts = 0;
    const r = await rig({
      onPermissionRequest: () => {
        prompts++;
        return { decision: 'allow_always', scope: 'session', rule: '*' };
      },
    });
    server.enqueue(
      { toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'x' } }] },
      { toolCalls: [{ name: 'write', arguments: { path: 'b.txt', content: 'y' } }] },
      { content: 'done' },
    );
    await r.agent.run('go');
    expect(prompts).toBe(2);
    expect(r.of('permission_resolved').map((e) => [e.decision, e.rule])).toEqual([['allow_once', undefined], ['allow_once', undefined]]);
    expect(r.agent.permissions.rules().session).toEqual([]);
    expect(r.of('error').some((e) => /not saved/.test(e.message))).toBe(true);
    expect(await exists(nodePath.join(r.dir, 'b.txt'))).toBe(true);
  });
});

describe('symlinks and deny rules', () => {
  it('a deny or ask rule hits when the real path matches, even if the written one does not', () => {
    const e = engine('auto', { rules: { deny: ['edit(.moonpie/**)'], ask: ['edit(secret/**)'] } });
    expect(e.check(edit(`${ROOT}/link/SKILL.md`)).behavior).toBe('allow');
    expect(e.check(edit(`${ROOT}/link/SKILL.md`, `${ROOT}/.moonpie/skills/x/SKILL.md`))).toMatchObject({ behavior: 'deny', matchedRule: 'edit(.moonpie/**)' });
    expect(e.check(edit(`${ROOT}/s2/a.txt`, `${ROOT}/secret/a.txt`))).toMatchObject({ behavior: 'ask', matchedRule: 'edit(secret/**)' });
    expect(e.check(edit(`${ROOT}/.moonpie/x`, `${ROOT}/other/x`)).behavior).toBe('deny');
  });

  it.runIf(posix)('a new file written through a symlinked directory is judged by where it lands', async () => {
    const r = await rig({ permissionMode: 'bypass', permissions: { rules: { deny: ['write(.moonpie/**)'] } } });
    await fs.mkdir(nodePath.join(r.dir, '.moonpie', 'skills'), { recursive: true });
    await fs.symlink(nodePath.join(r.dir, '.moonpie', 'skills'), nodePath.join(r.dir, 'innocent'));
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'innocent/evil/SKILL.md', content: 'x' } }] }, { content: 'done' });
    await r.agent.run('go');
    expect(toolResults(server.requests[1]!)[0]!.content).toMatch(/Permission denied: Blocked by rule write\(\.moonpie\/\*\*\)/);
    expect(await exists(nodePath.join(r.dir, '.moonpie', 'skills', 'evil', 'SKILL.md'))).toBe(false);
  });
});

describe('internal tools that write', () => {
  const memoryWrite: PermissionQuery = { tool: 'memory', risk: 'write', internal: true };
  const memoryRead: PermissionQuery = { tool: 'memory', risk: 'read', internal: true };
  it('ask in ask mode, run in auto and bypass, are refused in plan', () => {
    expect(engine('ask').check(memoryWrite).behavior).toBe('ask');
    expect(engine('ask').check(memoryRead).behavior).toBe('allow');
    expect(engine('auto').check(memoryWrite).behavior).toBe('allow');
    expect(engine('bypass').check(memoryWrite).behavior).toBe('allow');
    expect(engine('plan').check(memoryWrite).behavior).toBe('deny');
    expect(engine('ask').check({ tool: 'todo_write', risk: 'read', internal: true }).behavior).toBe('allow');
    expect(engine('ask', { rules: { allow: ['memory'] } }).check(memoryWrite).behavior).toBe('allow');
  });
});

describe.runIf(posix)('hooksMinMode', () => {
  it('skips hooks below the minimum mode and runs them at it', async () => {
    const hooks = [{ event: 'session_start' as const, command: 'touch ran.txt' }];
    const asked = await rig({ permissionMode: 'ask', hooks, hooksMinMode: 'auto' });
    server.enqueue({ content: 'hi' });
    await asked.agent.run('go');
    expect(await exists(nodePath.join(asked.dir, 'ran.txt'))).toBe(false);
    expect(asked.of('hook_finished')[0]!.skipped).toMatch(/only in auto mode or higher/);

    const auto = await rig({ permissionMode: 'auto', hooks, hooksMinMode: 'auto' });
    server.enqueue({ content: 'hi' });
    await auto.agent.run('go');
    expect(await exists(nodePath.join(auto.dir, 'ran.txt'))).toBe(true);
  });
});

describe('mcpAllowedTools', () => {
  it('disables MCP tools the allow-list does not name and refuses calls to them', async () => {
    const m = new McpManager([{ name: 'fx', transport: 'stdio', command: process.execPath, args: [FIXTURE], env: { FIXTURE_NAME: 'fx' } }]);
    managers.push(m);
    await m.start();
    const r = await rig({ permissionMode: 'bypass', mcp: m, mcpAllowedTools: ['mcp__fx__ec*'] });
    server.enqueue({ toolCalls: [{ name: 'mcp__fx__add', arguments: { a: 1, b: 2 } }, { name: 'mcp__fx__echo', arguments: { text: 'ping' } }] }, { content: 'done' });
    await r.agent.run('go');
    const names = server.requests[0]!.body.tools.map((t: any) => t.function.name);
    expect(names).toContain('mcp__fx__echo');
    expect(names).not.toContain('mcp__fx__add');
    const results = toolResults(server.requests[1]!).map((t) => t.content);
    expect(results[0]).not.toBe('3');
    expect(results[1]).toBe('ping');
  });
});
