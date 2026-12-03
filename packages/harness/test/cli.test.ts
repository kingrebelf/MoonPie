import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { exists, read, tmpDir, write } from './helpers/tmp.js';

let server: FakeLlmServer;
let ws: string;
let data: string;
beforeEach(async () => {
  server = await new FakeLlmServer().start();
  ws = await tmpDir('mp-cli-ws-');
  data = await tmpDir('mp-cli-data-');
});
afterEach(async () => {
  await server.close();
});

async function cli(args: string[], stdinText?: string): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (d) => (out += d));
  stderr.on('data', (d) => (err += d));
  const stdin = stdinText !== undefined ? Readable.from([stdinText]) : Readable.from([]);
  const code = await runCli(args, { stdout, stderr, stdin: stdin as never });
  return { code, out, err };
}
const base = () => ['--base-url', server.url, '--model', 'fake', '--cwd', ws, '--data-dir', data];

describe('moonpie-agent CLI', () => {
  it('prints help and version and validates arguments', async () => {
    const help = await cli(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('--permission-mode <mode>');
    expect(help.out).toContain('--batch <file.jsonl>');
    expect((await cli(['--version'])).out.trim()).toBe('0.1.0');
    expect((await cli(['--bogus'])).code).toBe(2);
    const noUrl = await cli(['-p', 'x', '--model', 'm', '--data-dir', data]);
    expect(noUrl.code).toBe(2);
    expect(noUrl.err).toContain('--base-url is required');
    expect((await cli([...base(), '-p', 'x', '--permission-mode', 'yolo'])).err).toContain('must be plan, ask, auto or bypass');
    expect((await cli(['--base-url', server.url, '--model', 'm', '--data-dir', data, '--cwd', '/definitely/not/here', '-p', 'x'])).err).toContain('not a directory');
    expect((await cli([...base()])).err).toContain('The prompt is empty');
  });

  it('runs a one-shot task, streams the answer and saves a session', async () => {
    server.responder = (req) => {
      if (req.system.startsWith('You write short titles')) return { content: 'Greeting File' };
      return toolResults(req).length === 0 ? { content: 'Writing it.', toolCalls: [{ name: 'write', arguments: { path: 'hi.txt', content: 'hi' } }] } : { content: 'Created hi.txt.' };
    };
    const r = await cli([...base(), '-p', 'create hi.txt', '--permission-mode', 'auto']);
    expect(r.code).toBe(0);
    expect(await read(ws, 'hi.txt')).toBe('hi');
    expect(r.out).toBe('Writing it.\nCreated hi.txt.\n');
    expect(r.err).toContain('* Write hi.txt (1 line)');
    expect(r.err).toMatch(/\[completed: 2 turns, \d+ prompt \+ \d+ completion tokens, session ses_/);

    const list = await cli(['--list-sessions', '--data-dir', data]);
    expect(list.out).toContain('Greeting File');
    const id = /^(ses_\w+)/.exec(list.out)![1]!;

    server.responder = (req) => ({ content: `messages: ${req.body.messages.length}` });
    const resumed = await cli([...base(), '-p', 'and now?', '--resume', id]);
    expect(resumed.out.trim()).toBe('messages: 6'); // system + 4 saved + the new prompt
    expect((await cli([...base(), '-p', 'x', '--resume', 'ses_missing'])).err).toContain('No session with id');
  });

  it('reads the prompt from stdin and supports --quiet and --no-session', async () => {
    server.enqueue({ content: 'The answer.' });
    const r = await cli([...base(), '--quiet', '--no-session'], 'question from a pipe\n');
    expect(r.code).toBe(0);
    expect(r.out).toBe('The answer.\n');
    expect(server.requests[0]!.lastUser).toBe('question from a pipe');
    expect(await exists(nodePath.join(data, 'sessions'))).toBe(false);
  });

  it('denies approval-requiring actions when there is no terminal, telling the model why', async () => {
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'rm -rf build' } }] }, { content: 'I need approval to delete build.' });
    await write(ws, 'build/x', '1');
    const r = await cli([...base(), '-p', 'clean up', '--permission-mode', 'auto']);
    expect(r.code).toBe(0);
    expect(await exists(nodePath.join(ws, 'build/x'))).toBe(true);
    expect(toolResults(server.requests[1]!)[0]!.content).toContain('No interactive approval is available');
    expect(r.err).toContain('denied');
  });

  it('applies --allow, --deny, --disable-tool, --system and model flags', async () => {
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'rm -rf build' } }, { name: 'bash', arguments: { command: 'echo blocked' } }] }, { content: 'done' });
    await write(ws, 'build/x', '1');
    const r = await cli([
      ...base(), '-p', 'go', '--permission-mode', 'ask', '--allow', 'bash(rm -rf build)', '--deny', 'bash(echo:*)', '--disable-tool', 'web_fetch', '--disable-tool', 'batch',
      '--system', 'EXTRA-SYSTEM-TEXT', '--temperature', '0.1', '--max-tokens', '512', '--extra-body', '{"top_k": 7}', '--api-key', 'sk-cli', '--max-turns', '5',
    ]);
    expect(r.code).toBe(0);
    expect(await exists(nodePath.join(ws, 'build'))).toBe(false);
    const req = server.requests[0]!;
    expect(req.body).toMatchObject({ temperature: 0.1, max_tokens: 512, top_k: 7 });
    expect(req.headers.authorization).toBe('Bearer sk-cli');
    expect(req.system).toContain('EXTRA-SYSTEM-TEXT');
    const names = req.body.tools.map((t: any) => t.function.name);
    expect(names).not.toContain('web_fetch');
    expect(names).not.toContain('batch');
    expect(toolResults(server.requests[1]!)[1]!.content).toMatch(/Blocked by rule bash\(echo:\*\)/);
    expect((await cli([...base(), '-p', 'x', '--extra-body', '{nope'])).err).toContain('--extra-body must be valid JSON');
  });

  it('--json emits one event per line', async () => {
    server.enqueue({ content: 'hello' });
    const r = await cli([...base(), '-p', 'hi', '--json', '--no-session']);
    const events = r.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toContain('text_delta');
    expect(events.at(-1)).toMatchObject({ type: 'status_changed', status: 'done' });
    expect(events.every((e) => typeof e.seq === 'number' && typeof e.agentId === 'string')).toBe(true);
  });

  it('exits non-zero when the model fails', async () => {
    server.responder = () => ({ status: 400, errorBody: { error: { message: 'no such model' } } });
    const r = await cli([...base(), '-p', 'hi', '--no-session']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('no such model');
  });

  it('runs a batch file in parallel and prints one result line per task in order', async () => {
    await fs.mkdir(nodePath.join(ws, 'sub'));
    const batch = nodePath.join(ws, 'tasks.jsonl');
    await fs.writeFile(
      batch,
      [
        '{"id": "one", "prompt": "task one 80"}',
        '# a comment',
        '{"prompt": "task two 10", "label": "Second"}',
        '',
        'plain text line 40',
        '{"id": "four", "prompt": "task four 20", "cwd": "sub"}',
        '{"id": "bad", "prompt": "task FAIL 5"}',
      ].join('\n'),
    );
    server.responder = async (req) => {
      const delay = Number(/(\d+)$/.exec(req.lastUser)?.[1] ?? 0);
      if (req.lastUser.includes('FAIL')) return { status: 400, errorBody: { error: { message: 'bad task' } }, delayMs: delay };
      if (req.lastUser.includes('four') && toolResults(req).length === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'pwd' } }], delayMs: delay };
      const results = toolResults(req);
      return { content: results.length ? `cwd=${results[0]!.content}` : `done: ${req.lastUser}`, delayMs: delay };
    };
    const r = await cli([...base(), '--batch', batch, '--concurrency', '3', '--permission-mode', 'bypass']);
    expect(r.code).toBe(1); // one task failed
    const lines = r.out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.id, l.state])).toEqual([['one', 'done'], ['task-2', 'done'], ['task-3', 'done'], ['four', 'done'], ['bad', 'failed']]);
    expect(lines[0].text).toBe('done: task one 80');
    expect(lines[2].text).toBe('done: plain text line 40');
    expect(lines[3].text).toBe(`cwd=${nodePath.join(ws, 'sub')}`);
    expect(lines[4].error).toContain('bad task');
    expect(lines[0].usage.requests).toBe(1);
    expect(server.maxActive).toBe(3);
    expect(r.err).toContain('[one] queued -> running');
    expect(r.err).toMatch(/Batch finished: 4 done, 1 failed, 0 cancelled/);

    const empty = nodePath.join(ws, 'empty.jsonl');
    await fs.writeFile(empty, '\n# nothing\n');
    expect((await cli([...base(), '--batch', empty])).err).toContain('contains no tasks');
    expect((await cli([...base(), '--batch', nodePath.join(ws, 'missing.jsonl')])).err).toContain('Could not read --batch file');
    await fs.writeFile(empty, '{"id": "x"}\n');
    expect((await cli([...base(), '--batch', empty])).err).toContain('each line needs a "prompt" string');
  });

  it('loads MCP servers from --mcp-config', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
    const cfg = nodePath.join(ws, 'mcp.json');
    await fs.writeFile(cfg, JSON.stringify({ servers: [{ name: 'fx', transport: 'stdio', command: process.execPath, args: [fixture] }] }));
    server.enqueue({ toolCalls: [{ name: 'mcp__fx__echo', arguments: { text: 'via cli' } }] }, { content: 'ok' });
    const r = await cli([...base(), '-p', 'use mcp', '--permission-mode', 'auto', '--mcp-config', cfg, '--no-session']);
    expect(r.code).toBe(0);
    expect(r.err).toContain('mcp fx: connected, 6 tools');
    expect(toolResults(server.requests[1]!)[0]!.content).toBe('via cli');
  });

  it('the installed bin script works as a real process (needs a build)', async (t) => {
    const bin = fileURLToPath(new URL('../bin/moonpie-agent', import.meta.url));
    if (!existsSync(fileURLToPath(new URL('../dist/cli/main.js', import.meta.url)))) return t.skip();
    server.enqueue({ toolCalls: [{ name: 'bash', arguments: { command: 'echo from-bin > out.txt' } }] }, { content: 'Finished.' });
    const child = spawn(process.execPath, [bin, ...base(), '-p', 'run it', '--permission-mode', 'bypass', '--no-session'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(err).toContain('* Run: echo from-bin > out.txt');
    expect(code).toBe(0);
    expect(out).toBe('Finished.\n');
    expect(await read(ws, 'out.txt')).toBe('from-bin\n');
  });
});
