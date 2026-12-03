/**
 * How a local scheduled run executes: as a normal desktop session (main/sessions.ts), so its transcript, approvals
 * and stop button are where every other session's are. The prompt is the session's first message (or the next one,
 * when the schedule keeps one session); the runner's abort signal (timeout, cancel, the app closing) interrupts it.
 *
 * No Electron here: the executor gets a small host interface, so tests drive it with a fake.
 */
import { BUILTIN_TOOL_NAMES, DEFAULT_INTERACTION_TIMEOUT_MS, type AgentConfig, type RunResult, type Usage } from '@moonpie/harness';
import type { AgentUsage, ExecutionContext, ExecutionOutcome } from '@moonpie/shared';
import type { EnvSpec, PermissionMode, SessionInfo } from '../shared/types.js';
import type { LocalScheduleRecord } from './schedules.js';

/** What a scheduled session changes in its agent (stored with the session, applied every time it is built). */
export interface ScheduledAgentOptions {
  scheduleId: string;
  maxTurns?: number;
  /** Allow-list of built-in tool names; MCP tools stay as Settings has them. */
  tools?: string[];
  systemPrompt?: string;
}

/** Apply a schedule's limits to an agent configuration built from Settings. */
export function scheduledAgentConfig(config: AgentConfig, options: ScheduledAgentOptions | undefined): AgentConfig {
  if (!options) return config;
  // Nobody watches a scheduled run: an approval or question with no answer is denied / cancelled after an hour,
  // like a server session (agents.sessions.awaiting_timeout_s), instead of holding the run until its own timeout.
  const out: AgentConfig = { ...config, interactionTimeoutMs: config.interactionTimeoutMs || DEFAULT_INTERACTION_TIMEOUT_MS };
  // A scheduled run does not draft more schedules (docs/SCHEDULES.md); it may still notify_me.
  delete out.scheduler;
  out.disabledTools = [...new Set([...(config.disabledTools ?? []), 'schedule_task'])];
  if (options.maxTurns) out.maxTurns = options.maxTurns;
  if (options.tools) {
    const allowed = new Set(options.tools);
    out.disabledTools = [...new Set([...(out.disabledTools ?? []), ...BUILTIN_TOOL_NAMES.filter((name) => !allowed.has(name))])];
  }
  if (options.systemPrompt?.trim()) out.appendSystemPrompt = [config.appendSystemPrompt, options.systemPrompt.trim()].filter(Boolean).join('\n\n');
  return out;
}

/** The part of SessionManager a scheduled run uses. */
export interface ScheduledSessionHost {
  hasLocal(id: string): boolean;
  create(input: { env: EnvSpec; serverId?: string; model?: string; permissionMode?: PermissionMode; title?: string; confirmBypass?: boolean; scheduled?: ScheduledAgentOptions }): Promise<SessionInfo>;
  runScheduled(id: string, text: string, options: { signal: AbortSignal; tokenBudget?: number }): Promise<{ result: RunResult; usage: Usage; overBudget: boolean }>;
}

export type LocalExecutor = (context: ExecutionContext, schedule: LocalScheduleRecord, helpers: { setScheduleSession(sessionId: string | null): void }) => Promise<ExecutionOutcome>;

export function toAgentUsage(u: Usage): AgentUsage {
  return { prompt_tokens: u.promptTokens, completion_tokens: u.completionTokens, cached_tokens: u.cachedTokens, total_tokens: u.totalTokens, requests: u.requests };
}

/** "Morning digest · 24 Nov 09:00" */
export function runTitle(name: string, atMs: number): string {
  const d = new Date(atMs);
  const month = d.toLocaleString('en', { month: 'short' });
  return `${name.slice(0, 120)} · ${d.getDate()} ${month} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function outcomeOf(result: RunResult, usage: Usage, overBudget: boolean, budget: number | undefined): ExecutionOutcome {
  const base = { final_text: result.finalText ?? '', usage: toAgentUsage(usage), turns: result.turns };
  if (overBudget) return { ...base, status: 'failed', error: `the run used more than its token budget of ${budget} tokens and was stopped` };
  if (result.status === 'completed') return { ...base, status: 'succeeded' };
  // Same as server schedules: an agent that ran out of turns did not finish its task.
  if (result.status === 'max_turns') return { ...base, status: 'failed', error: `the agent stopped at its limit of ${result.turns} turns before finishing` };
  if (result.status === 'aborted') return { ...base, status: 'cancelled', error: result.error?.message ?? 'the run was interrupted' };
  return { ...base, status: 'failed', error: result.error?.message ?? 'the agent stopped with an error' };
}

/** The executor of local schedules: one desktop session per run (or one kept session), run like a person would. */
export function sessionExecutor(host: ScheduledSessionHost, now: () => number = Date.now): LocalExecutor {
  return async ({ run, signal, update }, schedule, helpers) => {
    const task = schedule.task;
    let sessionId = task.session === 'continue' && schedule.session_id && host.hasLocal(schedule.session_id) ? schedule.session_id : null;
    if (!sessionId) {
      const info = await host.create({
        env: schedule.env,
        ...(schedule.serverId ? { serverId: schedule.serverId } : {}),
        ...(task.model ? { model: task.model } : {}),
        permissionMode: task.permission_mode,
        // Bypass was confirmed when the schedule was saved.
        confirmBypass: true,
        title: task.session === 'continue' ? schedule.name.slice(0, 200) : runTitle(schedule.name, (run.scheduled_for ?? run.queued_at) * 1000 || now()),
        scheduled: {
          scheduleId: schedule.id,
          ...(task.max_turns ? { maxTurns: task.max_turns } : {}),
          ...(task.tools ? { tools: task.tools } : {}),
          ...(task.system_prompt ? { systemPrompt: task.system_prompt } : {}),
        },
      });
      sessionId = info.id;
      if (task.session === 'continue') helpers.setScheduleSession(sessionId);
    }
    update({ session_id: sessionId });
    const { result, usage, overBudget } = await host.runScheduled(sessionId, task.prompt, { signal, ...(task.token_budget ? { tokenBudget: task.token_budget } : {}) });
    return { ...outcomeOf(result, usage, overBudget, task.token_budget), session_id: sessionId };
  };
}
