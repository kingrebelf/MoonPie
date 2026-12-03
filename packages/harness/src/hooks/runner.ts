/**
 * Runs the hooks of one agent (docs/HOOKS.md). Every command goes through the agent's own environment (`env.exec`)
 * with the workspace root as working directory, so a hook runs exactly where the agent's `bash` tool would, and
 * nowhere else. Before each command the host's `canRun` check decides whether it may run at all (command tools
 * switched off, deny rules, the protected-paths block list).
 */
import picomatch from 'picomatch';
import type { Environment } from '../env/types.js';
import { errorMessage, isAbortError } from '../util/async.js';
import { clip } from '../util/truncate.js';
import { HOOK_DEFAULT_TIMEOUT_SEC, HOOK_MAX_TIMEOUT_SEC, defaultFeedback, hookLabel, type HookEventName, type HookRun, type HookSpec } from './types.js';

/** Max characters of a hook's output kept (and shown to the model). */
export const HOOK_OUTPUT_CHARS = 8000;
const ARGS_ENV_CHARS = 16_000;

export interface HookRunnerOptions {
  hooks: HookSpec[];
  env: Environment;
  /** Working directory of every hook. */
  workspaceRoot: string;
  /** May this command run here? `ok: false` skips the hook with the reason. */
  canRun: (command: string) => { ok: true } | { ok: false; reason: string };
  sessionId?: string;
  agentId?: string;
  /** Called after each hook (ran or skipped). */
  onRun?: (run: HookRun, context: HookContext) => void;
}

export interface HookContext {
  event: HookEventName;
  tool?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  /** post_tool: did the tool succeed. */
  ok?: boolean;
  /** post_tool: the tool's result text. */
  output?: string;
  /** run_end: final assistant text and status. */
  finalText?: string;
  status?: string;
}

/** Does a hook's matcher select this tool? `edit|write`, `mcp__*`, `*` or empty. */
export function matchesTool(matcher: string | undefined, tool: string): boolean {
  const m = (matcher ?? '').trim();
  if (m === '' || m === '*') return true;
  return m
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean)
    .some((p) => (/[*?[\]{}]/.test(p) ? picomatch.isMatch(tool, p, { nocase: true }) : p.toLowerCase() === tool.toLowerCase()));
}

function feedbackOf(hook: HookSpec, event: HookEventName) {
  return hook.feedback ?? defaultFeedback(event);
}

/** Text that goes back to the model for a run, or null when its feedback setting says nothing. */
export function feedbackText(run: HookRun, event: HookEventName): string | null {
  if (run.skipped) return null;
  const mode = feedbackOf(run.hook, event);
  const failed = run.timedOut || run.exitCode !== 0;
  if (mode === 'never' || (mode === 'on_failure' && !failed)) return null;
  const status = run.timedOut ? 'timed out' : run.exitCode === 0 ? 'succeeded' : `failed (exit code ${run.exitCode ?? 'none'})`;
  return `[Hook "${run.label}" ${status}]${run.output ? `\n${run.output}` : ''}`;
}

/** A `{"decision":"block","reason":"..."}` line on stdout blocks too (for hooks written in other languages). */
function jsonDecision(stdout: string): { block: boolean; reason?: string } | null {
  const text = stdout.trim();
  if (!text.startsWith('{') || text.length > 20_000) return null;
  try {
    const v = JSON.parse(text) as { decision?: unknown; reason?: unknown };
    if (v && typeof v === 'object' && (v.decision === 'block' || v.decision === 'deny')) return { block: true, reason: typeof v.reason === 'string' ? v.reason : undefined };
    if (v && typeof v === 'object' && (v.decision === 'allow' || v.decision === 'approve')) return { block: false };
  } catch {
    // Not JSON: plain output.
  }
  return null;
}

export class HookRunner {
  constructor(private readonly options: HookRunnerOptions) {}

  /** Enabled hooks for an event (and tool). */
  select(event: HookEventName, tool?: string): HookSpec[] {
    return this.options.hooks.filter((h) => h.enabled !== false && h.event === event && (tool === undefined || matchesTool(h.matcher, tool)));
  }

  has(event: HookEventName): boolean {
    return this.select(event).length > 0;
  }

  private vars(ctx: HookContext): Record<string, string> {
    const vars: Record<string, string> = {
      MOONPIE_HOOK_EVENT: ctx.event,
      MOONPIE_WORKSPACE: this.options.workspaceRoot,
    };
    if (this.options.sessionId) vars.MOONPIE_SESSION_ID = this.options.sessionId;
    if (this.options.agentId) vars.MOONPIE_AGENT_ID = this.options.agentId;
    if (ctx.tool) vars.MOONPIE_TOOL_NAME = ctx.tool;
    if (ctx.toolCallId) vars.MOONPIE_TOOL_CALL_ID = ctx.toolCallId;
    if (ctx.args) {
      vars.MOONPIE_TOOL_ARGS = clip(JSON.stringify(ctx.args), ARGS_ENV_CHARS);
      const path = ctx.args.path ?? ctx.args.file_path;
      if (typeof path === 'string') vars.MOONPIE_TOOL_PATH = this.options.env.resolve(path);
      if (typeof ctx.args.command === 'string') vars.MOONPIE_TOOL_COMMAND = clip(ctx.args.command, ARGS_ENV_CHARS);
    }
    if (ctx.ok !== undefined) vars.MOONPIE_TOOL_OK = ctx.ok ? '1' : '0';
    if (ctx.output !== undefined) vars.MOONPIE_TOOL_OUTPUT = clip(ctx.output, ARGS_ENV_CHARS);
    if (ctx.status) vars.MOONPIE_RUN_STATUS = ctx.status;
    if (ctx.finalText !== undefined) vars.MOONPIE_FINAL_TEXT = clip(ctx.finalText, ARGS_ENV_CHARS);
    // Drop NUL bytes: no environment variable can carry them.
    for (const k of Object.keys(vars)) vars[k] = vars[k]!.replace(/\0/g, '');
    return vars;
  }

