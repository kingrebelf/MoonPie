/**
 * The streaming engine. Answers are held outside React so they keep going (and are saved) when the person looks at
 * another conversation or another page. Several conversations can be answered at once (UI-F04), one answer per
 * conversation, up to `runLimit()` (the server's chat slots). UI state is published at most ~12 times a second.
 */
import { useSyncExternalStore } from 'react';
import { ApiError, api, isAbortError } from '../../../api';
import { appendMessage, newId, settleForks, updateConversation, type ChatMsg, type ChatStats, type ChatSummary, type ChatToolCallRecord, type Conversation } from './model';
import { loadChatMemory } from './memory';
import { buildChatRequest, buildCompactRequest, compactionPoint, effectiveSystemPrompt, summaryStart } from './request';
import { chatContext, manualBoundary, planCompaction } from './context';
import { SEARCH_RESULTS, WEB_TOOLS, expandAssistant, runTool, toolLoop, type ToolBackend } from './tools';
import { isMediaTool, runMediaTool } from './media-tools';
import { prepareCall } from './tool-repair';
import { StreamTagFilter } from '@moonpie/harness/toolcall-text';
import type { CapabilitiesResponse } from '@moonpie/shared';
import type { ChatTool } from '../../../api';
import { chatStore, flushChats, samplingStore, updateChats } from './store';
import type { Sampling } from './request';

export type RunPhase = 'compacting' | 'connecting' | 'queued' | 'thinking' | 'answering' | 'tools';

export interface LiveRun {
  convId: string;
  /** Id the finished assistant message will keep (so the transcript row does not remount). */
  id: string;
  model: string;
  phase: RunPhase;
  manualCompact?: boolean;
  queuePosition: number | null;
  /** The largest position seen: the length of the lane drawn while waiting. */
  queueFrom: number;
  reasoning: string;
  content: string;
  toolCalls: ChatToolCallRecord[];
  /** Id of the tool call being run by the browser right now (phase `tools`). */
  runningCall: string | null;
  startedAt: number;
  firstTokenAt: number | null;
  thinkingMs: number | null;
  thinkingStartedAt: number | null;
  /** Estimated tokens so far. */
  tokens: number;
  /** Tokens per second over the last second or so. */
  rate: number | null;
  /** Recent `rate` samples for the sparkline (mutated in place; bump `rateVersion`). */
  rateHistory: number[];
  rateVersion: number;
}

/** The answers in flight, by conversation. Replaced (never mutated) on every publish, so React sees a new snapshot. */
let runs: ReadonlyMap<string, LiveRun> = new Map();
const controllers = new Map<string, AbortController>();
/** Conversations whose answer is starting (before the first publish), so a double click cannot start two. */
const starting = new Set<string>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of [...listeners]) fn();
};
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const getAll = (): ReadonlyMap<string, LiveRun> => runs;
const setRun = (convId: string, run: LiveRun | null): void => {
  const next = new Map(runs);
  if (run) next.set(convId, run);
  else next.delete(convId);
  runs = next;
  emit();
};

/** The default number of answers at once when the server's slot count is not known (no `monitor:read`, nothing loaded). */
export const DEFAULT_RUN_LIMIT = 2;
/** Never more than this many answers at once from one tab, however many slots the server has. */
export const MAX_RUN_LIMIT = 6;
let limit = DEFAULT_RUN_LIMIT;

/**
 * How many chats this tab answers at once: the chat slots of the replicas that are ready (`slots_total` on the
 * monitor), at least 1 and at most MAX_RUN_LIMIT; DEFAULT_RUN_LIMIT while that is unknown (null or 0).
 */
export function runLimitFor(slots: number | null | undefined): number {
  if (!slots || !(slots > 0)) return DEFAULT_RUN_LIMIT;
  return Math.max(1, Math.min(MAX_RUN_LIMIT, Math.floor(slots)));
}
export function setRunLimit(n: number): void {
  limit = Math.max(1, Math.floor(n));
}
export const runLimit = (): number => limit;

/** The answer in flight in this conversation, or null. Re-renders only when that answer changes. */
export function useLiveRun(convId: string | null | undefined): LiveRun | null {
  const get = (): LiveRun | null => (convId ? (runs.get(convId) ?? null) : null);
  return useSyncExternalStore(subscribe, get, get);
}
/** Every answer in flight, by conversation (the chat list's running markers). */
export function useLiveRuns(): ReadonlyMap<string, LiveRun> {
  return useSyncExternalStore(subscribe, getAll, getAll);
}
/** True when this conversation is being answered (no argument: any conversation). */
export const isRunning = (convId?: string): boolean => (convId === undefined ? runs.size > 0 || starting.size > 0 : runs.has(convId) || starting.has(convId));
/** How many answers are in flight. */
export const runCount = (): number => new Set([...runs.keys(), ...starting]).size;
/** True when one more conversation may start an answer now. */
export const canStartAnother = (): boolean => runCount() < limit;

