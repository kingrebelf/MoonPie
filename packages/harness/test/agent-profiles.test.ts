import nodePath from 'node:path';
import { AgentProfileListSchema, BUILTIN_AGENT_PROFILES, mergeAgentProfiles, profileAllowsTool, profilePermissionMode, type AgentProfile } from '@moonpie/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { agentTool, createAgentTool } from '../src/tools/index.js';
import { FakeLlmServer, toolResults, type RecordedRequest } from './helpers/fake-llm.js';
import { exists, read, tmpDir, write } from './helpers/tmp.js';

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

async function rig(config: Partial<AgentConfig> = {}, files: Record<string, string> = {}) {
  const dir = await tmpDir('mp-profiles-');
  for (const [rel, content] of Object.entries(files)) await write(dir, rel, content);
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'parent-model', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: 'bypass',
    memory: false,
    skills: false,
    contextWindow: 32_000,
    ...config,
  });
  agent.on((e) => events.push(e));
  return { agent, dir, events, of: <T extends HarnessEventType>(type: T) => events.filter((e): e is HarnessEventOf<T> => e.type === type) };
}

const isChild = (req: RecordedRequest) => req.system.includes('running as a sub-agent');
const toolNames = (req: RecordedRequest): string[] => (req.body.tools ?? []).map((t: any) => t.function.name);
const toolSpec = (req: RecordedRequest, name: string): any => (req.body.tools ?? []).find((t: any) => t.function.name === name);

/** Parent delegates once with `args`, then echoes the tool result; the child follows `child`. */
function delegate(args: Record<string, unknown>, child: (req: RecordedRequest, results: { content: string }[]) => any, tool = 'agent'): void {
  server.responder = (req) => {
    const results = toolResults(req);
    if (!isChild(req)) return results.length === 0 ? { toolCalls: [{ name: tool, arguments: args }] } : { content: `parent got: ${results[0]!.content}` };
    return child(req, results);
  };
}

describe('profile helpers (@moonpie/shared)', () => {
  it('validates names, drops duplicates and keeps built-ins replaceable', () => {
    const parsed = AgentProfileListSchema.parse([
      { name: 'Docs', description: 'first' },
      { name: 'docs', description: 'second', tools: ['read'], max_turns: 5 },
    ]);
    expect(parsed).toEqual([{ name: 'docs', description: 'second', tools: ['read'], permission_mode: 'inherit', max_turns: 5 }]);
    expect(AgentProfileListSchema.safeParse([{ name: 'bad name!' }]).success).toBe(false);
    expect(AgentProfileListSchema.safeParse([{ name: 'x', max_turns: 0 }]).success).toBe(false);
    expect(AgentProfileListSchema.safeParse([{ name: 'x', permission_mode: 'bypass' }]).success).toBe(false);

    const merged = mergeAgentProfiles([{ name: 'coder', description: 'mine', permission_mode: 'ask' }]);
    expect(merged.map((p) => p.name)).toEqual(['reviewer', 'researcher', 'coder']);
    expect(merged.find((p) => p.name === 'coder')!.description).toBe('mine');
    expect(mergeAgentProfiles([], { builtins: false })).toEqual([]);
  });

  it('never raises the permission mode above the parent', () => {
    expect(profilePermissionMode({ permission_mode: 'inherit' }, 'bypass')).toBe('bypass');
    expect(profilePermissionMode({ permission_mode: 'auto' }, 'ask')).toBe('ask');
    expect(profilePermissionMode({ permission_mode: 'ask' }, 'bypass')).toBe('ask');
    expect(profilePermissionMode({ permission_mode: 'read-only' }, 'bypass')).toBe('auto');
    expect(profilePermissionMode({ permission_mode: 'read-only' }, 'ask')).toBe('ask');
    // Plan mode (docs/PLAN-MODE.md) is never lifted by a profile.
    expect(profilePermissionMode({ permission_mode: 'auto' }, 'plan')).toBe('plan');
    expect(profilePermissionMode({ permission_mode: 'read-only' }, 'plan')).toBe('plan');
    expect(profilePermissionMode({ permission_mode: 'inherit' }, 'plan')).toBe('plan');
  });

  it('matches allow-list entries exactly or by prefix', () => {
    expect(profileAllowsTool(undefined, 'write')).toBe(true);
    expect(profileAllowsTool([], 'write')).toBe(true);
    expect(profileAllowsTool(['read', 'mcp__github__*'], 'mcp__github__issues')).toBe(true);
    expect(profileAllowsTool(['read', 'mcp__github__*'], 'write')).toBe(false);
  });
});