  private async runOne(hook: HookSpec, ctx: HookContext, signal?: AbortSignal): Promise<HookRun> {
    const label = hookLabel(hook);
    const started = Date.now();
    const base: HookRun = { hook, label, exitCode: null, timedOut: false, output: '', durationMs: 0, blocked: false };
    const gate = this.options.canRun(hook.command);
    if (!gate.ok) return { ...base, skipped: gate.reason };
    const timeoutSec = Math.min(hook.timeoutSec ?? HOOK_DEFAULT_TIMEOUT_SEC, HOOK_MAX_TIMEOUT_SEC);
    try {
      const res = await this.options.env.exec(hook.command, {
        cwd: this.options.workspaceRoot,
        env: this.vars(ctx),
        timeoutMs: timeoutSec * 1000,
        maxOutputChars: HOOK_OUTPUT_CHARS * 2,
        ...(signal ? { signal } : {}),
      });
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      const run: HookRun = {
        ...base,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        output: clip(combined, HOOK_OUTPUT_CHARS),
        durationMs: Date.now() - started,
      };
      if (ctx.event === 'pre_tool') {
        const json = jsonDecision(res.stdout);
        if (json?.block || res.exitCode === 2) {
          run.blocked = true;
          run.reason = clip((json?.reason ?? (res.stderr.trim() || res.stdout.trim())) || 'No reason given.', HOOK_OUTPUT_CHARS);
        }
      }
      return run;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      return { ...base, exitCode: null, output: `Could not run the hook: ${errorMessage(err)}`, durationMs: Date.now() - started };
    }
  }

  /** Run hooks one after the other; `stop` ends the chain early (a pre_tool block). */
  private async runAll(hooks: HookSpec[], ctx: HookContext, signal?: AbortSignal, stop?: (r: HookRun) => boolean): Promise<HookRun[]> {
    const runs: HookRun[] = [];
    for (const hook of hooks) {
      if (signal?.aborted) break;
      const run = await this.runOne(hook, ctx, signal);
      runs.push(run);
      try {
        this.options.onRun?.(run, ctx);
      } catch {
        // A listener must not break the agent.
      }
      if (stop?.(run)) break;
    }
    return runs;
  }

  /** Before a tool call. A block (exit code 2, or JSON `decision: block`) stops the call. */
  async preTool(tool: string, args: Record<string, unknown>, toolCallId: string, signal?: AbortSignal): Promise<{ blocked: HookRun | null; notes: string[] }> {
    const hooks = this.select('pre_tool', tool);
    if (hooks.length === 0) return { blocked: null, notes: [] };
    const runs = await this.runAll(hooks, { event: 'pre_tool', tool, args, toolCallId }, signal, (r) => r.blocked);
    const blocked = runs.find((r) => r.blocked) ?? null;
    const notes = runs.filter((r) => !r.blocked).map((r) => (feedbackOf(r.hook, 'pre_tool') === 'always' && r.output && !r.skipped ? `[Hook "${r.label}"]\n${r.output}` : null)).filter((x): x is string => !!x);
    return { blocked, notes };
  }

  /** After a tool call finished (ran, succeeded or failed). Returns notes to append to the tool result. */
  async postTool(tool: string, args: Record<string, unknown>, toolCallId: string, ok: boolean, output: string, signal?: AbortSignal): Promise<string[]> {
    const hooks = this.select('post_tool', tool);
    if (hooks.length === 0) return [];
    const runs = await this.runAll(hooks, { event: 'post_tool', tool, args, toolCallId, ok, output }, signal);
    return runs.map((r) => feedbackText(r, 'post_tool')).filter((x): x is string => !!x);
  }

  /** When a session starts. Returns context for the system prompt. */
  async sessionStart(signal?: AbortSignal): Promise<string[]> {
    const hooks = this.select('session_start');
    if (hooks.length === 0) return [];
    const runs = await this.runAll(hooks, { event: 'session_start' }, signal);
    return runs.map((r) => feedbackText(r, 'session_start')).filter((x): x is string => !!x);
  }

  /** When a run finished. Returns the failures the model should act on (empty = done). */
  async runEnd(status: string, finalText: string, signal?: AbortSignal): Promise<string[]> {
    const hooks = this.select('run_end');
    if (hooks.length === 0) return [];
    const runs = await this.runAll(hooks, { event: 'run_end', status, finalText }, signal);
    return runs.filter((r) => !r.skipped && (r.timedOut || r.exitCode !== 0)).map((r) => feedbackText(r, 'run_end')).filter((x): x is string => !!x);
  }
}
