import { z } from 'zod';
import { sleep } from '../util/async.js';
import { clip, truncateMiddle } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;

function offsets(state: Map<string, unknown>): Map<string, number> {
  let m = state.get('bash.offsets') as Map<string, number> | undefined;
  if (!m) {
    m = new Map();
    state.set('bash.offsets', m);
  }
  return m;
}

export const bashTool = defineTool({
  name: 'bash',
  description:
    'Run a shell command in the working directory and return its output. Use run_in_background for servers and long jobs, then bash_output to read their output. Prefer the read/edit/grep/glob tools over cat/sed/grep/find.',
  schema: z.object({
    command: z.string().min(1).describe('Command line to run'),
    timeout_ms: z.number().positive().optional().describe(`Kill the command after this many milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS})`),
    run_in_background: z.boolean().optional().describe('Start the command and return immediately with an id'),
    cwd: z.string().optional().describe('Directory to run in (default: working directory)'),
  }),
  aliases: { cmd: 'command', script: 'command', code: 'command', timeout: 'timeout_ms', background: 'run_in_background', workdir: 'cwd', directory: 'cwd' },
  risk: 'exec',
  concurrencySafe: false,
  summarize: (a) => `${a.run_in_background ? 'Run in background' : 'Run'}: ${clip(a.command.replace(/\s*\n\s*/g, ' ⏎ '), 300)}`,
  permission: (a, ctx) => ({ command: a.command, cwd: a.cwd ? ctx.env.resolve(a.cwd) : ctx.cwd }),
  async execute(args, ctx): Promise<ToolResult> {
    const cwd = args.cwd ? ctx.env.resolve(args.cwd) : ctx.cwd;
    if (args.cwd) {
      const st = await ctx.env.stat(cwd);
      if (!st || st.type !== 'dir') return { isError: true, content: `cwd does not exist or is not a directory: ${cwd}` };
    }
    if (args.run_in_background) {
      const handle = await ctx.env.spawnBackground(args.command, { cwd });
      offsets(ctx.state).set(handle.id, 0);
      return {
        content: `Started background process ${handle.id}${handle.pid ? ` (pid ${handle.pid})` : ''}. Read its output with bash_output {"id": "${handle.id}"}; stop it with kill_bash.`,
        meta: { backgroundId: handle.id, pid: handle.pid },
      };
    }
    // Small models often pass seconds: treat values under 1000 as seconds.
    let timeoutMs = args.timeout_ms ?? DEFAULT_BASH_TIMEOUT_MS;
    if (timeoutMs < 1000) timeoutMs *= 1000;
    timeoutMs = Math.min(Math.round(timeoutMs), MAX_BASH_TIMEOUT_MS);
    const started = Date.now();
    const res = await ctx.env.exec(args.command, {
      cwd,
      timeoutMs,
      signal: ctx.signal,
      maxOutputChars: Math.max(ctx.maxOutputChars * 2, 20_000),
      onOutput: (chunk) => ctx.progress(chunk.stream, chunk.data),
    });
    const parts: string[] = [];
    const out = res.stdout.replace(/\s+$/, '');
    const err = res.stderr.replace(/\s+$/, '');
    if (out) parts.push(out);
    if (err) parts.push(out ? `[stderr]\n${err}` : err);
    let body = truncateMiddle(parts.join('\n'), ctx.maxOutputChars, { hint: 'Redirect output to a file and read parts of it, or filter with grep/head/tail.' }).text;
    const notes: string[] = [];
    if (res.aborted) notes.push('[Command was interrupted before it finished.]');
    else if (res.timedOut) notes.push(`[Command timed out after ${Math.round(timeoutMs / 1000)}s and was killed. For long-running commands use run_in_background.]`);
    else if (res.exitCode !== 0) notes.push(`[exit code: ${res.exitCode ?? 'killed by signal'}]`);
    if (!body && notes.length === 0) body = '(no output)';
    return {
      content: [body, ...notes].filter(Boolean).join('\n'),
      isError: res.aborted || res.timedOut || res.exitCode !== 0,
      meta: { exitCode: res.exitCode, timedOut: res.timedOut, aborted: res.aborted, durationMs: Date.now() - started },
    };
  },
});

export const bashOutputTool = defineTool({
  name: 'bash_output',
  description: 'Read new output from a background process started with bash run_in_background. Reports whether it is still running.',
  schema: z.object({
    id: z.string().min(1).describe('Background process id'),
    wait_ms: z.number().int().min(0).max(60_000).optional().describe('Wait up to this long for new output or for the process to exit'),
  }),
  aliases: { bash_id: 'id', process_id: 'id', shell_id: 'id', wait: 'wait_ms' },
  risk: 'read',
  internal: true,
  summarize: (a) => `Read output of background process ${a.id}`,
  async execute(args, ctx): Promise<ToolResult> {
    const off = offsets(ctx.state);
    const from = off.get(args.id) ?? 0;
    const deadline = Date.now() + (args.wait_ms ?? 0);
    let res;
    for (;;) {
      try {
        res = await ctx.env.readBackground(args.id, { fromOffset: from });
      } catch {
        const known = (await ctx.env.listBackground().catch(() => [])).map((b) => b.id);
        return { isError: true, content: `No background process with id "${args.id}".${known.length ? ` Known ids: ${known.join(', ')}` : ' None are running.'}` };
      }
      if (res.output.length > 0 || res.status !== 'running' || Date.now() >= deadline) break;
      try {
        await sleep(Math.min(250, Math.max(1, deadline - Date.now())), ctx.signal);
      } catch {
        break;
      }
    }
    off.set(args.id, res.nextOffset);
    const status = res.status === 'running' ? 'running' : res.status === 'killed' ? 'killed' : `exited with code ${res.exitCode ?? 'unknown'}`;
    const body = truncateMiddle(res.output.replace(/\s+$/, ''), ctx.maxOutputChars).text;
    return {
      content: `[${args.id}: ${status}]${res.droppedBefore ? '\n[Some earlier output was discarded.]' : ''}\n${body || '(no new output)'}`,
      meta: { status: res.status, exitCode: res.exitCode },
    };
  },
});

export const killBashTool = defineTool({
  name: 'kill_bash',
  description: 'Stop a background process started with bash run_in_background.',
  schema: z.object({ id: z.string().min(1).describe('Background process id') }),
  aliases: { bash_id: 'id', process_id: 'id', shell_id: 'id' },
  risk: 'exec',
  internal: true,
  concurrencySafe: false,
  summarize: (a) => `Stop background process ${a.id}`,
  async execute(args, ctx): Promise<ToolResult> {
    const killed = await ctx.env.killBackground(args.id);
    if (killed) return { content: `Stopped background process ${args.id}.` };
    const list = await ctx.env.listBackground().catch(() => []);
    const found = list.find((b) => b.id === args.id);
    if (found) return { content: `Background process ${args.id} was not running (status: ${found.status}).` };
    return { isError: true, content: `No background process with id "${args.id}".${list.length ? ` Known ids: ${list.map((b) => b.id).join(', ')}` : ''}` };
  },
});
