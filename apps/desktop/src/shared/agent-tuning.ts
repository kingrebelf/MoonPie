/**
 * Agent tuning: the knobs of the harness that used to be hard-coded in the app (context compaction, loop detection,
 * tool concurrency and output size, sub-agents, `web_fetch`, ask-mode shortcuts, LLM retries). Pure (no Node, no
 * Electron): the schema, defaults and ranges live here so the settings file, the IPC patch, the settings page and
 * the runtime all agree, and so it can be unit-tested.
 *
 * The section is flat on purpose: `applySettingsPatch` merges one level deep, so a flat object lets the page change
 * one field without resending the others.
 */
import { z } from 'zod';
import type { AgentConfig, LlmConfig } from '@moonpie/harness';

export interface AgentTuning {
  /** Summarise old turns automatically when the context fills up. */
  compactionEnabled: boolean;
  /** Fraction of the context window at which compaction starts. */
  compactionThreshold: number;
  /** Fraction of the window that recent messages may keep after compaction. */
  keepRecentFraction: number;
  /** Tool results older than this many messages are shortened first. */
  keepRecentMessages: number;
  /** Size (characters) old tool results are shortened to. */
  maxOldToolResultChars: number;
  /** Add a corrective note after this many identical calls in a row. */
  loopNudgeAfter: number;
  /** Stop the run after this many identical failing calls in a row. */
  loopAbortAfter: number;
  /** Read-only tool calls run at once. */
  toolConcurrency: number;
  /** Cap on any one tool result in characters; null = scale with the context window. */
  maxToolOutputChars: number | null;
  /** How deep sub-agents may nest; 0 switches sub-agents off. */
  subagentMaxDepth: number;
  /** Sub-agents running at once for one batch. */
  subagentConcurrency: number;
  /** Turns per sub-agent run; null = half of the parent's turns, at least 10. */
  subagentMaxTurns: number | null;
  /** Hosts (exact or `*.example.com`) `web_fetch` may reach even on a private or local address. */
  webFetchAllowedHosts: string[];
  /** Hosts `web_fetch` always refuses. */
  webFetchBlockedHosts: string[];
  /** Largest page `web_fetch` reads, in megabytes. */
  webFetchMaxMb: number;
  /** Time limit of one `web_fetch`, in seconds. */
  webFetchTimeoutSec: number;
  /** In ask mode, read-only shell commands inside the workspace run without asking. */
  askModeReadOnlyFree: boolean;
  /** Retries of a failed model request (network errors, 429, 5xx, idle timeouts). */
  llmMaxRetries: number;
  /** A model stream that sends nothing for this long is retried, in seconds. */
  llmIdleTimeoutSec: number;
}

export type AgentTuningKey = keyof AgentTuning;
export type AgentTuningNumberKey = { [K in AgentTuningKey]: AgentTuning[K] extends number | null ? K : never }[AgentTuningKey];

/** The harness's own defaults; "Reset" goes back to these. */
export function defaultAgentTuning(): AgentTuning {
  return {
    compactionEnabled: true,
    compactionThreshold: 0.75,
    keepRecentFraction: 0.3,
    keepRecentMessages: 8,
    maxOldToolResultChars: 1500,
    loopNudgeAfter: 2,
    loopAbortAfter: 6,
    toolConcurrency: 8,
    maxToolOutputChars: null,
    subagentMaxDepth: 2,
    subagentConcurrency: 4,
    subagentMaxTurns: null,
    webFetchAllowedHosts: [],
    webFetchBlockedHosts: [],
    webFetchMaxMb: 5,
    webFetchTimeoutSec: 30,
    askModeReadOnlyFree: true,
    llmMaxRetries: 4,
    llmIdleTimeoutSec: 300,
  };
}

export interface NumberRange {
  min: number;
  max: number;
  step: number;
  /** Null allowed: "automatic". */
  nullable?: boolean;
}

