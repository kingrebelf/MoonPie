import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '../src/events.js';
import { FrontierAgent, frontierSessionOf, type FrontierAgentConfig } from '../src/frontier/agent.js';
import { ClaudeCodeDriver } from '../src/frontier/claude.js';
import { CodexDriver } from '../src/frontier/codex.js';
import { frontierContext } from '../src/frontier/context.js';
import { frontierModels, frontierSignIn, parseAgyModels } from '../src/frontier/detect.js';
import type { FrontierEvent, FrontierProvider } from '../src/frontier/types.js';
import { resumeCommand } from '../src/frontier/types.js';

const here = nodePath.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => nodePath.join(here, 'fixtures', 'frontier', name);
const FAKES: Record<FrontierProvider, string[]> = {
  claude: [fixture('fake-claude.mjs')],
  codex: [fixture('fake-codex.mjs'), 'app-server'],
  gemini: [fixture('fake-acp.mjs'), 'acp'],
};

function rig(provider: FrontierProvider, extra: Partial<FrontierAgentConfig> = {}): { agent: FrontierAgent; events: HarnessEvent[] } {
  const events: HarnessEvent[] = [];
  const [script, ...args] = FAKES[provider];
  const agent = new FrontierAgent({
    provider,
    // The fake CLIs are node scripts: run node with the script as the first argument.
    driver: { binary: process.execPath, args: provider === 'claude' ? [script!] : [script!, ...args], cwd: mkdtempSync(nodePath.join(tmpdir(), 'frontier-')), systemAppend: 'You are in Moon-Pie.' },
    permissionMode: 'ask',
    onEvent: (event) => events.push(event),
    ...extra,
  });
  return { agent, events };
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const ofType = <T extends HarnessEvent['type']>(events: HarnessEvent[], type: T): Extract<HarnessEvent, { type: T }>[] => events.filter((e) => e.type === type) as Extract<HarnessEvent, { type: T }>[];

describe('Claude Code driver', () => {
  it('streams text and thinking, puts the Bash approval to Moon-Pie, and records the CLI session', async () => {
    const { agent, events } = rig('claude');
    const run = agent.run('list files');
    await until(() => ofType(events, 'permission_requested').length === 1);
    const ask = ofType(events, 'permission_requested')[0]!;
    expect(ask.summary).toBe('Run: echo hi');
    expect(ask.risk).toBe('exec');
    expect(ask.toolCallId).toBe('tool-1');
    expect(agent.resolvePermission(ask.requestId, { decision: 'allow_once' })).toBe(true);
    const result = await run;
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('mode=default done');
    expect(ofType(events, 'thinking_delta').map((e) => e.text).join('')).toBe('hmm');
    expect(ofType(events, 'tool_call_started')[0]).toMatchObject({ toolCallId: 'tool-1', name: 'Bash', summary: 'Run: echo hi' });
    expect(ofType(events, 'tool_call_finished')[0]).toMatchObject({ toolCallId: 'tool-1', ok: true, output: 'hi' });
    expect(agent.vendorSessionId).toBe('claude-session-1');
    expect(agent.contextWindow).toBe(1_000_000);
    // The transcript keeps the CLI session id, so a reloaded session resumes the same conversation.
    expect(frontierSessionOf(agent.getMessages(), 'claude')).toBe('claude-session-1');
    const roles = agent.getMessages().map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant']);
    await agent.dispose();
  });

  it('a denial reaches the CLI with the person\'s words, and a mode change relaunches on the same session', async () => {
    const { agent, events } = rig('claude');
    const first = agent.run('go');
    await until(() => ofType(events, 'permission_requested').length === 1);
    agent.resolvePermission(ofType(events, 'permission_requested')[0]!.requestId, { decision: 'deny', feedback: 'not now' });
    const result = await first;
    expect(result.finalText).toContain('skipped');
    expect(ofType(events, 'tool_call_finished')[0]!.output).toContain('not now');
    agent.setPermissionMode('auto');
    const second = agent.run('again');
    await until(() => ofType(events, 'permission_requested').length === 2);
    agent.resolvePermission(ofType(events, 'permission_requested')[1]!.requestId, { decision: 'allow_always' });
    expect((await second).finalText).toContain('mode=acceptEdits');
    await agent.dispose();
  });

  it('auto-decides through the host policy without asking', async () => {
    const { agent, events } = rig('claude', { autoDecide: () => 'allow_once' });
    const result = await agent.run('go');
    expect(result.finalText).toContain('done');
    expect(ofType(events, 'permission_requested')).toHaveLength(0);
    expect(ofType(events, 'permission_resolved')[0]).toMatchObject({ decision: 'allow_once' });
    await agent.dispose();
  });

  it('interrupts a running turn', async () => {
    const { agent } = rig('claude');
    const run = agent.run('hang please');
    await new Promise((resolve) => setTimeout(resolve, 300));
    agent.abort();
    const result = await run;
    expect(result.status).toBe('aborted');
    await agent.dispose();
  });

  it('builds the launch arguments Claude Code expects', () => {
    const driver = new ClaudeCodeDriver({ binary: 'claude', cwd: '/w', approvals: 'bypass', model: 'opus', resume: 'abc', mcpServers: [{ name: 'moonpie', url: 'http://x/mcp', headers: { Authorization: 'Bearer k' } }] });
    const args = driver.launchArgs();
    expect(args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--allow-dangerously-skip-permissions', '--resume', 'abc', '--model', 'opus']));
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { moonpie: { type: 'http', url: 'http://x/mcp', headers: { Authorization: 'Bearer k' } } } });
  });
});

