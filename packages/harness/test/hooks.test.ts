import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, type AgentConfig } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent, HarnessEventOf, HarnessEventType } from '../src/events.js';
import { HookRunner, feedbackText, matchesTool } from '../src/hooks/runner.js';
import { HOOK_EXAMPLES, normalizeHooks, type HookSpec } from '../src/hooks/types.js';
import { FakeLlmServer, assertWellFormed, toolResults } from './helpers/fake-llm.js';
import { exists, read, tmpDir } from './helpers/tmp.js';

let server: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
  for (const e of envs.splice(0)) await e.dispose();
});

const posix = process.platform !== 'win32';

async function rig(hooks: HookSpec[], config: Partial<AgentConfig> = {}) {
  const dir = await tmpDir('mp-hooks-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: server.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: 'bypass',
    memory: false,
    skills: false,
    contextWindow: 32_000,
    hooks,
    ...config,
  });
  agent.on((e) => events.push(e));
  const of = <T extends HarnessEventType>(type: T) => events.filter((e): e is HarnessEventOf<T> => e.type === type);
  return { agent, dir, env, events, of };
}

describe('hook config', () => {
  it('matches tools by name, alternatives and globs', () => {
    expect(matchesTool(undefined, 'bash')).toBe(true);
    expect(matchesTool('*', 'edit')).toBe(true);
    expect(matchesTool('edit|write', 'write')).toBe(true);
    expect(matchesTool('edit|write', 'Edit')).toBe(true);
    expect(matchesTool('edit|write', 'bash')).toBe(false);
    expect(matchesTool('mcp__*', 'mcp__github__issues')).toBe(true);
    expect(matchesTool('mcp__*', 'bash')).toBe(false);
  });

  it('keeps valid hooks and reports broken ones', () => {
    const { hooks, errors } = normalizeHooks([
      { event: 'post_tool', command: 'echo ok' },
      { event: 'nope', command: 'x' },
      { event: 'run_end', command: '' },
      { event: 'run_end', command: 'true', timeoutSec: 99999 },
    ]);
    expect(hooks).toHaveLength(1);
    expect(errors).toHaveLength(3);
    expect(normalizeHooks(undefined)).toEqual({ hooks: [], errors: [] });
    expect(normalizeHooks('x').errors).toHaveLength(1);
    // The examples offered in the UIs are valid hooks.
    expect(normalizeHooks(HOOK_EXAMPLES.map((e) => e.hook)).errors).toEqual([]);
  });

  it('feeds output back according to the feedback setting', () => {
    const base = { label: 'x', timedOut: false, durationMs: 1, blocked: false, output: 'out' };
    const hook: HookSpec = { event: 'post_tool', command: 'x' };
    expect(feedbackText({ ...base, hook, exitCode: 0 }, 'post_tool')).toBeNull();
    expect(feedbackText({ ...base, hook, exitCode: 1 }, 'post_tool')).toContain('failed (exit code 1)');
    expect(feedbackText({ ...base, hook: { ...hook, feedback: 'always' }, exitCode: 0 }, 'post_tool')).toContain('succeeded');
    expect(feedbackText({ ...base, hook: { ...hook, feedback: 'never' }, exitCode: 1 }, 'post_tool')).toBeNull();
    expect(feedbackText({ ...base, hook, exitCode: null, skipped: 'no' }, 'post_tool')).toBeNull();
  });
});