/** Ranges of every number. Wide enough for odd setups, narrow enough that no value breaks an agent. */
export const TUNING_RANGES: Record<AgentTuningNumberKey, NumberRange> = {
  compactionThreshold: { min: 0.4, max: 0.95, step: 0.05 },
  keepRecentFraction: { min: 0.1, max: 0.6, step: 0.05 },
  keepRecentMessages: { min: 2, max: 50, step: 1 },
  maxOldToolResultChars: { min: 200, max: 20_000, step: 100 },
  loopNudgeAfter: { min: 1, max: 10, step: 1 },
  loopAbortAfter: { min: 2, max: 30, step: 1 },
  toolConcurrency: { min: 1, max: 32, step: 1 },
  maxToolOutputChars: { min: 2000, max: 200_000, step: 1000, nullable: true },
  subagentMaxDepth: { min: 0, max: 5, step: 1 },
  subagentConcurrency: { min: 1, max: 16, step: 1 },
  subagentMaxTurns: { min: 5, max: 5000, step: 1, nullable: true },
  webFetchMaxMb: { min: 1, max: 50, step: 1 },
  webFetchTimeoutSec: { min: 5, max: 300, step: 5 },
  llmMaxRetries: { min: 0, max: 10, step: 1 },
  llmIdleTimeoutSec: { min: 30, max: 1800, step: 30 },
};

/** `example.com`, `api.example.com`, `*.example.com`, `localhost`, an IPv4 address. No scheme, path or port. */
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const MAX_HOSTS = 100;

export function isValidHostPattern(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v.length > 0 && v.length <= 253 && HOST.test(v);
}

/** Trim, lower-case, drop invalid and duplicate entries. */
export function cleanHosts(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const v = raw.trim().toLowerCase();
    if (isValidHostPattern(v) && !out.includes(v)) out.push(v);
    if (out.length >= MAX_HOSTS) break;
  }
  return out;
}

function num(key: AgentTuningNumberKey) {
  const r = TUNING_RANGES[key];
  const base = r.step >= 1 ? z.number().int().min(r.min).max(r.max) : z.number().min(r.min).max(r.max);
  return r.nullable ? base.nullable() : base;
}

const hostList = z.array(z.string().max(253)).max(MAX_HOSTS);

/** Shape accepted from the settings page (every field optional; values outside a range are refused). */
export const AgentTuningPatchSchema = z
  .object({
    compactionEnabled: z.boolean(),
    compactionThreshold: num('compactionThreshold'),
    keepRecentFraction: num('keepRecentFraction'),
    keepRecentMessages: num('keepRecentMessages'),
    maxOldToolResultChars: num('maxOldToolResultChars'),
    loopNudgeAfter: num('loopNudgeAfter'),
    loopAbortAfter: num('loopAbortAfter'),
    toolConcurrency: num('toolConcurrency'),
    maxToolOutputChars: num('maxToolOutputChars'),
    subagentMaxDepth: num('subagentMaxDepth'),
    subagentConcurrency: num('subagentConcurrency'),
    subagentMaxTurns: num('subagentMaxTurns'),
    webFetchAllowedHosts: hostList.refine((l) => l.every(isValidHostPattern), 'A host name is not valid.'),
    webFetchBlockedHosts: hostList.refine((l) => l.every(isValidHostPattern), 'A host name is not valid.'),
    webFetchMaxMb: num('webFetchMaxMb'),
    webFetchTimeoutSec: num('webFetchTimeoutSec'),
    askModeReadOnlyFree: z.boolean(),
    llmMaxRetries: num('llmMaxRetries'),
    llmIdleTimeoutSec: num('llmIdleTimeoutSec'),
  })
  .partial()
  .strict();

/** Settings-file schema: each field falls back to its default on its own, so one bad value never resets the rest. */
export function agentTuningSchema() {
  const d = defaultAgentTuning();
  const field = <K extends AgentTuningKey>(key: K, schema: z.ZodType<AgentTuning[K]>) => schema.catch(d[key]).default(d[key] as never);
  return z.object({
    compactionEnabled: field('compactionEnabled', z.boolean()),
    compactionThreshold: field('compactionThreshold', num('compactionThreshold') as z.ZodType<number>),
    keepRecentFraction: field('keepRecentFraction', num('keepRecentFraction') as z.ZodType<number>),
    keepRecentMessages: field('keepRecentMessages', num('keepRecentMessages') as z.ZodType<number>),
    maxOldToolResultChars: field('maxOldToolResultChars', num('maxOldToolResultChars') as z.ZodType<number>),
    loopNudgeAfter: field('loopNudgeAfter', num('loopNudgeAfter') as z.ZodType<number>),
    loopAbortAfter: field('loopAbortAfter', num('loopAbortAfter') as z.ZodType<number>),
    toolConcurrency: field('toolConcurrency', num('toolConcurrency') as z.ZodType<number>),
    maxToolOutputChars: field('maxToolOutputChars', num('maxToolOutputChars') as z.ZodType<number | null>),
    subagentMaxDepth: field('subagentMaxDepth', num('subagentMaxDepth') as z.ZodType<number>),
    subagentConcurrency: field('subagentConcurrency', num('subagentConcurrency') as z.ZodType<number>),
    subagentMaxTurns: field('subagentMaxTurns', num('subagentMaxTurns') as z.ZodType<number | null>),
    webFetchAllowedHosts: field('webFetchAllowedHosts', z.array(z.string()).transform(cleanHosts)),
    webFetchBlockedHosts: field('webFetchBlockedHosts', z.array(z.string()).transform(cleanHosts)),
    webFetchMaxMb: field('webFetchMaxMb', num('webFetchMaxMb') as z.ZodType<number>),
    webFetchTimeoutSec: field('webFetchTimeoutSec', num('webFetchTimeoutSec') as z.ZodType<number>),
    askModeReadOnlyFree: field('askModeReadOnlyFree', z.boolean()),
    llmMaxRetries: field('llmMaxRetries', num('llmMaxRetries') as z.ZodType<number>),
    llmIdleTimeoutSec: field('llmIdleTimeoutSec', num('llmIdleTimeoutSec') as z.ZodType<number>),
  });
}