describe('agent tool: profiles', () => {
  it('lists the built-in and custom profiles in the tool description and schema', async () => {
    const r = await rig({ agentProfiles: [{ name: 'docs', description: 'Writes documentation.', permission_mode: 'inherit' }] });
    server.responder = () => ({ content: 'ok' });
    await r.agent.run('hi');
    const spec = toolSpec(server.requests[0]!, 'agent');
    for (const p of [...BUILTIN_AGENT_PROFILES.map((b) => b.name), 'docs']) expect(spec.function.description).toContain(`- ${p}`);
    expect(spec.function.description).toContain('Writes documentation.');
    expect(spec.function.parameters.properties.profile.description).toContain('reviewer, researcher, coder, docs');
    expect(toolSpec(server.requests[0]!, 'batch').function.parameters.properties.tasks.items.properties.profile).toBeDefined();
    expect(r.agent.getAgentProfiles().map((p) => p.name)).toEqual(['reviewer', 'researcher', 'coder', 'docs']);
  });

  it('describes no profiles when built-ins are off and none are configured', async () => {
    const r = await rig({ builtinAgentProfiles: false });
    server.responder = () => ({ content: 'ok' });
    await r.agent.run('hi');
    expect(toolSpec(server.requests[0]!, 'agent').function.description).toBe(agentTool.description);
    expect(createAgentTool([{ name: 'a', description: 'b' }]).description).toContain('- a: b');
  });

  it('runs a profile with its own model, tool allow-list, instructions and turn limit', async () => {
    const profile: AgentProfile = {
      name: 'scout',
      description: 'Looks around.',
      model: 'small-model',
      tools: ['read', 'ls', 'grep', 'nonexistent_tool'],
      permission_mode: 'inherit',
      system_prompt: 'SCOUT-INSTRUCTIONS: only look, never touch.',
      max_turns: 2,
    };
    const r = await rig({ agentProfiles: [profile], contextWindowFor: (m) => (m === 'small-model' ? 8192 : undefined) }, { 'a.txt': 'hello\n' });
    delegate({ prompt: 'look at a.txt', description: 'look', profile: 'Scout' }, (_req, results) =>
      // Never finishes: keeps calling tools, so the turn limit stops it.
      ({ toolCalls: [{ name: 'read', arguments: { path: 'a.txt', offset: results.length + 1 } }] }),
    );
    const result = await r.agent.run('go');
    expect(result.status).toBe('completed');

    const child = server.requests.filter(isChild);
    expect(child).toHaveLength(2); // max_turns: 2
    expect(child[0]!.body.model).toBe('small-model');
    expect(server.requests.filter((q) => !isChild(q)).every((q) => q.body.model === 'parent-model')).toBe(true);
    expect(toolNames(child[0]!).sort()).toEqual(['grep', 'ls', 'read']);
    expect(child[0]!.system).toContain('# Sub-agent profile: scout');
    expect(child[0]!.system).toContain('SCOUT-INSTRUCTIONS');

    const started = r.of('subagent_started')[0]!;
    expect(started).toMatchObject({ profile: 'scout', model: 'small-model', description: 'look' });
    expect(r.of('subagent_finished')[0]).toMatchObject({ status: 'max_turns' });
    const finished = r.of('tool_call_finished').find((e) => e.name === 'agent')!;
    expect(finished.meta).toMatchObject({ profile: 'scout', status: 'max_turns' });
  });

  it('answers an unknown profile with the list of profiles, without starting a sub-agent', async () => {
    const r = await rig();
    delegate({ prompt: 'x', profile: 'wizard' }, () => ({ content: 'never' }));
    const result = await r.agent.run('go');
    expect(result.finalText).toMatch(/Unknown sub-agent profile "wizard"\. Available profiles: reviewer, researcher, coder\./);
    expect(r.of('subagent_started')).toHaveLength(0);
    expect(server.requests.filter(isChild)).toHaveLength(0);
  });

  it('read-only profiles cannot write, even when the parent is in bypass mode', async () => {
    const r = await rig({}, { 'code.ts': 'let x = 1;\n' });
    delegate({ prompt: 'review code.ts', profile: 'reviewer' }, (req, results) => {
      if (results.length === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'cat code.ts' } }] };
      if (results.length === 1) return { toolCalls: [{ name: 'bash', arguments: { command: 'touch hacked.txt' } }] };
      if (results.length === 2) return { toolCalls: [{ name: 'write', arguments: { path: 'hacked2.txt', content: 'x' } }] };
      return { content: `findings: ${results.map((x) => x.content.slice(0, 60)).join(' | ')}` };
    });
    await r.agent.run('go');
    const child = server.requests.filter(isChild);
    // Write tools are not even offered.
    expect(toolNames(child[0]!)).not.toContain('write');
    expect(toolNames(child[0]!)).not.toContain('edit');
    expect(toolNames(child[0]!)).toContain('bash');
    const results = toolResults(child.at(-1)!);
    expect(results[0]!.content).toContain('let x = 1;');
    expect(results[1]!.content).toMatch(/Permission denied: this sub-agent runs with the read-only profile "reviewer"/);
    expect(results[2]!.content).toMatch(/Unknown tool "write"/);
    expect(await exists(nodePath.join(r.dir, 'hacked.txt'))).toBe(false);
    expect(await exists(nodePath.join(r.dir, 'hacked2.txt'))).toBe(false);
  });

  it('caps the permission mode below the parent: an "ask" profile asks under an "auto" parent', async () => {
    const asked: string[] = [];
    const r = await rig({
      permissionMode: 'auto',
      agentProfiles: [{ name: 'careful', description: 'Asks first.', permission_mode: 'ask' }],
      onPermissionRequest: (req) => (asked.push(req.summary), { decision: 'allow_once' }),
    });
    server.responder = (req) => {
      const results = toolResults(req);
      if (!isChild(req)) {
        if (results.length === 0) return { toolCalls: [{ name: 'write', arguments: { path: 'parent.txt', content: 'p' } }] };
        if (results.length === 1) return { toolCalls: [{ name: 'agent', arguments: { prompt: 'write child.txt', profile: 'careful' } }] };
        return { content: 'done' };
      }
      return results.length === 0 ? { toolCalls: [{ name: 'write', arguments: { path: 'child.txt', content: 'c' } }] } : { content: 'wrote' };
    };
    await r.agent.run('go');
    expect(asked).toEqual(['Write child.txt (1 line)']); // the parent's own write ran without asking
    expect(await read(r.dir, 'child.txt')).toBe('c');
    expect(await read(r.dir, 'parent.txt')).toBe('p');
    expect(server.requests.filter(isChild)[0]!.system).toMatch(/ask/i);
  });

  it('batch runs each task with its own profile', async () => {
    const r = await rig({ agentProfiles: [{ name: 'lister', description: 'Lists files.', tools: ['ls'], permission_mode: 'inherit' }] });
    server.responder = (req) => {
      const results = toolResults(req);
      if (!isChild(req)) {
        if (results.length === 0) {
          return { toolCalls: [{ name: 'batch', arguments: { tasks: [{ prompt: 'one', profile: 'lister' }, { prompt: 'two' }, { prompt: 'three', profile: 'nope' }] } }] };
        }
        return { content: results[0]!.content };
      }
      return { content: `tools=${toolNames(req).length}` };
    };
    const result = await r.agent.run('go');
    expect(result.finalText).toContain('2/3 tasks completed');
    expect(result.finalText).toContain('## Task 1 [lister] — completed\ntools=1');
    expect(result.finalText).toMatch(/## Task 3 \[nope\] — error\nUnknown sub-agent profile "nope"/);
    expect(r.of('subagent_started').map((e) => e.profile ?? null)).toEqual(expect.arrayContaining(['lister', null]));
  });
});
