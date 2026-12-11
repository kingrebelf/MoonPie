import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { Agent, type AgentConfig, type RunResult } from '../agent/agent.js';
import type { Environment } from '../env/types.js';
import { LocalEnvironment } from '../env/local.js';
import { RemoteEnvironment } from '../env/remote.js';
import { SshEnvironment, type SshConnectOptions } from '../env/ssh.js';
import type { AskUserRequest, AskUserResponse, HarnessEvent, PermissionRequest, PermissionResponse } from '../events.js';
import { LlmClient } from '../llm/client.js';
import { McpManager, type McpServerConfig } from '../mcp/manager.js';
import { AgentPool, type PoolEvent, type PoolTask } from '../orchestrator/pool.js';
import { OrchestratorSession } from '../swarm/orchestrator.js';
import { Swarm } from '../swarm/swarm.js';
import { SessionStore, type SessionHandle } from '../session/store.js';
import type { PermissionMode, TodoItem, TranscriptMessage } from '../types.js';
import { errorMessage } from '../util/async.js';
import { clip } from '../util/truncate.js';

const HELP = `moonpie-agent - run a Moon-Pie agent from the command line

Usage:
  moonpie-agent -p "task" [options]
  moonpie-agent --batch tasks.jsonl --concurrency 4 [options]
  moonpie-agent [options]                 interactive session (TTY)

Model endpoint:
  --base-url <url>          OpenAI-compatible base URL incl. /v1   (env MOONPIE_BASE_URL)
  --api-key <key>           API key                                (env MOONPIE_API_KEY)
  --model <name>            Model name                             (env MOONPIE_MODEL)
  --context-window <n>      Context window in tokens (default 32768)
  --temperature <n>         Sampling temperature
  --max-tokens <n>          Max output tokens per response
  --extra-body <json>       Extra JSON fields for every request

Task:
  -p, --prompt <text>       Task to run ("-" reads it from stdin)
  --cwd <dir>               Working directory (default: current directory)
  --max-turns <n>           Max assistant turns (default: no limit)
  --permission-mode <mode>  plan | ask | auto | bypass (default ask; plan = read-only, then a plan to approve)
  --allow <rule>            Allow rule, e.g. "bash(npm test:*)" (repeatable)
  --deny <rule>             Deny rule (repeatable)
  --protected-paths         Enable the hard-deny list (applies even in bypass)
  --disable-tool <name>     Disable a tool (repeatable)
  --system <text>           Extra text appended to the system prompt

Where tools run:
  --ssh <user@host[:port]>  Run tools on a remote host over SSH
  --ssh-key <file>          Private key (default: SSH agent, then ~/.ssh/id_ed25519, id_rsa)
  --ssh-jump <user@host[:port]>  Jump host
  --ssh-accept-new          Trust unknown host keys without asking
  --remote <url>            Use a Moon-Pie workspace API endpoint
  --remote-token <token>    Bearer token for --remote

Swarm and orchestrator (docs/SWARM.md):
  --swarm <auto|always>     Split the task into parallel workers when worthwhile (auto) or whenever possible
  --orchestrator            Run the task through a coordinator that briefs and relays between workers
  --worker-model <name>     Model of the workers (default --model); --model is the planner / coordinator
  --max-parallel <n>        Workers at once (default 8; capped by the server's capacity)
  --isolation <mode>        locks (default) | worktrees (a git worktree per worker)
  --max-agents <n>          Budget: workers in all (default 16)
  --max-tokens-total <n>    Budget: tokens over the whole swarm (default 4000000)
  --max-minutes <n>         Budget: wall time (default 60)

Batch:
  --batch <file.jsonl>      One task per line: {"prompt": "...", "id"?, "cwd"?, "label"?, "group"?}
  --concurrency <n>         Agents running at once (default 4)

Sessions and data:
  --data-dir <dir>          Harness data directory (default ~/.moonpie)
  --resume <id>             Continue a saved session
  --list-sessions           List saved sessions and exit
  --no-session              Do not save the transcript
  --mcp-config <file>       JSON file: { "servers": [ { name, transport, ... } ] }
  --server-url <url>        Moon-Pie server (enables web_search)

Output:
  --json                    Print every event as one JSON line on stdout
  --verbose                 Show model thinking and full tool output
  --quiet                   Only print the final answer
  -h, --help                Show this help
  --version                 Print the version
`;