/** Stop the answer in flight in this conversation (no argument: every answer). The server sees the closed connection and cancels the request. */
export function stopRun(convId?: string): void {
  if (convId === undefined) {
    for (const c of controllers.values()) c.abort();
    return;
  }
  controllers.get(convId)?.abort();
}

/**
 * What to tell the person when the answer failed. The server's codes are in docs/API.md ("Errors"); the wording here
 * says what happened and what to do, and "Try again in N s" is drawn from `retryAt` by the transcript.
 */
export function describeChatError(e: unknown, model: string): string {
  if (!(e instanceof ApiError)) return e instanceof Error && e.message ? e.message : 'The answer could not be completed.';
  if (e.isNetwork) return 'The connection to the server dropped. Check that it is running, then try again.';
  switch (e.code) {
    case 'rate_limited':
      return `Too many requests in a short time. ${sentence(e.message)}`;
    case 'quota_exceeded':
      return `The quota for this credential is used up. ${sentence(e.message)}`;
    case 'queue_full':
      return `The queue for ${model} is full. Try again in a moment.`;
    case 'queue_timeout':
      return `Your message waited too long for a free slot on ${model} and was dropped. Try again, or pick another model.`;
    case 'model_not_found':
      return `The server has no model named ${model}. Pick another model from the list.`;
    case 'model_denied':
      return `You are not allowed to use ${model}. Pick another model.`;
    case 'model_unavailable':
      return `${model} is not running right now. ${sentence(e.message)}`;
    case 'scope_denied':
    case 'forbidden':
      return 'Your role cannot use the language models on this server.';
    case 'payload_too_large':
      return 'This conversation is too large to send. Remove an attachment or start a new chat.';
    case 'upstream_error':
      return `The model stopped answering. ${sentence(e.message)}`;
    case 'incognito_disabled':
      return 'Incognito is turned off on this server, so this incognito chat cannot be answered. Nothing was sent to the model. The owner can turn incognito on under Settings, Logging, or start an ordinary chat.';
    default:
      return e.message || 'The answer could not be completed.';
  }
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return '';
  const s = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

const CHARS_PER_TOKEN = 3.8;
const PUBLISH_MS = 80;
const RATE_MS = 400;

export interface StartRunOptions {
  convId: string;
  model: string;
  vision: boolean;
  /** Offer the web tools and run what the model calls (the caller checked that this credential may use them). */
  tools?: boolean;
  /** Offer these media tools (built from `caps` by `buildMediaTools`) and run what the model calls. */
  media?: { tools: ChatTool[]; caps: CapabilitiesResponse } | null;
  /** The model window in tokens. No automatic compaction until this is known. */
  contextLimit?: number | null;
}

/** The web tools, run in the conversation's incognito session (null: an ordinary chat). */
const backendFor = (incognito: string | null): ToolBackend => ({
  search: (query, signal) => api.chat.webSearch({ query, max_results: SEARCH_RESULTS }, { signal, incognito }),
  fetch: (url, signal) => api.chat.webFetch({ url }, { signal, incognito }),
});

interface CompactInput {
  manual?: boolean;
  conv: Conversation;
  model: string;
  vision: boolean;
  sampling: Sampling;
  incognito: string | null;
  signal: AbortSignal;
  contextLimit: number | null;
  /** The tools the answer will offer (they count toward the context). */
  tools: readonly ChatTool[];
  /** Called once, when a summary is about to be written. */
  onStart: () => void;
}

/**
 * Share the summary request and storage between automatic and manual compaction.
 * Automatic compaction leaves the incoming question untouched. Manual compaction
 * preserves the latest exchange and finishes without starting a new answer.
 */
async function compactIfFull({ conv, model, vision, sampling, incognito, signal, contextLimit, tools, onStart, manual }: CompactInput): Promise<Conversation | null> {
  const systemPrompt = effectiveSystemPrompt(sampling, conv.systemPrompt);
  const input = { messages: conv.messages, systemPrompt, memory: '', tools, vision, limit: contextLimit ?? 0 };
  const boundary = manual ? manualBoundary(conv.messages) : null;
  const plan = manual
    ? boundary === null ? null : {
      upTo: boundary, used: chatContext(input).used ?? 0, replaced: boundary - (summaryStart(conv.messages)?.index ?? 0),
    }
    : planCompaction(input, compactionPoint(sampling.autoCompact, contextLimit));
  if (!plan) return null;
  onStart();
  let text = '';
  let tokens: number | null = null;
  let complete = false;
  try {
    const req = buildCompactRequest({ model, messages: conv.messages, sampling, vision, systemPrompt: conv.systemPrompt, upTo: plan.upTo });
    for await (const ev of api.chat.stream(req, { signal, priority: 'interactive', incognito })) {
      if (ev.type === 'content') text += ev.delta;
      else if (ev.type === 'usage') tokens = ev.completion_tokens;
      else if (ev.type === 'done') complete = ev.finish_reason === 'stop';
    }
  } catch (e) {
    if (isAbortError(e) || signal.aborted) throw e;
    return null;
  }
  // A model that thinks anyway may leave its thinking in the text.
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!complete || !text || signal.aborted || /<think>/i.test(text)) return null;
  // A late response must never overwrite a deletion, an edit, or a different branch.
  const latest = chatStore.get().conversations.find((c) => c.id === conv.id);
  if (!latest || latest.messages !== conv.messages) return null;
  const target = conv.messages[plan.upTo];
  if (!target) return null;
  const summary: ChatSummary = { text, replaced: plan.replaced, fromTokens: plan.used, at: Date.now() };
  if (tokens !== null) summary.tokens = tokens;
  const put = (c: Conversation): Conversation => ({ ...c, updatedAt: summary.at, messages: c.messages.map((m) => (m.id === target.id ? { ...m, summary } : m)) });
  updateChats((d) => updateConversation(d, conv.id, put));
  if (!incognito) flushChats();
  return put(latest);
}