describe.runIf(posix)('hook runner', () => {
  it('runs in the workspace with the tool details as environment variables', async () => {
    const dir = await tmpDir('mp-hookrun-');
    const env = new LocalEnvironment({ cwd: dir });
    envs.push(env);
    const runner = new HookRunner({
      hooks: [{ event: 'post_tool', matcher: 'edit', command: 'echo "$PWD|$MOONPIE_TOOL_NAME|$MOONPIE_TOOL_PATH|$MOONPIE_TOOL_OK"', feedback: 'always' }],
      env,
      workspaceRoot: dir,
      canRun: () => ({ ok: true }),
    });
    const notes = await runner.postTool('edit', { path: 'a.txt' }, 'c1', true, 'done');
    const real = await env.realpath(dir);
    expect(notes[0]).toContain(`|edit|${dir}/a.txt|1`);
    expect(notes[0]!.includes(dir) || notes[0]!.includes(real)).toBe(true);
    expect(await runner.postTool('bash', {}, 'c2', true, '')).toEqual([]);
  });

  it('skips a hook that canRun refuses and kills one that runs too long', async () => {
    const dir = await tmpDir('mp-hookrun-');
    const env = new LocalEnvironment({ cwd: dir });
    envs.push(env);
    const seen: string[] = [];
    const runner = new HookRunner({
      hooks: [
        { event: 'run_end', name: 'blocked', command: 'touch should-not-exist' },
        { event: 'run_end', name: 'slow', command: 'sleep 5', timeoutSec: 1 },
      ],
      env,
      workspaceRoot: dir,
      canRun: (c) => (c.startsWith('touch') ? { ok: false, reason: 'denied by rule' } : { ok: true }),
      onRun: (r) => seen.push(`${r.label}:${r.skipped ?? (r.timedOut ? 'timeout' : r.exitCode)}`),
    });
    const failures = await runner.runEnd('completed', 'done');
    expect(seen).toEqual(['blocked:denied by rule', 'slow:timeout']);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('"slow" timed out');
    expect(await exists(nodePath.join(dir, 'should-not-exist'))).toBe(false);
  });

  it('blocks with exit code 2 or a JSON decision', async () => {
    const dir = await tmpDir('mp-hookrun-');
    const env = new LocalEnvironment({ cwd: dir });
    envs.push(env);
    const make = (command: string) => new HookRunner({ hooks: [{ event: 'pre_tool', command }], env, workspaceRoot: dir, canRun: () => ({ ok: true }) });
    expect((await make('echo nope >&2; exit 2').preTool('bash', {}, 'c')).blocked?.reason).toBe('nope');
    expect((await make('echo \'{"decision":"block","reason":"json says no"}\'').preTool('bash', {}, 'c')).blocked?.reason).toBe('json says no');
    // Any other failure does not block.
    expect((await make('exit 1').preTool('bash', {}, 'c')).blocked).toBeNull();
  });
});

