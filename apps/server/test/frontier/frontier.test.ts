/**
 * The frontier CLIs (docs/FRONTIER-CLIS.md) against stand-ins for Claude Code, Codex and Antigravity: they show up
 * as models for admins only, a chat streams through the CLI, its approval is answered in Moon-Pie, each account gets
 * its own CLI home (with every config folder made), a run without a sign-in says how to sign in, and Gemini refuses background (sub-agent) work on a personal plan.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { frontierExtension } from '../../src/frontier/index.js';
import { rawRequest, startTestServer, waitFor, type TestServer } from '../helpers.js';

const FIXTURES = resolve(__dirname, '../../../../packages/harness/test/fixtures/frontier');

/** A launcher for a stand-in: answers `--version` and `login status` like the real program, runs the fake otherwise. */
function launcher(dir: string, name: string, fake: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${name} 9.9.9-test"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\nif [ "$1" = "auth" ]; then if [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then echo '{"loggedIn": true, "authMethod": "claude.ai"}'; exit 0; fi; echo '{"loggedIn": false}'; exit 1; fi\nexec "${process.execPath}" "${join(FIXTURES, fake)}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('frontier CLIs', () => {
  let server: TestServer;
  let bin: string;
  let admin: string;
  let other: string;
  let plain: string;

  beforeAll(async () => {
    bin = mkdtempSync(join(tmpdir(), 'moonpie-frontier-bin-'));
    server = await startTestServer({
      config: {
        frontier: {
          claude: { binary: launcher(bin, 'claude', 'fake-claude.mjs'), models: ['opus'] },
          codex: { binary: launcher(bin, 'codex', 'fake-codex.mjs') },
          gemini: { binary: launcher(bin, 'agy', 'fake-acp.mjs'), args: [] },
        },
      } as never,
      app: { extensions: [frontierExtension()] },
    });
    admin = server.createKey({ name: 'ben', scopes: ['admin', 'llm'] }).key;
    other = server.createKey({ name: 'second admin', scopes: ['admin', 'llm'] }).key;
    plain = server.createKey({ name: 'plain' }).key;
    // Detection runs in the background at start; wait for it.
    await waitFor(async () => ((await server.call('/v1/frontier?refresh=1', { key: admin })).json?.providers ?? []).every((p: { installed: boolean }) => p.installed), 10_000, 'the stand-ins to be found');
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    rmSync(bin, { recursive: true, force: true });
  });

  it('lists the CLIs as models for admins only', async () => {
    const models = (await server.call('/v1/models', { key: admin })).json.data.map((m: { id: string }) => m.id);
    expect(models).toEqual(expect.arrayContaining(['claude-code', 'claude-code:opus', 'codex', 'antigravity']));
    const theirs = (await server.call('/v1/models', { key: plain })).json.data.map((m: { id: string }) => m.id);
    expect(theirs).not.toContain('claude-code');
    expect((await server.call('/v1/frontier', { key: plain })).status).toBe(403);
    const status = (await server.call('/v1/frontier', { key: admin })).json;
    expect(status.providers.find((p: { provider: string }) => p.provider === 'codex')).toMatchObject({ installed: true, version: expect.stringContaining('9.9.9'), sign_in: 'signed_in' });
    expect(status.providers.find((p: { provider: string }) => p.provider === 'gemini').policy).toMatch(/drive/);
  });

  it('asks for a sign-in first, with the steps, when the CLI is not signed in', async () => {
    const res = await server.call('/v1/chat/completions', { key: admin, body: { model: 'claude-code', messages: [{ role: 'user', content: 'hi' }] } });
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.json)).toMatch(/not signed in for your account yet.*Sign in/);
  });

  it('streams a chat through Claude Code and takes its approval in Moon-Pie', async () => {
    // Sign the stand-in Claude Code in: the sign-in check looks for its credentials file in the account's own home.
    const accounts = join(server.home, 'frontier', 'accounts');
    for (const slug of readdirSync(accounts)) writeFileSync(join(accounts, slug, 'home', '.claude', '.credentials.json'), '{}');
    const reply = rawRequest(server.port, '/v1/chat/completions', { key: admin, body: { model: 'claude-code', stream: true, messages: [{ role: 'user', content: 'run echo hi' }] }, headers: { 'x-moonpie-conversation': 'conv-1' } });
    let approval: { id: string; title: string } | undefined;
    await waitFor(async () => {
      approval = (await server.call('/v1/frontier/approvals', { key: admin })).json.approvals[0];
      return approval !== undefined;
    }, 15_000, 'the approval');
    expect(approval!.title).toMatch(/echo hi/);
    // Another account does not see it and cannot answer it.
    expect((await server.call('/v1/frontier/approvals', { key: other })).json.approvals).toEqual([]);
    expect((await server.call(`/v1/frontier/approvals/${approval!.id}`, { key: other, body: { decision: 'allow_once' } })).status).toBe(404);
    expect((await server.call(`/v1/frontier/approvals/${approval!.id}`, { key: admin, body: { decision: 'allow_once' } })).status).toBe(200);
    const done = await reply;
    expect(done.status).toBe(200);
    expect(done.text).toContain('data: [DONE]');
    const content = done.text.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6))).map((chunk) => chunk.choices?.[0]?.delta?.content ?? '').join('');
    expect(content).toContain('done');
    const sessions = (await server.call('/v1/frontier/sessions', { key: admin })).json.data;
    expect(sessions[0]).toMatchObject({ provider: 'claude', vendor_session: 'claude-session-1' });
  }, 30_000);

  it('gives each account its own CLI home', async () => {
    const accounts = join(server.home, 'frontier', 'accounts');
    await server.call('/v1/frontier', { key: other });
    await waitFor(() => existsSync(accounts) && readdirSync(accounts).length >= 1, 5000, 'account homes');
    const homes = readdirSync(accounts);
    expect(new Set(homes).size).toBe(homes.length);
    // Every config folder the CLIs are pointed at exists (Codex refuses to start when CODEX_HOME is missing).
    for (const slug of homes) for (const sub of ['.claude', '.codex', '.gemini']) expect(existsSync(join(accounts, slug, 'home', sub))).toBe(true);
  });

  it('refuses Gemini as a background sub-agent on a personal plan, and lets Codex do it', async () => {
    const gemini = await server.call('/v1/frontier/run', { key: admin, body: { agent: 'gemini', task: 'say hi' } });
    expect(gemini.status).toBe(403);
    expect(gemini.json.error.message).toMatch(/drives it/);
    // A sub-agent's approvals come to the same tray.
    const run = server.call('/v1/frontier/run', { key: admin, body: { agent: 'codex', task: 'list the files' } });
    let approval: { id: string; provider: string; surface: string } | undefined;
    await waitFor(async () => {
      approval = (await server.call('/v1/frontier/approvals', { key: admin })).json.approvals[0];
      return approval !== undefined;
    }, 15_000, 'the approval');
    expect(approval).toMatchObject({ provider: 'codex', surface: 'subagent' });
    expect((await server.call(`/v1/frontier/approvals/${approval!.id}`, { key: admin, body: { decision: 'deny', feedback: 'not now' } })).status).toBe(200);
    const codex = await run;
    expect(codex.status, codex.text).toBe(200);
    expect(codex.json.text).toContain('decision=decline');
    // Its picture is kept for the account that asked.
    const picture = /\((\/v1\/frontier\/files\/[^)]+)\)/.exec(codex.json.text)?.[1];
    expect(picture).toBeTruthy();
    expect((await server.call(picture!, { key: admin })).text).toBe('hello');
    expect((await server.call(picture!, { key: other })).status).toBe(404);
  }, 30_000);

  it('offers the CLIs to MCP clients that may use them', async () => {
    const list = async (key: string): Promise<string[]> => {
      const answer = await server.call('/mcp', { key, method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { accept: 'application/json, text/event-stream' } });
      return (answer.json?.result?.tools ?? []).map((tool: { name: string }) => tool.name);
    };
    expect(await list(admin)).toContain('ask_frontier_agent');
    expect(await list(plain)).not.toContain('ask_frontier_agent');
  });
});