function initialRun(convId: string, model: string, startedAt: number): LiveRun {
  return {
    convId, id: newId('m'), model, phase: 'connecting', queuePosition: null, queueFrom: 0, reasoning: '', content: '', toolCalls: [], runningCall: null,
    startedAt, firstTokenAt: null, thinkingMs: null, thinkingStartedAt: null, tokens: 0, rate: null, rateHistory: [], rateVersion: 0,
  };
}

export type CompactResult = 'saved' | 'busy' | 'empty' | 'cancelled' | 'failed';

export async function compactNow({ convId, model, vision, contextLimit = null }: StartRunOptions): Promise<CompactResult> {
  if (isRunning(convId) || !canStartAnother()) return 'busy';
  const conv = chatStore.get().conversations.find((c) => c.id === convId);
  if (!conv || manualBoundary(conv.messages) === null) return 'empty';
  const ctrl = new AbortController();
  controllers.set(convId, ctrl);
  setRun(convId, { ...initialRun(convId, model, Date.now()), phase: 'compacting', manualCompact: true });
  try {
    const saved = await compactIfFull({
      conv, model, vision, sampling: samplingStore.get(), incognito: conv.incognito ?? null,
      signal: ctrl.signal, contextLimit, tools: [], manual: true, onStart: () => {},
    });
    return ctrl.signal.aborted ? 'cancelled' : saved ? 'saved' : 'failed';
  } catch (e) {
    return ctrl.signal.aborted || isAbortError(e) ? 'cancelled' : 'failed';
  } finally {
    controllers.delete(convId);
    setRun(convId, null);
  }
}

/** Remove only the newest summary on this branch. Original messages and earlier summaries stay intact. */
export function undoCompaction(convId: string): boolean {
  if (isRunning(convId)) return false;
  const conv = chatStore.get().conversations.find((c) => c.id === convId);
  const cut = conv && summaryStart(conv.messages);
  if (!conv || !cut) return false;
  const messages = conv.messages.map((m, i) => {
    if (i !== cut.index) return m;
    const { summary: _summary, ...rest } = m;
    return rest;
  });
  updateChats((d) => updateConversation(d, convId, (c) => ({ ...c, messages, updatedAt: Date.now() })));
  if (!conv.incognito) flushChats();
  return true;
}