describe('Codex driver', () => {
  it('runs a turn over app-server: approval, command output, a picture, usage', async () => {
    const images: Extract<FrontierEvent, { type: 'image' }>[] = [];
    const { agent, events } = rig('codex', { onImage: (image) => images.push(image) });
    const run = agent.run('look around');
    await until(() => ofType(events, 'permission_requested').length === 1);
    const ask = ofType(events, 'permission_requested')[0]!;
    expect(ask.summary).toBe('Run: ls');
    expect(ask.reason).toBe('list files');
    agent.resolvePermission(ask.requestId, { decision: 'allow_always' });
    const result = await run;
    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('decision=acceptForSession');
    expect(ofType(events, 'tool_call_progress')[0]!.chunk).toBe('a.txt\n');
    expect(images[0]).toMatchObject({ data: 'aGVsbG8=', prompt: 'a cat' });
    expect(agent.contextWindow).toBe(400_000);
    expect(agent.vendorSessionId).toBe('thread-1');
    await agent.dispose();
  });

  it('maps approval modes to Codex policies and passes Moon-Pie\'s MCP server and instructions', () => {
    const driver = new CodexDriver({ binary: 'codex', cwd: '/w', approvals: 'ask', systemAppend: 'hello', mcpServers: [{ name: 'moonpie', url: 'http://x/mcp', headers: { Authorization: 'Bearer k' } }] });
    expect(driver.threadParams()).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', developerInstructions: 'hello', config: { 'mcp_servers.moonpie': { url: 'http://x/mcp', http_headers: { Authorization: 'Bearer k' } } } });
    expect(new CodexDriver({ binary: 'codex', cwd: '/w', approvals: 'plan' }).threadParams()).toMatchObject({ sandbox: 'read-only' });
  });
});

describe('ACP driver (Antigravity)', () => {
  it('runs a prompt, picks the matching permission option, and switches the model', async () => {
    const { agent, events } = rig('gemini', { driver: { binary: process.execPath, args: [fixture('fake-acp.mjs')], cwd: tmpdir(), model: 'gemini-4-argon' } });
    const run = agent.run('write notes');
    await until(() => ofType(events, 'permission_requested').length === 1);
    const ask = ofType(events, 'permission_requested')[0]!;
    expect(ask.summary).toBe('Write notes.md');
    expect(ask.risk).toBe('write');
    agent.resolvePermission(ask.requestId, { decision: 'allow_always' });
    const result = await run;
    expect(result.finalText).toBe('option=always');
    expect(ofType(events, 'thinking_delta')[0]!.text).toBe('pondering');
    expect(ofType(events, 'tool_call_finished')[0]).toMatchObject({ ok: true, output: 'picked always' });
    await agent.dispose();
  });

  it('resumes with session/load without replaying the old conversation as new text', async () => {
    const { agent, events } = rig('gemini', { resume: 'old-session', driver: { binary: process.execPath, args: [fixture('fake-acp.mjs')], cwd: tmpdir() } });
    const run = agent.run('continue');
    await until(() => ofType(events, 'permission_requested').length === 1);
    agent.resolvePermission(ofType(events, 'permission_requested')[0]!.requestId, { decision: 'deny' });
    const result = await run;
    expect(result.finalText).toBe('option=no');
    expect(ofType(events, 'text_delta').map((e) => e.text).join('')).not.toContain('OLD HISTORY');
    expect(agent.vendorSessionId).toBe('old-session');
    await agent.dispose();
  });

  it('cancels with session/cancel', async () => {
    const { agent } = rig('gemini', { driver: { binary: process.execPath, args: [fixture('fake-acp.mjs')], cwd: tmpdir() } });
    const run = agent.run('hang');
    await new Promise((resolve) => setTimeout(resolve, 300));
    agent.abort();
    expect((await run).status).toBe('aborted');
    await agent.dispose();
  });
});

