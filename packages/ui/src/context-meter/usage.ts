/**
 * The context meter's maths, pure: how full a context window is, how the parts split it, and when the meter turns
 * from calm to warning to danger. Used by the web chat, agent sessions and the desktop app.
 */
import type { ContextPartKey } from '@moonpie/shared';

export interface ContextPartInput {
  key: ContextPartKey;
  tokens: number;
  /** The part's size is an estimate (default true). */
  estimated?: boolean;
}

/** What the meter and the breakdown draw. */
export interface ContextUsageInput {
  /** Tokens in context now; null when nothing is known yet. */
  used: number | null;
  /** Context window of the model (or the agent's window). */
  limit: number;
  /** Automatic compaction starts above this; null or absent when nothing compacts (chat). */
  compactAt?: number | null;
  /** `used` is the server's count of the last request (true) or an estimate. */
  measured: boolean;
  parts: readonly ContextPartInput[];
}

export type ContextLevel = 'calm' | 'warning' | 'danger';

export interface ContextRow {
  key: ContextPartKey | 'buffer' | 'free';
  label: string;
  tokens: number;
  /** Share of the window, 0..1. */
  share: number;
  estimated: boolean;
  /** CSS colour (a token). */
  color: string;
}

export interface ContextView {
  used: number;
  limit: number;
  /** used / limit, 0..1 (clamped). */
  fill: number;
  level: ContextLevel;
  measured: boolean;
  compactAt: number | null;
  /** Parts with tokens, in drawing order, then the compaction buffer and the free space. */
  rows: ContextRow[];
}

export const CONTEXT_PART_LABELS: Record<ContextPartKey | 'buffer' | 'free', string> = {
  messages: 'Messages',
  attachments: 'Attachments',
  system_tools: 'System tools',
  mcp_tools: 'MCP tools',
  system_prompt: 'System prompt',
  skills: 'Skills',
  instructions: 'Instruction files',
  memory: 'Memory',
  since_update: 'Since last update',
  buffer: 'Autocompact buffer',
  free: 'Free space',
};

const PART_ORDER: readonly ContextPartKey[] = ['messages', 'attachments', 'system_tools', 'mcp_tools', 'system_prompt', 'skills', 'instructions', 'memory', 'since_update'];

const PART_COLORS: Record<ContextPartKey | 'buffer' | 'free', string> = {
  messages: 'var(--mp-series-1)',
  attachments: 'var(--mp-series-6)',
  system_tools: 'var(--mp-series-2)',
  mcp_tools: 'var(--mp-series-3)',
  system_prompt: 'var(--mp-series-4)',
  skills: 'var(--mp-series-5)',
  instructions: 'var(--mp-series-7)',
  memory: 'var(--mp-series-8)',
  since_update: 'var(--mp-series-other)',
  buffer: 'var(--mp-ink-4)',
  free: 'var(--mp-line-2)',
};

export const CONTEXT_LEVEL_COLORS: Record<ContextLevel, string> = {
  calm: 'var(--mp-accent)',
  warning: 'var(--mp-gold)',
  danger: 'var(--mp-danger)',
};

/**
 * How worried to look. Without compaction (chat): warning from 80 % of the window, danger from 95 %. With
 * compaction (agents): warning within 10 % of the window below the compaction point, danger at it (the next step
 * compacts) or from 95 %.
 */
export function contextLevel(used: number, limit: number, compactAt: number | null = null): ContextLevel {
  if (!(limit > 0) || !(used > 0)) return 'calm';
  const dangerAt = compactAt !== null && compactAt > 0 ? Math.min(compactAt, limit * 0.95) : limit * 0.95;
  const warnAt = compactAt !== null && compactAt > 0 ? Math.max(0, Math.min(compactAt - limit * 0.1, limit * 0.8)) : limit * 0.8;
  if (used >= dangerAt) return 'danger';
  if (used >= warnAt) return 'warning';
  return 'calm';
}

/**
 * Scale estimated parts so they add up to a measured total, keeping their proportions: whole tokens, largest
 * remainder first, so the sum is exact. With no estimate at all, the whole total is `messages`.
 */