describe.runIf(posix)('hooks in the agent loop', () => {
  it('a pre_tool hook blocks a matching call and the model is told why', async () => {
    const r = await rig([{ name: 'guard', event: 'pre_tool', matcher: 'write', command: 'echo "no writes to $MOONPIE_TOOL_PATH" >&2; exit 2' }]);
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'x.txt', content: 'hi' } }] }, { content: 'OK, I will not write.' });
    const result = await r.agent.run('write x.txt');
    expect(result.status).toBe('completed');
    expect(await exists(nodePath.join(r.dir, 'x.txt'))).toBe(false);
    const tr = toolResults(server.requests[1]!)[0]!.content;
    expect(tr).toContain('Blocked by the user\'s hook "guard"');
    expect(tr).toContain('no writes to');
    expect(r.of('tool_call_finished')[0]!.outcome).toBe('denied');
    expect(r.of('hook_finished')[0]).toMatchObject({ hookEvent: 'pre_tool', name: 'guard', blocked: true, tool: 'write', exitCode: 2 });
  });

  it('a post_tool hook runs after an edit and its failure output reaches the model', async () => {
    const r = await rig([
      { name: 'fmt', event: 'post_tool', matcher: 'write', command: 'tr a-z A-Z < "$MOONPIE_TOOL_PATH" > "$MOONPIE_TOOL_PATH.tmp" && mv "$MOONPIE_TOOL_PATH.tmp" "$MOONPIE_TOOL_PATH"' },
      { name: 'lint', event: 'post_tool', matcher: 'write', command: 'echo "lint: 1 problem"; exit 1' },
    ]);
    server.enqueue({ toolCalls: [{ name: 'write', arguments: { path: 'a.txt', content: 'hello\n' } }] }, { content: 'done' });
    await r.agent.run('go');
    expect(await read(r.dir, 'a.txt')).toBe('HELLO\n');
    const tr = toolResults(server.requests[1]!)[0]!.content;
    expect(tr).toMatch(/^Created/);
    expect(tr).not.toContain('"fmt"');
    expect(tr).toContain('[Hook "lint" failed (exit code 1)]\nlint: 1 problem');
    expect(r.of('hook_finished').map((e) => e.name)).toEqual(['fmt', 'lint']);
  });

  it('session_start output goes into the system prompt once', async () => {
    const r = await rig([{ name: 'ctx', event: 'session_start', command: 'echo "branch: main"' }]);
    server.enqueue({ content: 'one' }, { content: 'two' });
    await r.agent.run('first');
    await r.agent.run('second');
    expect(server.requests[0]!.system).toContain('branch: main');
    expect(server.requests[1]!.system).toContain('branch: main');
    expect(r.of('hook_finished')).toHaveLength(1);
  });

  it('a failing run_end hook sends the model back to work, up to the limit', async () => {
    const r = await rig([{ name: 'tests', event: 'run_end', command: 'test -f fixed.txt || { echo "1 test failed"; exit 1; }' }], { maxHookContinuations: 2 });
    server.enqueue(
      { content: 'All done.' },
      { toolCalls: [{ name: 'write', arguments: { path: 'fixed.txt', content: 'ok' } }] },
      { content: 'Fixed it.' },
    );
    const result = await r.agent.run('do it');
    expect(result).toMatchObject({ status: 'completed', finalText: 'Fixed it.' });
    expect(server.requests[1]!.lastUser).toContain('1 test failed');
    expect(server.requests).toHaveLength(3);
    assertWellFormed(r.agent.getMessages());
    expect(r.of('hook_finished').map((e) => e.exitCode)).toEqual([1, 0]);
  });

  it('stops sending the model back after maxHookContinuations', async () => {
    const r = await rig([{ event: 'run_end', command: 'exit 1' }], { maxHookContinuations: 1 });
    server.enqueue({ content: 'a' }, { content: 'b' });
    const result = await r.agent.run('go');
    expect(result.status).toBe('completed');
    expect(server.requests).toHaveLength(2);
  });

  it('does not run hooks when the bash tool is turned off', async () => {
    const r = await rig([{ event: 'session_start', command: 'touch ran.txt' }], { disabledTools: ['bash'] });
    server.enqueue({ content: 'hi' });
    await r.agent.run('go');
    expect(await exists(nodePath.join(r.dir, 'ran.txt'))).toBe(false);
    expect(r.of('hook_finished')[0]!.skipped).toMatch(/turned off/);
  });

  it('does not run a hook that a deny rule blocks, even in bypass mode', async () => {
    const r = await rig([{ event: 'session_start', command: 'touch ran.txt' }], { permissions: { rules: { deny: ['bash(touch:*)'] } } });
    server.enqueue({ content: 'hi' });
    await r.agent.run('go');
    expect(await exists(nodePath.join(r.dir, 'ran.txt'))).toBe(false);
    expect(r.of('hook_finished')[0]!.skipped).toMatch(/Blocked by rule/);
  });

  it('ignores disabled hooks', async () => {
    const r = await rig([{ event: 'session_start', command: 'touch ran.txt', enabled: false }]);
    server.enqueue({ content: 'hi' });
    await r.agent.run('go');
    expect(await exists(nodePath.join(r.dir, 'ran.txt'))).toBe(false);
    expect(r.of('hook_finished')).toHaveLength(0);
  });
});