describe('frontier helpers', () => {
  it('opens the CLI on the same session in a terminal', () => {
    expect(resumeCommand('claude', 'claude', 'abc')).toEqual(['claude', '--resume', 'abc']);
    expect(resumeCommand('codex', 'codex', 't1')).toEqual(['codex', 'resume', 't1']);
    expect(resumeCommand('gemini', 'agy', null)).toEqual(['agy']);
  });

  it('tells the CLI how to reach local agents through Moon-Pie\'s MCP tools', () => {
    const text = frontierContext({ provider: 'claude', surface: 'chat', mcpServerName: 'moonpie', otherFrontier: ['codex'] });
    expect(text).toContain('mcp__moonpie__run_local_agent');
    expect(text).toContain('Codex');
    expect(frontierContext({ provider: 'codex', surface: 'live', mcpServerName: 'moonpie' })).toContain('moonpie.run_local_agent');
  });

  it('asks a chat CLI to answer in the chat, not in a file that waits for approval', () => {
    expect(frontierContext({ provider: 'gemini', surface: 'chat' })).toContain('Write your answer straight into this conversation');
    expect(frontierContext({ provider: 'gemini', surface: 'agent' })).not.toContain('Write your answer straight into this conversation');
  });

  it('reads Antigravity\'s sign-in past its keyring log line', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'agy-'));
    const agy = nodePath.join(dir, 'agy');
    writeFileSync(agy, `#!/bin/sh\necho "W1219 17:34:59.180857 1 composite_token_storage.go:905] Failed to load stored token from keyring, falling back to file" >&2\nif [ -f "$HOME/signed" ]; then echo "Signed in as ben"; exit 0; fi\necho "Error: not signed in; run 'agy login' to sign in"; exit 1\n`);
    chmodSync(agy, 0o755);
    expect(await frontierSignIn('gemini', agy, { ...process.env, HOME: dir })).toEqual({ state: 'signed_out', detail: 'Not signed in' });
    writeFileSync(nodePath.join(dir, 'signed'), '');
    expect(await frontierSignIn('gemini', agy, { ...process.env, HOME: dir })).toEqual({ state: 'signed_in', detail: 'Signed in as ben' });
  });

  it('lists each CLI\'s own models', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'cli-models-'));
    expect((await frontierModels('claude', '/x/claude', { HOME: dir })).map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect((await frontierModels('claude', '/x/claude', { HOME: dir }))[1]).toMatchObject({ label: 'Opus 5.5', context: 1_000_000 });
    mkdirSync(nodePath.join(dir, '.codex'));
    writeFileSync(nodePath.join(dir, '.codex', 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-b', display_name: 'GPT-B', visibility: 'list', priority: 2, context_window: 272000 },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hide', priority: 1 },
      { slug: 'gpt-a', display_name: 'GPT-A', visibility: 'list', priority: 1, description: 'Fast' },
    ] }));
    expect(await frontierModels('codex', '/x/codex', { HOME: dir })).toEqual([{ id: 'gpt-a', label: 'GPT-A', description: 'Fast' }, { id: 'gpt-b', label: 'GPT-B', context: 272000 }]);
    expect(await frontierModels('codex', '/x/codex', { HOME: dir, CODEX_HOME: nodePath.join(dir, 'none') })).toEqual([]);
    expect(parseAgyModels('gemini-3.5-pro  1M tokens  Most capable\n')).toEqual([{ id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro', context: 1_000_000 }]);
    expect(parseAgyModels('Fetching available models...\n  gemini-3.5-pro - Most capable\n* gemini-3.5-flash (default)\nW1219 12:00:00.1 x.go:1] noise\n').map((m) => m.id)).toEqual(['gemini-3.5-pro', 'gemini-3.5-flash']);
  });
});