export function scaleParts<P extends ContextPartInput>(parts: readonly P[], total: number): P[] {
  const target = Math.max(0, Math.round(total));
  const sum = parts.reduce((n, p) => n + Math.max(0, p.tokens), 0);
  if (sum <= 0) {
    const out = parts.map((p) => ({ ...p, tokens: 0 }));
    const messages = out.find((p) => p.key === 'messages');
    if (messages) messages.tokens = target;
    else if (target > 0) out.push({ key: 'messages', tokens: target, estimated: true } as P);
    return out;
  }
  const raw = parts.map((p) => (Math.max(0, p.tokens) / sum) * target);
  const out = parts.map((p, i) => ({ ...p, tokens: Math.floor(raw[i]!) }));
  let left = target - out.reduce((n, p) => n + p.tokens, 0);
  const order = raw.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]!.tokens += 1;
    left -= 1;
  }
  return out;
}

/** Everything the meter and the breakdown draw, from the numbers. */
export function contextView(input: ContextUsageInput): ContextView {
  const limit = Math.max(0, input.limit);
  const partSum = input.parts.reduce((n, p) => n + Math.max(0, p.tokens), 0);
  const used = Math.max(0, input.used ?? partSum);
  const compactAt = input.compactAt != null && input.compactAt > 0 && input.compactAt < limit ? input.compactAt : null;
  const share = (n: number): number => (limit > 0 ? n / limit : 0);
  const rows: ContextRow[] = [];
  for (const key of PART_ORDER) {
    const tokens = input.parts.filter((p) => p.key === key).reduce((n, p) => n + Math.max(0, p.tokens), 0);
    if (tokens <= 0) continue;
    const estimated = input.parts.some((p) => p.key === key && p.estimated !== false);
    rows.push({ key, label: CONTEXT_PART_LABELS[key], tokens, share: share(tokens), estimated, color: PART_COLORS[key] });
  }
  // Parts known only as a total: the rest of `used` is drawn as messages so the bar matches the number.
  const unexplained = used - rows.reduce((n, r) => n + r.tokens, 0);
  if (unexplained > 0) {
    const messages = rows.find((r) => r.key === 'messages');
    if (messages) {
      messages.tokens += unexplained;
      messages.share = share(messages.tokens);
    } else rows.unshift({ key: 'messages', label: CONTEXT_PART_LABELS.messages, tokens: unexplained, share: share(unexplained), estimated: !input.measured, color: PART_COLORS.messages });
  }
  const buffer = compactAt !== null ? limit - compactAt : 0;
  if (buffer > 0) rows.push({ key: 'buffer', label: CONTEXT_PART_LABELS.buffer, tokens: buffer, share: share(buffer), estimated: false, color: PART_COLORS.buffer });
  const free = Math.max(0, limit - used - buffer);
  rows.push({ key: 'free', label: CONTEXT_PART_LABELS.free, tokens: free, share: share(free), estimated: false, color: PART_COLORS.free });
  return {
    used,
    limit,
    fill: limit > 0 ? Math.min(1, used / limit) : 0,
    level: contextLevel(used, limit, compactAt),
    measured: input.measured,
    compactAt,
    rows,
  };
}

/** 302.8K, 1M, 9.2K, 102: the meter's compact token counts. */
export function formatContextTokens(n: number): string {
  const a = Math.abs(n);
  const trim = (v: number): string => (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '');
  if (a >= 999_950) return `${trim(n / 1_000_000)}M`;
  if (a >= 1000) return `${trim(n / 1000)}K`;
  return String(Math.round(n));
}

/** 30%, 0.9%, 0.0%: whole percent from 10 % up, one decimal below. */
export function formatContextShare(share: number): string {
  const pct = share * 100;
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

/** The meter's accessible name: "Context: 30% used, 302.8K of 1M tokens". */
export function contextAriaLabel(view: Pick<ContextView, 'used' | 'limit' | 'fill' | 'measured' | 'compactAt'>): string {
  const base = `Context: ${Math.round(view.fill * 100)}% used, ${formatContextTokens(view.used)} of ${formatContextTokens(view.limit)} tokens${view.measured ? '' : ' (estimated)'}`;
  return view.compactAt !== null ? `${base}; compacts at ${formatContextTokens(view.compactAt)}` : base;
}
