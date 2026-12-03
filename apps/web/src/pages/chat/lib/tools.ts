/**
 * Web tools for plain chat, run from the browser.
 *
 * The server does not execute tools for `/v1/chat/completions`: the router passes `tools` and `tool_calls` through to
 * the model and back (apps/server/src/llm/routes.ts), and only server-side agents get a tool runner. What the server
 * does offer is `POST /v1/tools/web-search` and `POST /v1/tools/web-fetch` (scope `agents`, behind
 * `settings.web_tools.enabled`, every outbound request through its SSRF guard). So the loop lives here: offer the two
 * functions to the model, run what it calls through those routes, hand the results back, repeat.
 *
 * Arguments are read leniently and calls written as text are picked up (`tool-repair.ts`, built on the harness's
 * parsers); a call that still cannot be read is answered with a message saying exactly what to fix, and the model
 * gets a retry that does not count against the round limit (`MAX_REPAIR_RETRIES`).
 *
 * This file is pure (no DOM, no React, no API import): the engine supplies the model round and the tool runner.
 */
import { parseToolArguments } from '@moonpie/harness/json-repair';
import type { ChatMessage, ChatTool, ChatToolCall, WebFetchResult, WebSearchResult } from '../../../api';
import type { ChatMsg, ChatToolCallRecord } from './model';
import { wireArguments } from './tool-repair';

/**
 * Model rounds that may end in tool calls, by default (the person can change it: `Sampling.toolRounds`). One more
 * round follows with tools switched off, so there is always an answer.
 */
export const MAX_TOOL_ROUNDS = 8;
/** The range the "Tool steps" setting accepts. */
export const TOOL_ROUNDS_LIMITS = { min: 1, max: 24 } as const;
/**
 * Extra rounds given when every call of a round had arguments that could not be used: the model was told what to
 * fix, and asking again should not use up its steps.
 */
export const MAX_REPAIR_RETRIES = 2;
/** Tool calls run per round; the rest are answered with an error so the model can ask again. */
export const MAX_CALLS_PER_ROUND = 4;
/** Characters of one tool result given to the model (and kept in the chat). About 1,500 tokens. */
export const TOOL_RESULT_LIMIT = 6000;
export const SEARCH_RESULTS = 6;

export const WEB_TOOLS: ChatTool[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web. Returns a numbered list of results with title, URL and a short snippet. Use it for facts that may have changed or that you are unsure about.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'What to search for.' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch one public web page by URL and return its readable text. Use it to read a search result in full.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'An http or https address.' } }, required: ['url'] },
    },
  },
];

export const TOOL_LABEL: Record<string, string> = { web_search: 'Web search', web_fetch: 'Read page' };

/** The two server routes, as the loop needs them. */
export interface ToolBackend {
  search(query: string, signal: AbortSignal): Promise<WebSearchResult>;
  fetch(url: string, signal: AbortSignal): Promise<WebFetchResult>;
}

export interface ToolOutcome {
  /** Text for the model. On failure it is a short JSON error, so the model can say what went wrong. */
  result: string;
  error?: string;
}

export function clip(text: string, limit: number = TOOL_RESULT_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[… ${(text.length - limit).toLocaleString('en-US')} more characters not shown]`;
}

/**
 * The arguments as an object, repaired when the model wrote near-JSON (single quotes, trailing commas, a code
 * fence…). Null when they are not an object or were cut off before they ended.
 */
export function parseArgs(raw: string): Record<string, unknown> | null {
  const res = parseToolArguments(raw || '{}');
  return res.ok && !res.truncated ? res.value : null;
}

export function formatSearch(r: WebSearchResult): string {
  if (r.results.length === 0) return `No results for "${r.query}".`;
  return r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.snippet ? `\n   ${x.snippet}` : ''}`).join('\n');
}

export function formatFetch(r: WebFetchResult): string {
  const head = `${r.url} (HTTP ${r.status}, ${r.content_type.split(';')[0]}${r.truncated ? ', cut short by the server' : ''})`;
  return `${head}\n\n${r.text.trim()}`;
}

const failure = (message: string): ToolOutcome => ({ result: JSON.stringify({ error: message }), error: message });