/** Fields that differ from the defaults (for the "N changed" badge and "Reset all"). */
export function changedTuningKeys(t: AgentTuning): AgentTuningKey[] {
  const d = defaultAgentTuning();
  return (Object.keys(d) as AgentTuningKey[]).filter((k) => JSON.stringify(t[k]) !== JSON.stringify(d[k]));
}

/** The parts of the LLM client config that come from tuning. */
export function tuningLlmOptions(t: AgentTuning): Pick<LlmConfig, 'retry' | 'idleTimeoutMs'> {
  return { retry: { maxRetries: t.llmMaxRetries }, idleTimeoutMs: t.llmIdleTimeoutSec * 1000 };
}

/**
 * The parts of an `AgentConfig` that come from tuning. `permissions` holds only the ask-mode switch; the runtime
 * merges it into its own permission options.
 */
export function tuningAgentConfig(t: AgentTuning): Pick<AgentConfig, 'compaction' | 'loopDetection' | 'toolConcurrency' | 'maxToolOutputChars' | 'subagents' | 'webFetch'> & {
  askModeAllowsReadOnlyCommands: boolean;
} {
  // Stopping must come after the nudge, or the agent never gets the chance to correct itself.
  const abortAfter = Math.max(t.loopAbortAfter, t.loopNudgeAfter + 1);
  return {
    compaction: {
      enabled: t.compactionEnabled,
      threshold: t.compactionThreshold,
      keepRecentFraction: t.keepRecentFraction,
      keepRecentMessages: t.keepRecentMessages,
      maxOldToolResultChars: t.maxOldToolResultChars,
    },
    loopDetection: { nudgeAfter: t.loopNudgeAfter, abortAfter },
    toolConcurrency: t.toolConcurrency,
    ...(t.maxToolOutputChars !== null ? { maxToolOutputChars: t.maxToolOutputChars } : {}),
    subagents: {
      maxDepth: t.subagentMaxDepth,
      concurrency: t.subagentConcurrency,
      ...(t.subagentMaxTurns !== null ? { maxTurns: t.subagentMaxTurns } : {}),
    },
    webFetch: {
      ...(t.webFetchAllowedHosts.length ? { allowedHosts: [...t.webFetchAllowedHosts] } : {}),
      ...(t.webFetchBlockedHosts.length ? { blockedHosts: [...t.webFetchBlockedHosts] } : {}),
      maxBytes: t.webFetchMaxMb * 1024 * 1024,
      timeoutMs: t.webFetchTimeoutSec * 1000,
    },
    askModeAllowsReadOnlyCommands: t.askModeReadOnlyFree,
  };
}

/* ------------------------------------------------------------ fleet priority */

/** Named task priorities of the fleet board. The pool runs higher numbers first within a fleet. */
export const FLEET_PRIORITIES = [
  { value: -1, id: 'low', label: 'Low' },
  { value: 0, id: 'normal', label: 'Normal' },
  { value: 1, id: 'high', label: 'High' },
  { value: 2, id: 'urgent', label: 'Urgent' },
] as const;
export const MIN_PRIORITY = -10;
export const MAX_PRIORITY = 10;

export function priorityLabel(priority: number): string {
  const named = FLEET_PRIORITIES.find((p) => p.value === priority);
  if (named) return named.label;
  return priority > 0 ? `High (+${priority})` : `Low (${priority})`;
}