/** Answer the conversation as it stands in the store (its last message should be the user's). Resolves when the answer is saved. */
export async function startRun({ convId, model, vision, tools = false, media = null, contextLimit = null }: StartRunOptions): Promise<void> {
  // One answer per conversation, and no more at once than the limit.
  if (isRunning(convId) || !canStartAnother()) return;
  const found = chatStore.get().conversations.find((c) => c.id === convId);
  if (!found || found.messages.length === 0) return;
  // Replaced by the compacted conversation when older messages are summarised first.
  let conv: Conversation = found;
  starting.add(convId);
  const sampling = samplingStore.get();
  // Every request of an incognito chat carries its session; every request of an ordinary chat says it is ordinary,
  // so a studio page with incognito on does not change what this answer leaves behind.
  const incognito = conv.incognito ?? null;
  const backend = backendFor(incognito);
  const ctrl = new AbortController();
  controllers.set(convId, ctrl);
  // The user's memories ride with ordinary chats only; an incognito chat leaves the user's profile out of it.
  // Fetched in the first round (after the run is published), once per answer.
  let memory: string | null = null;

  const startedAt = Date.now();
  // Working copy; `publish` hands React a fresh object so memoised rows update.
  const w = initialRun(convId, model, startedAt);
  let chars = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const publishNow = (): void => {
    timer = null;
    w.tokens = Math.round(chars / CHARS_PER_TOKEN);
    starting.delete(convId);
    setRun(convId, { ...w, toolCalls: w.toolCalls.map((t) => ({ ...t })) });
  };
  const publish = (): void => {
    if (!timer) timer = setTimeout(publishNow, PUBLISH_MS);
  };
  publishNow();

  // Rate meter: tokens over a sliding window, sampled a few times a second.
  const marks: { t: number; chars: number }[] = [];
  const meter = setInterval(() => {
    if (w.firstTokenAt === null) return;
    const now = Date.now();
    marks.push({ t: now, chars });
    while (marks.length > 2 && now - (marks[0]?.t ?? now) > 1600) marks.shift();
    const first = marks[0];
    if (first && now - first.t > 300) {
      w.rate = (chars - first.chars) / CHARS_PER_TOKEN / ((now - first.t) / 1000);
      w.rateHistory.push(w.rate);
      if (w.rateHistory.length > 48) w.rateHistory.shift();
      w.rateVersion++;
      publish();
    }
  }, RATE_MS);

  const first = (): void => {
    if (w.firstTokenAt === null) w.firstTokenAt = Date.now();
  };
  const endThinking = (): void => {
    if (w.thinkingStartedAt !== null && w.thinkingMs === null) w.thinkingMs = Date.now() - w.thinkingStartedAt;
  };

  type UsageSum = { completion: number; prompt: number; cached: number; rate: number | null };
  // Assigned inside the round closure, so read through `as` below (control-flow narrowing does not see it).
  let usage = null as UsageSum | null;
  /** Prompt + completion of the latest round: what is in the model's context after it (the context meter). */
  let lastRound = null as number | null;
  /** `content` length at the end of each round that called tools. */
  const rounds: number[] = [];
  let finish = null as string | null;
  let error: string | null = null;
  let retryAt: number | null = null;
  let queuedMs = 0;
  let queuedSince: number | null = null;

  const anyTools = tools || (media?.tools.length ?? 0) > 0;
  /** Every tool this answer offers: what a call's name and arguments are checked against. */
  const offered: ChatTool[] = [...(tools ? WEB_TOOLS : []), ...(media?.tools ?? [])];
  const addReasoning = (text: string, n: number): void => {
    if (!text) return;
    if (w.thinkingStartedAt === null) w.thinkingStartedAt = Date.now();
    if (n > 0 && w.reasoning && !w.reasoning.endsWith('\n') && reasoningRound !== n) w.reasoning += '\n\n';
    reasoningRound = n;
    w.reasoning += text;
  };
  /** One model round: stream it into the working copy and say which tool calls it ended with. */
  const round = async (n: number, offerTools: boolean): Promise<{ finish: string | null; calls: ChatToolCallRecord[] }> => {
    const pending = n === 0 ? [] : expandAssistant({ content: w.content, toolCalls: w.toolCalls, rounds }, true);
    memory ??= sampling.useMemory && !incognito ? await loadChatMemory(ctrl.signal) : '';
    const req = buildChatRequest({ model, messages: conv.messages, sampling, vision, systemPrompt: conv.systemPrompt, tools, pending, noMoreTools: anyTools && !offerTools, memory, ...(media?.tools.length ? { extraTools: media.tools } : {}) });
    const base = w.toolCalls.length;
    let roundFinish: string | null = null;
    // With tools on, calls the model writes as text (`<tool_call>…`, `<function=…>`) are held back from the answer
    // and picked up when the round ends, the way the agent harness does it.
    const filter = anyTools ? new StreamTagFilter() : null;
    liveFilter = filter ? { filter, round: n } : null;
    if (n > 0) {
      w.phase = 'connecting';
      w.runningCall = null;
      publish();
    }
    for await (const ev of api.chat.stream(req, { signal: ctrl.signal, priority: 'interactive', incognito })) {
      switch (ev.type) {
        case 'queue':
          // Position 0 is "running at once"; anything else is a place in the line (header at admission, then comments).
          if (ev.position > 0 && (w.firstTokenAt === null || n > 0)) {
            if (queuedSince === null) queuedSince = Date.now();
            w.phase = 'queued';
            w.queuePosition = ev.position;
            w.queueFrom = Math.max(w.queueFrom, ev.position);
          }
          break;
        case 'reasoning':
          first();
          w.phase = 'thinking';
          // Thinking of a later round goes under the same block, a line apart.
          addReasoning(ev.delta, n);
          chars += ev.delta.length;
          break;
        case 'content': {
          first();
          chars += ev.delta.length;
          if (!filter) {
            endThinking();
            w.phase = 'answering';
            w.content += ev.delta;
            break;
          }
          const out = filter.push(ev.delta);
          addReasoning(out.thinking, n);
          if (out.text) {
            endThinking();
            w.phase = 'answering';
            w.content += out.text;
          }
          break;
        }
        case 'tool_call': {
          first();
          endThinking();
          w.phase = 'answering';
          const at = base + ev.index;
          const slot: ChatToolCallRecord = w.toolCalls[at] ?? { id: '', name: '', arguments: '', at: w.content.length };
          slot.id = ev.id || slot.id || `call_${n}_${ev.index}`;
          slot.name = ev.name || slot.name;
          slot.arguments = ev.arguments;
          if (anyTools) slot.round = n;
          w.toolCalls[at] = slot;
          chars += ev.delta.length;
          break;
        }
        case 'usage':
          lastRound = ev.prompt_tokens + ev.completion_tokens;
          usage = {
            completion: (usage?.completion ?? 0) + ev.completion_tokens, prompt: (usage?.prompt ?? 0) + ev.prompt_tokens,
            cached: (usage?.cached ?? 0) + ev.cached_tokens, rate: ev.tokens_per_s ?? usage?.rate ?? null,
          };
          break;
        case 'done':
          roundFinish = ev.finish_reason;
          break;
      }
      if (queuedSince !== null && ev.type !== 'queue') {
        queuedMs += Date.now() - queuedSince;
        queuedSince = null;
        w.queuePosition = null;
      }
      publish();
    }
    finish = roundFinish;
    liveFilter = null;
    if (filter) {
      const rest = filter.flush();
      addReasoning(rest.thinking, n);
      // Held-back text or a text-form call ends this round's thinking, as visible text would.
      if (rest.text || rest.calls.length) endThinking();
      w.content += rest.text;
      // Text-form calls count only when the round offered tools and the model made no structured call.
      const structured = w.toolCalls.slice(base).some((t) => t?.name);
      if (offerTools && !structured) {
        for (const [i, t] of rest.calls.entries()) {
          w.toolCalls[base + i] = { id: `call_text_${n}_${i}`, name: t.name, arguments: t.arguments, at: w.content.length, round: n, fix: 'text' };
        }
      }
      publish();
    }
    const calls = w.toolCalls.slice(base).filter((t): t is ChatToolCallRecord => Boolean(t?.name));
    // Ids must be unique within the answer: the tool results refer to them.
    for (const [i, t] of calls.entries()) if (w.toolCalls.some((o, k) => o && o !== t && o.id === t.id && k < base + i)) t.id = `${t.id}_${n}_${i}`;
    if (anyTools && offerTools && calls.length > 0) rounds.push(w.content.length);
    return { finish: roundFinish, calls: anyTools ? calls : [] };
  };
  let reasoningRound = 0;
  /** The text filter of the round that is streaming, so text it holds back is kept if the stream breaks off. */
  let liveFilter = null as { filter: StreamTagFilter; round: number } | null;

  try {
    const compacted = await compactIfFull({
      conv, model, vision, sampling, incognito, signal: ctrl.signal, contextLimit,
      tools: [...(tools ? WEB_TOOLS : []), ...(media?.tools ?? [])],
      onStart: () => {
        w.phase = 'compacting';
        publishNow();
      },
    });
    if (compacted) {
      conv = compacted;
      w.phase = 'connecting';
      publishNow();
    }
    await toolLoop({
      round,
      signal: ctrl.signal,
      maxRounds: sampling.toolRounds,
      execute: async (call) => {
        // Repair the name and arguments first; what cannot be repaired goes back to the model with what to fix.
        const prepared = prepareCall(call, offered);
        if (!prepared.ok) {
          call.result = JSON.stringify({ error: prepared.message });
          call.error = prepared.error;
          publishNow();
          return { malformed: true };
        }
        call.name = prepared.name;
        call.arguments = prepared.arguments;
        if (prepared.fix && !call.fix) call.fix = prepared.fix;
        w.phase = 'tools';
        w.runningCall = call.id;
        publishNow();
        const t0 = Date.now();
        if (media && isMediaTool(call.name)) {
          const outcome = await runMediaTool(call, { caps: media.caps, signal: ctrl.signal, incognito, onProgress: (p) => { call.progress = p; publish(); } });
          delete call.progress;
          call.result = outcome.result;
          if (outcome.error) call.error = outcome.error;
          if (outcome.media) call.media = outcome.media;
          call.ms = Date.now() - t0;
          w.runningCall = null;
          publishNow();
          return;
        }
        const outcome = await runTool(call, backend, ctrl.signal);
        call.result = outcome.result;
        if (outcome.error) call.error = outcome.error;
        call.ms = Date.now() - t0;
        w.runningCall = null;
        publishNow();
      },
      skip: (call, _round, reason) => {
        call.result = JSON.stringify({ error: reason });
        call.error = reason;
        publish();
      },
    });
  } catch (e) {
    if (!isAbortError(e) && !ctrl.signal.aborted) {
      error = describeChatError(e, model);
      if (e instanceof ApiError && e.retryAfter !== undefined && e.retryAfter > 0) retryAt = Date.now() + e.retryAfter * 1000;
    }
  } finally {
    if (liveFilter) {
      // Stopped or failed mid-round: keep the held-back text (a possible tag start); calls in it are not run.
      const rest = liveFilter.filter.flush();
      addReasoning(rest.thinking, liveFilter.round);
      w.content += rest.text;
    }
    clearInterval(meter);
    if (timer) clearTimeout(timer);
  }

  const stopped = ctrl.signal.aborted;
  const endedAt = Date.now();
  endThinking();
  const toolCalls = w.toolCalls.filter((t): t is ChatToolCallRecord => Boolean(t?.name));
  // Progress is for the live card only.
  for (const t of toolCalls) delete t.progress;
  const hasOutput = w.content.trim() !== '' || w.reasoning.trim() !== '' || toolCalls.length > 0;

  if (hasOutput || error) {
    const tokens = usage?.completion ?? Math.round(chars / CHARS_PER_TOKEN);
    const span = w.firstTokenAt !== null ? (endedAt - w.firstTokenAt) / 1000 : 0;
    const stats: ChatStats = {
      tokens,
      tokPerSec: usage?.rate ?? (span > 0.05 && tokens > 0 ? tokens / span : null),
      ttftMs: w.firstTokenAt !== null ? w.firstTokenAt - startedAt : null,
      thinkingMs: w.thinkingMs,
    };
    if (usage) {
      stats.promptTokens = usage.prompt;
      stats.cachedTokens = usage.cached;
      if (lastRound !== null) stats.contextTokens = lastRound;
    } else stats.estimated = true;
    if (queuedMs > 0) stats.queuedMs = queuedMs;
    if (stopped) stats.stopped = true;
    if (finish) stats.finish = finish;
    const msg: ChatMsg = { id: w.id, role: 'assistant', content: w.content, createdAt: endedAt, model };
    if (w.reasoning) msg.reasoning = w.reasoning;
    if (toolCalls.length) msg.toolCalls = toolCalls;
    if (rounds.length) msg.rounds = rounds;
    if (hasOutput) msg.stats = stats;
    if (error) msg.error = error;
    if (retryAt !== null) msg.retryAt = retryAt;
    // The conversation may have been deleted while the answer streamed; then there is nothing to add to.
    updateChats((d) => updateConversation(d, convId, (c) => settleForks(appendMessage(c, msg, endedAt))));
    // An incognito chat is not saved; flushing writes only the saved chats, and only when they changed.
    if (!incognito) flushChats();
  } else {
    // Nothing came back (stopped before the first token): a branch opened for this answer would be empty.
    updateChats((d) => updateConversation(d, convId, settleForks));
  }

  starting.delete(convId);
  controllers.delete(convId);
  setRun(convId, null);
}