interface Io {
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
}

interface Colors {
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
  bold(s: string): string;
}

function makeColors(enabled: boolean): Colors {
  const wrap = (code: number) => (s: string) => (enabled ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { dim: wrap(2), red: wrap(31), green: wrap(32), yellow: wrap(33), cyan: wrap(36), bold: wrap(1) };
}

function parseHostSpec(spec: string): { username: string; host: string; port: number } {
  const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(spec);
  if (!m) throw new Error(`Invalid host "${spec}". Expected user@host[:port].`);
  return { username: m[1] ?? os.userInfo().username, host: m[2]!.replace(/^\[|\]$/g, ''), port: m[3] ? Number(m[3]) : 22 };
}

/** Serialises interactive prompts so parallel agents do not talk over each other. */
class Prompter {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly io: Io) {}

  get interactive(): boolean {
    return !!this.io.stdin.isTTY && !!this.io.stderr.isTTY;
  }

  ask(question: string, signal?: AbortSignal): Promise<string> {
    const run = this.chain.then(
      () =>
        new Promise<string>((resolve) => {
          if (signal?.aborted) return resolve('');
          const rl = readline.createInterface({ input: this.io.stdin, output: this.io.stderr, terminal: true });
          const onAbort = () => {
            rl.close();
            resolve('');
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          rl.question(question, (answer) => {
            signal?.removeEventListener('abort', onAbort);
            rl.close();
            resolve(answer.trim());
          });
          rl.on('SIGINT', () => {
            rl.close();
            resolve('');
          });
        }),
    );
    this.chain = run.catch(() => {});
    return run;
  }
}

function makePermissionHandler(prompter: Prompter, c: Colors, io: Io, tag: (agentId: string) => string) {
  return async (req: PermissionRequest & { agentId: string }, ctx: { signal: AbortSignal }): Promise<PermissionResponse> => {
    if (!prompter.interactive) {
      return { decision: 'deny', feedback: 'No interactive approval is available in this session. Use an approach that does not need approval, or stop and report what is needed.' };
    }
    const lines = [
      '',
      `${tag(req.agentId)}${c.yellow(req.dangerous ? 'DANGEROUS action needs approval' : 'Approval needed')}: ${c.bold(req.summary)}`,
      `  ${c.dim(req.reason)}`,
      `  [y] allow once${req.suggestedRule ? `   [a] always allow ${req.suggestedRule}` : ''}   [n] deny   [f] deny and tell the agent why`,
    ];
    io.stderr.write(lines.join('\n') + '\n');
    for (;;) {
      const answer = (await prompter.ask('  > ', ctx.signal)).toLowerCase();
      if (ctx.signal.aborted) return { decision: 'deny' };
      if (answer === 'y' || answer === 'yes') return { decision: 'allow_once' };
      if ((answer === 'a' || answer === 'always') && req.suggestedRule) return { decision: 'allow_always', scope: 'session' };
      if (answer === 'n' || answer === 'no' || answer === '') return { decision: 'deny' };
      if (answer === 'f') {
        const feedback = await prompter.ask('  Feedback for the agent: ', ctx.signal);
        return { decision: 'deny', feedback: feedback || undefined };
      }
      io.stderr.write('  Please answer y, a, n or f.\n');
    }
  };
}

function makeAskHandler(prompter: Prompter, c: Colors, io: Io) {
  return async (req: AskUserRequest & { agentId: string }, ctx: { signal: AbortSignal }): Promise<AskUserResponse> => {
    if (!prompter.interactive) return { answer: '', cancelled: true };
    io.stderr.write(`\n${c.cyan(req.kind === 'plan' ? 'Plan for approval' : 'Question')}:${req.kind === 'plan' ? '\n' : ' '}${req.question}\n${req.options.map((o, i) => `  ${i + 1}. ${o}`).join('\n')}${req.options.length ? '\n' : ''}`);
    const raw = await prompter.ask(req.options.length ? '  Answer (number or text): ' : '  Answer: ', ctx.signal);
    if (!raw) return { answer: '', cancelled: true };
    const picks = raw.split(/[,\s]+/).map((s) => Number(s));
    if (req.options.length && picks.every((n) => Number.isInteger(n) && n >= 1 && n <= req.options.length)) {
      const chosen = picks.map((n) => req.options[n - 1]!);
      return { answer: req.allowMultiple ? chosen : chosen[0]! };
    }
    return { answer: raw };
  };
}

/** Human-readable rendering of one agent's event stream. */
function makeRenderer(io: Io, c: Colors, opts: { verbose: boolean; quiet: boolean; prefix?: string }) {
  let atLineStart = true;
  let inThinking = false;
  const out = (s: string) => {
    if (!s) return;
    io.stdout.write(s);
    atLineStart = s.endsWith('\n');
  };
  const note = (s: string) => {
    if (opts.quiet) return;
    if (!atLineStart) {
      io.stdout.write('\n');
      atLineStart = true;
    }
    io.stderr.write(`${opts.prefix ?? ''}${s}\n`);
  };
  return (event: HarnessEvent): void => {
    const sub = event.parentAgentId ? c.dim('  [sub] ') : '';
    switch (event.type) {
      case 'text_delta':
        if (event.parentAgentId) break; // sub-agent prose is summarised by its report
        if (inThinking) {
          inThinking = false;
          if (opts.verbose) io.stderr.write('\n');
        }
        if (!opts.quiet) out(event.text);
        break;
      case 'thinking_delta':
        if (opts.verbose && !event.parentAgentId) {
          inThinking = true;
          io.stderr.write(c.dim(event.text));
        }
        break;
      case 'message_done':
        if (!event.parentAgentId && !opts.quiet && !atLineStart) out('\n');
        break;
      case 'tool_call_started':
        note(`${sub}${c.cyan('*')} ${event.summary}`);
        break;
      case 'tool_call_finished': {
        const head = event.output.split('\n').slice(0, opts.verbose ? 40 : 4).map((l) => clip(l, opts.verbose ? 400 : 160)).join('\n      ');
        const status = event.ok ? c.green('ok') : event.outcome === 'denied' ? c.yellow('denied') : c.red(event.outcome);
        note(`${sub}  ${status} ${c.dim(`(${event.durationMs} ms)`)}${head.trim() ? `\n      ${c.dim(head)}` : ''}`);
        break;
      }
      case 'queue_position':
        note(c.dim(`${sub}waiting for the model, queue position ${event.position}`));
        break;
      case 'llm_retry':
        note(c.yellow(`${sub}model request failed (${clip(event.reason, 120)}); retry ${event.attempt} in ${event.delayMs} ms`));
        break;
      case 'context_compacted':
        note(c.dim(`${sub}context compacted: ${event.beforeTokens} -> ${event.afterTokens} tokens`));
        break;
      case 'subagent_started':
        note(`${sub}${c.cyan('+')} sub-agent started: ${event.description}`);
        break;
      case 'subagent_finished':
        note(`${sub}${event.ok ? c.green('+') : c.red('+')} sub-agent ${event.status} ${c.dim(`(${Math.round(event.durationMs / 100) / 10} s)`)}`);
        break;
      case 'mcp_status':
        note(c.dim(`mcp ${event.server}: ${event.state}${event.error ? ` (${event.error})` : ''}, ${event.toolCount} tools`));
        break;
      case 'todo_updated':
        if (opts.verbose) note(c.dim(event.todos.map((t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]'} ${t.content}`).join('\n')));
        break;
      case 'error':
        note(c.red(`${sub}error: ${event.message}`));
        break;
      default:
        break;
    }
  };
}

async function readStdin(io: Io): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Entry point of the `moonpie-agent` command. Returns the process exit code. */
export async function runCli(argv: string[], io: Io = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin }): Promise<number> {
  let values: Record<string, any>;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        prompt: { type: 'string', short: 'p' },
        'base-url': { type: 'string' },
        'api-key': { type: 'string' },
        model: { type: 'string' },
        'context-window': { type: 'string' },
        temperature: { type: 'string' },
        'max-tokens': { type: 'string' },
        'extra-body': { type: 'string' },
        cwd: { type: 'string' },
        'max-turns': { type: 'string' },
        'permission-mode': { type: 'string' },
        allow: { type: 'string', multiple: true },
        deny: { type: 'string', multiple: true },
        'protected-paths': { type: 'boolean' },
        'disable-tool': { type: 'string', multiple: true },
        system: { type: 'string' },
        ssh: { type: 'string' },
        'ssh-key': { type: 'string' },
        'ssh-jump': { type: 'string' },
        'ssh-accept-new': { type: 'boolean' },
        remote: { type: 'string' },
        'remote-token': { type: 'string' },
        batch: { type: 'string' },
        concurrency: { type: 'string' },
        swarm: { type: 'string' },
        orchestrator: { type: 'boolean' },
        'worker-model': { type: 'string' },
        'max-parallel': { type: 'string' },
        isolation: { type: 'string' },
        'max-agents': { type: 'string' },
        'max-tokens-total': { type: 'string' },
        'max-minutes': { type: 'string' },
        'data-dir': { type: 'string' },
        resume: { type: 'string' },
        'list-sessions': { type: 'boolean' },
        'no-session': { type: 'boolean' },
        'mcp-config': { type: 'string' },
        'server-url': { type: 'string' },
        json: { type: 'boolean' },
        verbose: { type: 'boolean' },
        quiet: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    }));
  } catch (err) {
    io.stderr.write(`${errorMessage(err)}\nRun moonpie-agent --help for usage.\n`);
    return 2;
  }
  if (values.help) {
    io.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    io.stdout.write('0.1.0\n');
    return 0;
  }

  const c = makeColors(!!io.stderr.isTTY && !process.env.NO_COLOR);
  const fail = (msg: string, code = 2): number => {
    io.stderr.write(c.red(`moonpie-agent: ${msg}`) + '\n');
    return code;
  };
  const num = (name: string, fallback?: number): number | undefined => {
    if (values[name] === undefined) return fallback;
    const n = Number(values[name]);
    if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
    return n;
  };

  const dataDir = nodePath.resolve(values['data-dir'] ?? process.env.MOONPIE_DATA_DIR ?? nodePath.join(os.homedir(), '.moonpie'));
  const sessions = new SessionStore(nodePath.join(dataDir, 'sessions'));
  if (values['list-sessions']) {
    const list = await sessions.list();
    if (list.length === 0) io.stdout.write('No saved sessions.\n');
    for (const s of list) io.stdout.write(`${s.id}  ${new Date(s.updatedAt).toISOString().slice(0, 16).replace('T', ' ')}  ${String(s.messageCount).padStart(4)} msgs  ${clip(s.title, 60)}  ${c.dim(s.cwd)}\n`);
    return 0;
  }

  const mode = (values['permission-mode'] ?? 'ask') as PermissionMode;
  if (!['plan', 'ask', 'auto', 'bypass'].includes(mode)) return fail('--permission-mode must be plan, ask, auto or bypass');
  const baseUrl = values['base-url'] ?? process.env.MOONPIE_BASE_URL;
  const model = values.model ?? process.env.MOONPIE_MODEL;
  if (!baseUrl) return fail('--base-url is required (or set MOONPIE_BASE_URL)');
  if (!model) return fail('--model is required (or set MOONPIE_MODEL)');

  let env: Environment | null = null;
  let mcp: McpManager | null = null;
  const prompter = new Prompter(io);
  const cleanup = async () => {
    await mcp?.close().catch(() => {});
    await env?.dispose().catch(() => {});
  };

  try {
    let extraBody: Record<string, unknown> | undefined;
    if (values['extra-body']) {
      try {
        extraBody = JSON.parse(values['extra-body']);
      } catch {
        return fail('--extra-body must be valid JSON');
      }
    }
    const llm = new LlmClient({
      baseUrl,
      apiKey: values['api-key'] ?? process.env.MOONPIE_API_KEY,
      model,
      temperature: num('temperature'),
      maxTokens: num('max-tokens'),
      extraBody,
    });

    // ---- environment
    if (values.ssh) {
      const target = parseHostSpec(values.ssh);
      const connect: SshConnectOptions = { ...target };
      if (values['ssh-key']) connect.privateKeyPath = values['ssh-key'];
      else if (process.env.SSH_AUTH_SOCK) connect.agent = true;
      else {
        for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
          const p = nodePath.join(os.homedir(), '.ssh', name);
          if (await fs.access(p).then(() => true, () => false)) {
            connect.privateKeyPath = p;
            break;
          }
        }
      }
      if (process.env.MOONPIE_SSH_PASSWORD) connect.password = process.env.MOONPIE_SSH_PASSWORD;
      if (values['ssh-jump']) connect.jumpHost = { ...parseHostSpec(values['ssh-jump']), agent: connect.agent, privateKeyPath: connect.privateKeyPath };
      env = await SshEnvironment.connect({
        ...connect,
        cwd: values.cwd,
        knownHostsPath: nodePath.join(dataDir, 'known_hosts'),
        onHostKey: async (info) => {
          if (info.status === 'changed') {
            io.stderr.write(c.red(`WARNING: the host key for ${info.host}:${info.port} has CHANGED (${info.keyType} ${info.fingerprint}).\n`));
            if (!prompter.interactive) return false;
            return (await prompter.ask('This could be an attack. Connect anyway for this session only? Type "yes": ')) === 'yes';
          }
          if (values['ssh-accept-new']) return true;
          if (!prompter.interactive) return false;
          io.stderr.write(`The authenticity of host ${info.host}:${info.port} cannot be established.\n${info.keyType} key fingerprint is ${info.fingerprint}.\n`);
          return /^y(es)?$/i.test(await prompter.ask('Trust this host and remember it? [y/N] '));
        },
      });
    } else if (values.remote) {
      env = await RemoteEnvironment.connect({ baseUrl: values.remote, token: values['remote-token'] ?? process.env.MOONPIE_REMOTE_TOKEN, cwd: values.cwd });
    } else {
      const cwd = nodePath.resolve(values.cwd ?? process.cwd());
      const st = await fs.stat(cwd).catch(() => null);
      if (!st?.isDirectory()) return fail(`--cwd is not a directory: ${cwd}`);
      env = new LocalEnvironment({ cwd });
    }

    // ---- MCP
    if (values['mcp-config']) {
      let servers: McpServerConfig[];
      try {
        const json = JSON.parse(await fs.readFile(values['mcp-config'], 'utf8'));
        servers = Array.isArray(json) ? json : (json.servers ?? []);
      } catch (err) {
        return fail(`Could not read --mcp-config: ${errorMessage(err)}`);
      }
      mcp = new McpManager(servers, {
        onStatus: (s) => {
          if (!values.json && !values.quiet) io.stderr.write(c.dim(`mcp ${s.name}: ${s.state}${s.error ? ` (${s.error})` : ''}${s.state === 'connected' ? `, ${s.toolCount} tools` : ''}\n`));
        },
      });
      await mcp.start();
    }

    const baseConfig: AgentConfig = {
      llm,
      env,
      dataDir,
      permissionMode: mode,
      permissions: { rules: { allow: values.allow ?? [], deny: values.deny ?? [] }, protectedPaths: !!values['protected-paths'] },
      disabledTools: values['disable-tool'] ?? [],
      appendSystemPrompt: values.system,
      maxTurns: num('max-turns'),
      contextWindow: num('context-window'),
      serverBaseUrl: values['server-url'] ?? process.env.MOONPIE_SERVER_URL,
      serverApiKey: values['api-key'] ?? process.env.MOONPIE_API_KEY,
      mcp: mcp ?? undefined,
    };

    // ---- batch mode
    if (values.batch) {
      const raw = await fs.readFile(values.batch, 'utf8').catch((err) => {
        throw new Error(`Could not read --batch file: ${errorMessage(err)}`);
      });
      const tasks: PoolTask[] = [];
      const extraEnvs: Environment[] = [];
      raw.split('\n').forEach((line, i) => {
        const t = line.trim();
        if (!t || t.startsWith('#')) return;
        let obj: any;
        try {
          obj = JSON.parse(t);
        } catch {
          obj = { prompt: t };
        }
        if (typeof obj === 'string') obj = { prompt: obj };
        if (!obj || typeof obj.prompt !== 'string' || !obj.prompt.trim()) throw new Error(`${values.batch}:${i + 1}: each line needs a "prompt" string`);
        const task: PoolTask = { id: obj.id ? String(obj.id) : `task-${tasks.length + 1}`, prompt: obj.prompt, label: obj.label, group: obj.group, priority: obj.priority };
        if (obj.cwd) {
          if (env!.kind !== 'local') throw new Error(`${values.batch}:${i + 1}: per-task "cwd" is only supported for local runs`);
          const taskEnv = new LocalEnvironment({ cwd: nodePath.resolve(env!.cwd, String(obj.cwd)) });
          extraEnvs.push(taskEnv);
          task.config = { env: taskEnv };
        }
        tasks.push(task);
      });
      if (tasks.length === 0) return fail(`${values.batch} contains no tasks`);
      const concurrency = num('concurrency', 4)!;
      const tag = (taskId: string) => c.dim(`[${taskId}] `);
      const agentToTask = new Map<string, string>();
      const pool = new AgentPool({
        concurrency,
        agentConfig: {
          ...baseConfig,
          onPermissionRequest: makePermissionHandler(prompter, c, io, (agentId) => tag(agentToTask.get(agentId) ?? agentId)),
          onAskUser: async () => ({ answer: '', cancelled: true }),
        },
        forwardDeltas: !!values.json,
        onEvent: (event: PoolEvent) => {
          if (values.json) {
            io.stdout.write(JSON.stringify(event) + '\n');
            return;
          }
          if (event.type === 'pool_agent_event') {
            agentToTask.set(event.event.agentId, event.taskId);
            const e = event.event;
            if (values.quiet) return;
            if (e.type === 'tool_call_started') io.stderr.write(`${tag(event.taskId)}${c.cyan('*')} ${clip(e.summary, 140)}\n`);
            else if (e.type === 'tool_call_finished' && !e.ok) io.stderr.write(`${tag(event.taskId)}  ${c.red(e.outcome)}: ${clip(e.output.split('\n')[0] ?? '', 140)}\n`);
            else if (e.type === 'error') io.stderr.write(`${tag(event.taskId)}${c.red(`error: ${clip(e.message, 200)}`)}\n`);
          } else if (event.type === 'pool_agent_updated' && event.previousState !== event.agent.state && !values.quiet) {
            io.stderr.write(`${tag(event.agent.id)}${event.previousState} -> ${c.bold(event.agent.state)}${event.agent.error ? ` (${clip(event.agent.error, 120)})` : ''}\n`);
          }
        },
      });
      const onSigint = () => {
        io.stderr.write(c.yellow('\nCancelling all agents...\n'));
        pool.cancelAll('Interrupted by user');
      };
      process.once('SIGINT', onSigint);
      const started = Date.now();
      const results = await pool.runBatch(tasks);
      process.removeListener('SIGINT', onSigint);
      for (const e of extraEnvs) await e.dispose().catch(() => {});
      const stats = pool.stats();
      if (!values.json) {
        for (const r of results) io.stdout.write(JSON.stringify({ id: r.id, state: r.state, text: r.text, error: r.error, turns: r.result?.turns ?? 0, usage: r.usage, durationMs: r.durationMs }) + '\n');
      }
      io.stderr.write(
        `${c.bold('Batch finished')}: ${stats.done} done, ${stats.failed} failed, ${stats.cancelled} cancelled in ${Math.round((Date.now() - started) / 100) / 10} s; ` +
          `${stats.usage.promptTokens} prompt + ${stats.usage.completionTokens} completion tokens over ${stats.usage.requests} requests\n`,
      );
      return results.every((r) => r.state === 'done') ? 0 : 1;
    }

    // ---- single agent (one-shot or interactive)
    let prompt: string | undefined = values.prompt;
    if (prompt === '-' || (prompt === undefined && !io.stdin.isTTY)) prompt = await readStdin(io);
    const interactive = prompt === undefined;
    if (interactive && !prompter.interactive) return fail('No prompt given. Use -p "task", pipe one on stdin, or run in a terminal for an interactive session.');

    // ---- swarm / orchestrator mode
    if (values.swarm || values.orchestrator) {
      if (prompt === undefined) return fail('--swarm and --orchestrator need a task (-p).');
      const workerModel = values['worker-model'] ?? llm.config.model;
      const workerLlm = workerModel === llm.config.model ? llm : new LlmClient({ ...llm.config, model: workerModel });
      const interaction = { onPermissionRequest: makePermissionHandler(prompter, c, io, (agentId) => c.dim(`[${agentId}] `)), onAskUser: async () => ({ answer: '', cancelled: true }) };
      const isolation = values.isolation === 'worktrees' ? 'worktrees' : 'locks';
      const report = (event: HarnessEvent): void => {
        if (values.json) {
          if (event.type !== 'worker_event' || (event.event.type !== 'text_delta' && event.event.type !== 'thinking_delta' && event.event.type !== 'tool_call_progress')) io.stdout.write(JSON.stringify(event) + '\n');
          return;
        }
        if (values.quiet) return;
        const t = ((Date.now() - started) / 1000).toFixed(1).padStart(6);
        if (event.type === 'swarm_decision') io.stderr.write(`${t}s ${c.bold(event.split ? `split into ${event.plan?.subtasks.length} parts` : 'one agent')}: ${event.reason}\n`);
        else if (event.type === 'swarm_capacity') io.stderr.write(`${t}s ${c.dim(`${event.concurrency} at once (${event.detail})`)}\n`);
        else if (event.type === 'worker_updated' && (event.worker.state === 'running' || event.worker.state === 'done' || event.worker.state === 'failed') && lastState.get(event.worker.id) !== event.worker.state) {
          lastState.set(event.worker.id, event.worker.state);
          io.stderr.write(`${t}s ${c.cyan(`[${event.worker.name}]`)} ${event.worker.state}${event.worker.state === 'done' ? ` (${event.worker.usage.completionTokens} tokens out)` : ''}: ${clip(event.worker.title, 80)}\n`);
        } else if (event.type === 'worker_event' && event.event.type === 'tool_call_started') io.stderr.write(`${t}s ${c.dim(`[${event.workerId}] * ${clip(event.event.summary, 110)}`)}\n`);
        else if (event.type === 'orchestrator_message' && event.kind !== 'brief') io.stderr.write(`${t}s ${c.dim(`${event.from} -> ${event.to} (${event.kind}): ${clip(event.text.replace(/\s+/g, ' '), 110)}`)}\n`);
        else if (event.type === 'tool_call_started' && values.orchestrator) io.stderr.write(`${t}s ${c.yellow('coordinator')} * ${clip(event.summary, 110)}\n`);
      };
      const lastState = new Map<string, string>();
      const started = Date.now();
      if (values.orchestrator) {
        const orch = await OrchestratorSession.create({
          orchestratorConfig: { ...baseConfig, ...interaction },
          workerConfig: { ...baseConfig, ...interaction, llm: workerLlm },
          orchestratorModel: llm.config.model,
          workerModel,
          maxParallel: num('max-parallel', 4),
          isolation,
          onEvent: report,
        });
        const onSigint = (): void => orch.stopAll('Interrupted by user');
        process.once('SIGINT', onSigint);
        const result = await orch.run(prompt);
        process.removeListener('SIGINT', onSigint);
        const usage = orch.getTotalUsage();
        io.stdout.write(`${result.finalText}\n`);
        io.stderr.write(`${c.bold('Orchestrator finished')} (${result.status}) in ${Math.round((Date.now() - started) / 100) / 10} s with ${orch.workers().length} workers; ${usage.promptTokens} prompt + ${usage.completionTokens} completion tokens over ${usage.requests} requests\n`);
        await orch.dispose();
        return result.status === 'completed' ? 0 : 1;
      }
      const swarm = new Swarm({
        agentConfig: { ...baseConfig, ...interaction, llm: workerLlm },
        plannerLlm: llm,
        model: workerModel,
        mode: values.swarm === 'always' ? 'always' : values.swarm === 'off' ? 'off' : 'auto',
        maxParallel: num('max-parallel', 8),
        isolation,
        budget: { maxAgents: num('max-agents', 16), maxTokens: num('max-tokens-total', 4_000_000), maxWallMs: (num('max-minutes', 60) ?? 60) * 60_000 },
        onEvent: report,
      });
      const onSigint = (): void => swarm.cancel('Interrupted by user');
      process.once('SIGINT', onSigint);
      const result = await swarm.run(prompt);
      process.removeListener('SIGINT', onSigint);
      io.stdout.write(`${result.finalText}\n`);
      io.stderr.write(`${c.bold('Swarm finished')} (${result.status}${result.detail ? `: ${result.detail}` : ''}) in ${Math.round(result.durationMs / 100) / 10} s with ${result.workers.length} workers; ${result.usage.promptTokens} prompt + ${result.usage.completionTokens} completion tokens over ${result.usage.requests} requests\n`);
      return result.status === 'completed' || result.status === 'single' ? 0 : 1;
    }


    let session: SessionHandle | undefined;
    let initialMessages: TranscriptMessage[] | undefined;
    let initialTodos: TodoItem[] | undefined;
    if (values.resume) {
      const resumed = await sessions.resume(values.resume).catch(() => null);
      if (!resumed) return fail(`No session with id ${values.resume}`);
      session = resumed.handle;
      initialMessages = resumed.session.messages;
      initialTodos = resumed.session.todos;
    } else if (!values['no-session']) {
      session = await sessions.create({ cwd: env.cwd, envId: env.id, model });
    }

    const render = makeRenderer(io, c, { verbose: !!values.verbose, quiet: !!values.quiet });
    const agent: Agent = new Agent({
      ...baseConfig,
      session,
      initialMessages,
      initialTodos,
      onPermissionRequest: makePermissionHandler(prompter, c, io, (id: string): string => (id === agent.id ? '' : c.dim('[sub] '))),
      onAskUser: makeAskHandler(prompter, c, io),
      onEvent: (event) => {
        if (values.json) io.stdout.write(JSON.stringify(event) + '\n');
        else render(event);
      },
    });
    let interrupts = 0;
    const onSigint = () => {
      interrupts++;
      if (agent.isRunning() && interrupts === 1) {
        io.stderr.write(c.yellow('\nInterrupting... (press Ctrl+C again to quit)\n'));
        agent.abort('Interrupted by user');
      } else {
        void cleanup().finally(() => process.exit(130));
      }
    };
    process.on('SIGINT', onSigint);

    const report = (result: RunResult) => {
      if (values.json) return;
      if (values.quiet && result.finalText) io.stdout.write(result.finalText + '\n');
      const u = result.usage;
      io.stderr.write(c.dim(`[${result.status}: ${result.turns} turns, ${u.promptTokens} prompt + ${u.completionTokens} completion tokens${u.cachedTokens ? `, ${u.cachedTokens} cached` : ''}${session ? `, session ${session.id}` : ''}]`) + '\n');
      if (result.status === 'error' && result.error) io.stderr.write(c.red(`Failed: ${result.error.message}`) + '\n');
    };

    let exitCode = 0;
    if (!interactive) {
      if (!prompt) return fail('The prompt is empty.');
      const result = await agent.run(prompt);
      report(result);
      exitCode = result.status === 'completed' ? 0 : result.status === 'aborted' ? 130 : 1;
    } else {
      io.stderr.write(c.dim(`Moon-Pie agent. Model ${model}, cwd ${env.cwd}, permission mode ${mode}. Type /exit to quit.\n`));
      for (;;) {
        interrupts = 0;
        const line = await prompter.ask(c.bold('> '));
        if (line === '/exit' || line === '/quit') break;
        if (!line) {
          if (interrupts > 0) break;
          continue;
        }
        if (line === '/compact') {
          await agent.compact().catch((err: unknown) => io.stderr.write(c.red(errorMessage(err)) + '\n'));
          continue;
        }
        if (line.startsWith('/mode ')) {
          const m = line.slice(6).trim() as PermissionMode;
          if (['plan', 'ask', 'auto', 'bypass'].includes(m)) {
            await agent.ready();
            agent.setPermissionMode(m);
            io.stderr.write(c.dim(`permission mode: ${m}\n`));
          } else io.stderr.write('Usage: /mode plan|ask|auto|bypass\n');
          continue;
        }
        report(await agent.run(line));
      }
    }
    process.removeListener('SIGINT', onSigint);
    await Promise.race([agent.idle(), new Promise((r) => setTimeout(r, 15_000).unref())]);
    return exitCode;
  } catch (err) {
    return fail(errorMessage(err), 1);
  } finally {
    await cleanup();
  }
}