/** Run one tool call. Never throws except when aborted: a failure becomes the result the model reads. */
export async function runTool(call: Pick<ChatToolCallRecord, 'name' | 'arguments'>, backend: ToolBackend, signal: AbortSignal): Promise<ToolOutcome> {
  const args = parseArgs(call.arguments);
  if (!args) return failure('The arguments were not valid JSON.');
  try {
    if (call.name === 'web_search') {
      const query = typeof args['query'] === 'string' ? args['query'].trim() : '';
      if (!query) return failure('web_search needs a "query" string.');
      return { result: clip(formatSearch(await backend.search(query.slice(0, 500), signal))) };
    }
    if (call.name === 'web_fetch') {
      const url = typeof args['url'] === 'string' ? args['url'].trim() : '';
      if (!/^https?:\/\//i.test(url)) return failure('web_fetch needs a "url" that starts with http:// or https://.');
      return { result: clip(formatFetch(await backend.fetch(url, signal))) };
    }
    return failure(`There is no tool named "${call.name}". The tools are web_search and web_fetch.`);
  } catch (e) {
    if (signal.aborted) throw e;
    const message = e instanceof Error && e.message ? e.message : 'The tool failed.';
    return failure(message);
  }
}

// ---------------------------------------------------------------- replaying an answer that used tools

// The server's chat template parses replayed arguments, so they always go back as valid JSON.
const asWire = (t: ChatToolCallRecord): ChatToolCall => ({ id: t.id, type: 'function', function: { name: t.name, arguments: wireArguments(t.arguments) } });

/**
 * The API messages of one stored answer. Without tool rounds that is one assistant message. With them it is, per
 * round, the assistant message that made the calls and one `tool` message per call, then the final text.
 * Calls that never got a result (the answer was stopped mid-tool) are left out, so the transcript stays valid.
 */
export function expandAssistant(m: Pick<ChatMsg, 'content' | 'toolCalls' | 'rounds'>, withTools: boolean): ChatMessage[] {
  const rounds = m.rounds ?? [];
  const calls = (m.toolCalls ?? []).filter((t) => t.round !== undefined && t.result !== undefined);
  if (!withTools || rounds.length === 0 || calls.length === 0) {
    const text = m.content.trim();
    return text ? [{ role: 'assistant', content: text }] : [];
  }
  const out: ChatMessage[] = [];
  let pos = 0;
  rounds.forEach((end, r) => {
    const mine = calls.filter((t) => t.round === r);
    const text = m.content.slice(pos, end).trim();
    pos = Math.max(pos, Math.min(end, m.content.length));
    if (mine.length === 0) {
      if (text) out.push({ role: 'assistant', content: text });
      return;
    }
    out.push({ role: 'assistant', content: text || null, tool_calls: mine.map(asWire) });
    for (const t of mine) out.push({ role: 'tool', tool_call_id: t.id, content: t.result ?? '' });
  });
  const rest = m.content.slice(pos).trim();
  if (rest) out.push({ role: 'assistant', content: rest });
  return out;
}

// ---------------------------------------------------------------- the loop

export interface RoundResult {
  /** Why the model stopped (`tool_calls` asks for another round). */
  finish: string | null;
  /** Calls of this round, complete (name and arguments). */
  calls: ChatToolCallRecord[];
}

export interface ToolLoopDeps {
  /**
   * Ask the model once. `round` counts from 0; `offerTools` is false for the closing round after the limit.
   * It resolves when the stream ended and rejects on a transport error or an abort.
   */
  round(round: number, offerTools: boolean): Promise<RoundResult>;
  /**
   * Run one call and record its outcome (the engine shows it and adds it to the next request). Resolve with
   * `{ malformed: true }` when the call was not run because its arguments could not be used.
   */
  execute(call: ChatToolCallRecord, round: number): Promise<void | ExecuteOutcome>;
  /** A call that was not run because the round asked for too many. */
  skip(call: ChatToolCallRecord, round: number, reason: string): void;
  signal: AbortSignal;
  maxRounds?: number;
  maxCallsPerRound?: number;
  /** Rounds that may be spent fixing malformed calls without counting against `maxRounds`. */
  maxRepairRetries?: number;
}

export interface ExecuteOutcome {
  malformed?: boolean;
}

export interface ToolLoopResult {
  rounds: number;
  /** The last finish reason of the model. */
  finish: string | null;
  /** True when the round limit was reached and the closing round ran without tools. */
  limited: boolean;
  /** Retry rounds used because every call of a round was malformed. */
  repairs: number;
}

/**
 * Model round, tools, model round, … until the model answers without calling a tool, the limit is reached, or the
 * signal aborts. Calls of one round run one after another, in the order the model made them. A round in which every
 * call was malformed (the model was told what to fix) does not count, up to `maxRepairRetries` times.
 */
export async function toolLoop(deps: ToolLoopDeps): Promise<ToolLoopResult> {
  const maxRounds = deps.maxRounds ?? MAX_TOOL_ROUNDS;
  const maxCalls = deps.maxCallsPerRound ?? MAX_CALLS_PER_ROUND;
  const maxRepairs = deps.maxRepairRetries ?? MAX_REPAIR_RETRIES;
  let finish: string | null = null;
  let counted = 0;
  let repairs = 0;
  for (let round = 0; ; round++) {
    const offer = counted < maxRounds;
    const res = await deps.round(round, offer);
    finish = res.finish;
    if (!offer) return { rounds: round + 1, finish, limited: true, repairs };
    if (res.calls.length === 0 || deps.signal.aborted) return { rounds: round + 1, finish, limited: false, repairs };
    let ran = 0;
    let malformed = 0;
    for (const [i, call] of res.calls.entries()) {
      if (deps.signal.aborted) return { rounds: round + 1, finish, limited: false, repairs };
      if (i >= maxCalls) {
        deps.skip(call, round, `Only ${maxCalls} tool calls are run per step. Ask again for this one.`);
        continue;
      }
      ran++;
      const out = await deps.execute(call, round);
      if (out && out.malformed) malformed++;
    }
    if (ran > 0 && malformed === ran && repairs < maxRepairs) repairs++;
    else counted++;
  }
}
