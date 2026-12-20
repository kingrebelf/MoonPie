/**
 * Mock LLM routes (ARCHITECTURE section 6), in the shapes of `apps/server/src/llm/routes.ts`: models, the
 * generation routes of both dialects, decisions, batches and the web tools. Streaming chat holds one of the model's
 * slots while it runs, so a busy model queues the next request (`X-MoonPie-Queue-Position`, `: queue N`).
 */
import { BatchCreateSchema } from '../types';
import type {
  ActiveModel, AnthropicMessage, Batch, BatchResult, ChatCompletion, ChatCompletionChunk, Completion, DecideAnswer, DecideResult, Embeddings, FinishReason,
  Health, LlamaTimings, LlmModelInfo, ResponsesResult, Usage, WebFetchResult, WebSearchResult,
} from '../types';
import { A, B, N, S, err, errAnthropic, errOpenAI, json, sleep, sse } from './router';
import type { Ctx, MockFlags, Router, SseSink } from './router';
import { pickAnswer } from './corpus';
import { hash01, hashStr, makeRng } from './rng';
import { mockState } from './state';

export interface LlmDef {
  id: string;
  label: string;
  aliases: string[];
  vision: boolean;
  embeddings: boolean;
  /** Context tokens per slot. */
  ctx: number;
  /** Parallel slots of the one replica the mock pretends is loaded. */
  slots: number;
  /** What runs it (default llama.cpp). */
  engine?: 'llama.cpp' | 'ninfer';
}

/** The mock's two chat models. The first reads images, so both sides of the composer's vision handling can be seen. */
export const LLM_DEFS: LlmDef[] = [
  { id: 'qwen3.8-27b', label: 'Qwen3.8 27B', aliases: ['qwen3.8-flash-next'], vision: true, embeddings: false, ctx: 32_768, slots: 4, engine: 'ninfer' },
  { id: 'qwen3.8-27b-uncensored', label: 'Qwen3.8 27B Uncensored', aliases: ['qwen3.8-27b-obliterated'], vision: false, embeddings: false, ctx: 32_768, slots: 2 },
];

/** A model by id or alias; the default model when the request names none. */
export function resolveModel(name: unknown): LlmDef | null {
  if (typeof name !== 'string' || name === '') return LLM_DEFS[0] ?? null;
  return LLM_DEFS.find((m) => m.id === name || m.aliases.includes(name)) ?? null;
}

/** Slots and the waiting line of one model. Other mock modules may read it (for `GET /api/llm`). */
export interface LlmQueueSim {
  capacity: number;
  busy: number;
  waiting: (() => void)[];
}
export const llmQueues = new Map<string, LlmQueueSim>();

const info = (d: LlmDef): LlmModelInfo => ({
  id: d.id, object: 'model', created: 0, owned_by: 'moonpie', aliases: d.aliases, label: d.label, engine: d.engine ?? 'llama.cpp', context_length: d.ctx, max_context_length: d.ctx,
  capabilities: { chat: !d.embeddings, embeddings: d.embeddings, vision: d.vision },
});

const noModel = (name: unknown): Response => json({ error: { message: `no model named "${S(name)}"; see GET /v1/models`, type: 'not_found_error', param: 'model', code: 'model_not_found' } }, 404);

/** Text of a chat `content` value (string or parts). */
function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  let out = '';
  for (const part of c as { type?: string; text?: string }[]) if (part && typeof part.text === 'string') out += part.text + '\n';
  return out;
}

interface Parsed {
  prompt: string;
  chars: number;
  turns: number;
  images: number;
}
function parseMessages(body: Record<string, unknown>): Parsed {
  const messages = A<{ role?: string; content?: unknown }>(body['messages']);
  let chars = S(body['system']).length;
  let prompt = '';
  let images = 0;
  for (const m of messages) {
    const t = contentText(m?.content);
    chars += t.length + 8;
    if (m?.role === 'user') prompt = t;
    if (Array.isArray(m?.content)) images += (m.content as { type?: string }[]).filter((p) => p?.type === 'image_url' || p?.type === 'image').length;
  }
  return { prompt, chars, turns: messages.length, images };
}

/** Split into word-sized pieces; each is roughly 1.3 tokens. */
function pieces(text: string): string[] {
  return text.match(/\s*\S+|\s+$/g) ?? [];
}
const tokensOf = (text: string): number => Math.max(1, Math.round(text.length / 3.6));

/** OpenAI usage as llama-server reports it: `prompt_tokens` is the whole prompt, the cached part is in the details. */
function usageOf(p: Parsed, completion: number): Usage {
  const prompt_tokens = Math.max(8, Math.round(p.chars / 3.8) + 12 + p.images * 256);
  const cached = p.turns > 2 ? Math.round(prompt_tokens * 0.82) : 0;
  return { prompt_tokens, completion_tokens: completion, total_tokens: prompt_tokens + completion, prompt_tokens_details: { cached_tokens: cached } };
}

function timingsOf(u: Usage, seconds: number): LlamaTimings {
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  const fresh = u.prompt_tokens - cached;
  const predicted_ms = Math.max(1, Math.round(seconds * 1000));
  return {
    cache_n: cached, prompt_n: fresh, prompt_ms: Math.round((fresh / 1750) * 1000 * 100) / 100, prompt_per_second: 1750,
    predicted_n: u.completion_tokens, predicted_ms, predicted_per_second: Math.round((u.completion_tokens / (predicted_ms / 1000)) * 10) / 10,
  };
}

/** `none` and the words the router maps to it (`apps/server/src/llm/dialects.ts`). */
function thinkingOff(body: Record<string, unknown>): boolean {
  const nested = typeof body['reasoning'] === 'object' && body['reasoning'] !== null ? (body['reasoning'] as Record<string, unknown>)['effort'] : undefined;
  const effort = body['reasoning_effort'] ?? nested;
  if (typeof effort === 'string' || typeof effort === 'boolean') return ['none', 'off', 'minimal', 'disabled', 'false'].includes(String(effort).toLowerCase());
  const kwargs = body['chat_template_kwargs'];
  return typeof kwargs === 'object' && kwargs !== null && (kwargs as Record<string, unknown>)['enable_thinking'] === false;
}

export function registerLlm(router: Router, _world: unknown, flags: MockFlags): void {
  const rng = makeRng('llm');
  let seq = 0;
  const newId = (prefix: string): string => `${prefix}-mock${(++seq).toString(36)}${rng.id(10)}`;
  const now = (): number => Math.floor(mockState.now());

  llmQueues.clear();
  for (const d of LLM_DEFS) llmQueues.set(d.id, { capacity: d.slots, busy: 0, waiting: [] });
  const queueOf = (d: LlmDef): LlmQueueSim => llmQueues.get(d.id) as LlmQueueSim;
  /** Free a slot: the head of the line takes it at once. */
  const release = (d: LlmDef): void => {
    const q = queueOf(d);
    const next = q.waiting.shift();
    if (next) next();
    else q.busy = Math.max(0, q.busy - 1);
  };

  // In the browser a little pretend traffic comes and goes, so the queue can be seen. Tests get a still server.
  if (typeof window !== 'undefined' && !flags.empty) {
    const traffic = makeRng('llm-traffic');
    const visit = (): void => {
      const d = traffic.pick(LLM_DEFS);
      const q = queueOf(d);
      if (q.busy < q.capacity && traffic.chance(0.55)) {
        q.busy++;
        setTimeout(() => release(d), traffic.int(2500, 9000));
      }
      setTimeout(visit, traffic.int(900, 2600));
    };
    setTimeout(visit, 1500);
  }

  router.get('/v1/models', () => json({ object: 'list', data: [...LLM_DEFS.map(info), ...FRONTIER_MODELS] }));
  router.get('/v1/models/:id', (ctx) => {
    const d = LLM_DEFS.find((m) => m.id === ctx.params['id'] || m.aliases.includes(ctx.params['id'] ?? ''));
    return d ? json(info(d)) : json({ error: { message: `no model named "${ctx.params['id'] ?? ''}"`, type: 'not_found_error', param: 'model', code: 'model_not_found' } }, 404);
  });
  const startedAt = mockState.now() - 6.4 * 86_400;
  router.get('/v1/active-model', () => {
    const d = LLM_DEFS[0] as LlmDef;
    const body: ActiveModel = { name: d.id, label: d.label, backend: 'llama-server', since: startedAt, healthy: true };
    return json(body);
  });
  const health = (): Response => {
    const d = LLM_DEFS[0] as LlmDef;
    const body: Health = { status: 'ok', service: 'moonpie', model: d.id, loaded: true, max_context: d.ctx, images: d.vision, api_key: true };
    return json(body);
  };
  router.get('/health', health);
  router.get('/api/health', health);

  /**
   * Bind a slot. Returns the position at admission (0 = at once) and a promise that resolves when the request may
   * run; while it waits the caller sends `: queue N`. `leave` gives the place (or the slot) back.
   */
  const admit = (d: LlmDef): { position: number; ready: Promise<void>; place: () => number; leave: () => void } => {
    const q = queueOf(d);
    if (q.busy < q.capacity) {
      q.busy++;
      return { position: 0, ready: Promise.resolve(), place: () => 0, leave: () => release(d) };
    }
    let running = false;
    let wake: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => { wake = () => { running = true; resolve(); }; });
    q.waiting.push(wake);
    const place = (): number => (running ? 0 : q.waiting.indexOf(wake) + 1);
    return {
      position: q.waiting.length, ready, place,
      leave: () => {
        if (running) return release(d);
        const i = q.waiting.indexOf(wake);
        if (i >= 0) q.waiting.splice(i, 1);
      },
    };
  };

  const streamChat = (ctx: Ctx, body: Record<string, unknown>, def: LlmDef): Response => {
    const parsed = parseMessages(body);
    const id = newId('chatcmpl');
    const created = now();
    const salt = hashStr(parsed.prompt) + parsed.turns;
    const answer = pickAnswer(parsed.prompt, parsed.turns);
    const think = !thinkingOff(body);
    const tools = A<{ function?: { name?: string } }>(body['tools']);
    const toolNames = tools.map((t) => t?.function?.name ?? '');
    const history = A<{ role?: string; content?: unknown }>(body['messages']);
    const lastRole = history[history.length - 1]?.role;
    // A tool is called once per question: when tools are offered (and not switched off with `tool_choice: "none"`),
    // the person just asked, and the question is one for the web. After the tool result the model answers in words.
    const url = /https?:\/\/[^\s)>"']+/.exec(parsed.prompt)?.[0];
    const asksWeb = /\b(search|look up|look for|latest|news|today|web|online|find out|fetch|read the page)\b/i.test(parsed.prompt) || url !== undefined;
    const webTools = toolNames.includes('web_search') || toolNames.includes('web_fetch');
    const wantsTool = tools.length > 0 && body['tool_choice'] !== 'none' && lastRole === 'user' && (webTools ? asksWeb : hash01(salt, 17) < 0.55);
    const toolName = webTools ? (url !== undefined && toolNames.includes('web_fetch') ? 'web_fetch' : toolNames.includes('web_search') ? 'web_search' : 'web_fetch') : (toolNames[0] || 'tool');
    const toolResult = lastRole === 'tool' ? contentText(history[history.length - 1]?.content) : null;
    const maxTokens = N(body['max_tokens'], 0);
    const rate = 40 + 30 * hash01(salt, 3); // tokens per second, 40 to 70
    const slot = admit(def);

    return sse(ctx, async (sink: SseSink, onClose) => {
      let out = 0;
      let firstAt = 0;
      let left = false;
      onClose(() => { if (!left) { left = true; slot.leave(); } });
      const chunk = (delta: ChatCompletionChunk['choices'][number]['delta'], finish_reason: FinishReason = null): void => {
        const c: ChatCompletionChunk = { id, object: 'chat.completion.chunk', created, model: def.id, choices: [{ index: 0, delta, finish_reason }] };
        sink.send(c);
      };
      /** Stream text at `speed` tokens/s. Returns false when the client left or the token budget ran out. */
      const emit = async (textToSend: string, field: 'content' | 'reasoning_content', speed: number): Promise<boolean> => {
        const parts = pieces(textToSend);
        let i = 0;
        let debt = 0;
        while (i < parts.length) {
          if (sink.closed) return false;
          const tick = 45 + Math.random() * 25;
          await sink.sleep(tick);
          debt += (speed * tick) / 1000 / 1.3;
          let piece = '';
          while (debt >= 1 && i < parts.length) {
            piece += parts[i++] as string;
            debt -= 1;
          }
          if (!piece) continue;
          out += tokensOf(piece);
          if (!firstAt) firstAt = Date.now();
          chunk(field === 'content' ? { content: piece } : { reasoning_content: piece });
          if (maxTokens > 0 && out >= maxTokens) return false;
        }
        return true;
      };

      // Waiting for a slot: a comment line with the place in the line, as the real server's heartbeat does.
      let waiting = slot.position > 0;
      void slot.ready.then(() => { waiting = false; });
      while (waiting && !sink.closed) {
        const place = slot.place();
        if (place > 0) sink.comment(`queue ${place}`);
        await Promise.race([slot.ready, sink.sleep(700)]);
      }
      if (sink.closed) return;

      chunk({ role: 'assistant', content: null });
      await sink.sleep(120 + Math.min(900, parsed.chars / 16));

      let finish: FinishReason = 'stop';
      let okSoFar = true;
      if (think) okSoFar = await emit(answer.reasoning, 'reasoning_content', rate * 1.25);
      if (okSoFar && wantsTool) {
        // The client sent tools: the model asks for one and stops, as an OpenAI-compatible server does.
        const tool = toolName;
        const args = JSON.stringify(tool === 'web_fetch' ? { url: url ?? 'https://example.com/' } : { query: parsed.prompt.replace(/\s+/g, ' ').slice(0, 80) || 'latest stable release' });
        chunk({ tool_calls: [{ index: 0, id: `call_${rng.id(12)}`, type: 'function', function: { name: tool, arguments: '' } }] });
        for (let i = 0; i < args.length && !sink.closed; i += 12) {
          await sink.sleep(40);
          chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 12) } }] });
        }
        out += tokensOf(args);
        finish = 'tool_calls';
      } else if (okSoFar && toolResult !== null) {
        // The answer after a tool call is written from what the tool returned.
        const failed = /^\s*\{\s*"error"/.test(toolResult);
        const firstLine = toolResult.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
        const text = failed
          ? `The tool could not get that for me (${toolResult.replace(/^\s*\{\s*"error"\s*:\s*"?/, '').replace(/"?\s*\}\s*$/, '').slice(0, 160)}). From what I already know: ${answer.content.split('\n')[0] ?? ''}`
          : `Here is what I found.\n\n${toolResult.split('\n').slice(0, 9).join('\n')}\n\nIn short: ${firstLine.replace(/^\d+\.\s*/, '').slice(0, 140)}. This came from the mock server, which does not reach the internet.`;
        okSoFar = await emit(text, 'content', rate);
      } else if (okSoFar) okSoFar = await emit(answer.content, 'content', rate);
      if (sink.closed) return;
      if (!okSoFar && maxTokens > 0 && out >= maxTokens) finish = 'length';

      chunk({}, finish);
      const usage = usageOf(parsed, out);
      const final: ChatCompletionChunk = { id, object: 'chat.completion.chunk', created, model: def.id, choices: [], usage, timings: timingsOf(usage, Math.max(0.05, (Date.now() - (firstAt || Date.now())) / 1000)) };
      // The usage chunk exists because the client asked for it (`stream_options.include_usage`), as on the real router.
      const options = body['stream_options'];
      if (typeof options === 'object' && options !== null && (options as Record<string, unknown>)['include_usage'] === true) sink.send(final);
      sink.raw('[DONE]');
      sink.close();
    }, { 'X-MoonPie-Queue-Position': String(slot.position) });
  };

  /** Non-streaming generation shared by the other LLM routes: holds a slot for a moment and returns canned text. */
  const generate = async (body: Record<string, unknown>, def: LlmDef, promptOverride?: string): Promise<{ text: string; reasoning: string; usage: Usage; seconds: number; position: number }> => {
    const parsed = parseMessages(body);
    if (promptOverride !== undefined) {
      parsed.prompt = promptOverride;
      parsed.chars += promptOverride.length;
    }
    const answer = pickAnswer(parsed.prompt, parsed.turns);
    const reasoning = thinkingOff(body) ? '' : answer.reasoning;
    const maxTokens = N(body['max_tokens'], N(body['max_output_tokens'], 0));
    let text = answer.content;
    let out = tokensOf(text) + (reasoning ? tokensOf(reasoning) : 0);
    if (maxTokens > 0 && out > maxTokens) {
      text = text.slice(0, Math.max(1, Math.round(maxTokens * 3.6)));
      out = maxTokens;
    }
    const slot = admit(def);
    await slot.ready;
    const seconds = Math.min(1.6, 0.25 + out / 400);
    await sleep(seconds * 1000);
    slot.leave();
    return { text, reasoning, usage: usageOf(parsed, out), seconds, position: slot.position };
  };
  const queueHeader = (position: number): Record<string, string> => ({ 'X-MoonPie-Queue-Position': String(position) });

  router.post('/v1/chat/completions', async (ctx) => {
    const def = resolveModel(ctx.body['model']);
    if (!def) return noModel(ctx.body['model']);
    if (!Array.isArray(ctx.body['messages']) || ctx.body['messages'].length === 0) return errOpenAI(400, 'invalid_request', 'messages: send at least one message');
    if (B(ctx.body['stream'])) return streamChat(ctx, ctx.body, def);
    const g = await generate(ctx.body, def);
    const body: ChatCompletion = {
      id: newId('chatcmpl'), object: 'chat.completion', created: now(), model: def.id,
      choices: [{ index: 0, message: { role: 'assistant', content: g.text, ...(g.reasoning ? { reasoning_content: g.reasoning } : {}) }, finish_reason: 'stop' }], usage: g.usage, timings: timingsOf(g.usage, g.seconds),
    };
    return json(body, 200, queueHeader(g.position));
  });

  router.post('/v1/completions', async (ctx) => {
    const def = resolveModel(ctx.body['model']);
    if (!def) return noModel(ctx.body['model']);
    const g = await generate({ ...ctx.body, reasoning_effort: 'none' }, def, S(ctx.body['prompt']));
    const body: Completion = { id: newId('cmpl'), object: 'text_completion', created: now(), model: def.id, choices: [{ index: 0, text: g.text, finish_reason: 'stop' }], usage: g.usage };
    return json(body, 200, queueHeader(g.position));
  });

  router.post('/v1/embeddings', (ctx) => {
    const def = resolveModel(ctx.body['model']);
    if (!def) return noModel(ctx.body['model']);
    // Neither mock model is an embeddings model: the real router answers exactly this.
    if (!def.embeddings) return errOpenAI(400, 'invalid_request', `embeddings are not enabled for the model ${def.id}`);
    const input = typeof ctx.body['input'] === 'string' ? [ctx.body['input']] : A<string>(ctx.body['input']);
    const tokens = input.reduce((n, t) => n + tokensOf(String(t)), 0);
    const body: Embeddings = { object: 'list', model: def.id, data: input.map((t, index) => ({ object: 'embedding' as const, index, embedding: Array.from({ length: 64 }, (_, i) => Math.round((hash01(i, hashStr(String(t))) * 2 - 1) * 1e6) / 1e6) })), usage: { prompt_tokens: tokens, total_tokens: tokens } };
    return json(body);
  });

  router.post('/v1/responses', async (ctx) => {
    const def = resolveModel(ctx.body['model']);
    if (!def) return noModel(ctx.body['model']);
    const input = ctx.body['input'];
    const prompt = typeof input === 'string' ? input : contentText(A<{ content?: unknown }>(input).map((m) => ({ text: contentText(m?.content) })));
    const g = await generate({ reasoning: ctx.body['reasoning'], max_output_tokens: ctx.body['max_output_tokens'] }, def, prompt);
    const created = now();
    const body: ResponsesResult = {
      id: newId('resp'), object: 'response', created_at: created, completed_at: created, model: def.id, status: 'completed',
      output: [
        ...(g.reasoning ? [{ id: newId('rs'), type: 'reasoning' as const, status: 'completed' as const, content: [{ type: 'reasoning_text' as const, text: g.reasoning }] }] : []),
        { id: newId('msg'), type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [{ type: 'output_text' as const, text: g.text, annotations: [], logprobs: [] }] },
      ],
      usage: { input_tokens: g.usage.prompt_tokens, output_tokens: g.usage.completion_tokens, total_tokens: g.usage.total_tokens, input_tokens_details: { cached_tokens: g.usage.prompt_tokens_details?.cached_tokens ?? 0 } },
    };
    return json(body, 200, queueHeader(g.position));
  });

  router.post('/v1/messages', async (ctx) => {
    const def = resolveModel(ctx.body['model']);
    if (!def) return errAnthropic(404, 'not_found_error', `no model named "${S(ctx.body['model'])}"; see GET /v1/models`);
    if (!Array.isArray(ctx.body['messages']) || ctx.body['messages'].length === 0) return errAnthropic(400, 'invalid_request_error', 'messages: send at least one message');
    const thinking = ctx.body['thinking'];
    const off = typeof thinking === 'object' && thinking !== null && (thinking as Record<string, unknown>)['type'] === 'disabled';
    const g = await generate({ ...ctx.body, ...(off ? { reasoning_effort: 'none' } : {}) }, def);
    const cached = g.usage.prompt_tokens_details?.cached_tokens ?? 0;
    const body: AnthropicMessage = {
      id: newId('msg'), type: 'message', role: 'assistant', model: def.id,
      content: [...(g.reasoning ? [{ type: 'thinking' as const, thinking: g.reasoning }] : []), { type: 'text' as const, text: g.text }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: g.usage.prompt_tokens - cached, output_tokens: g.usage.completion_tokens, cache_read_input_tokens: cached },
    };
    return json(body, 200, queueHeader(g.position));
  });
  router.post('/v1/messages/count_tokens', (ctx) => {
    if (!resolveModel(ctx.body['model'])) return errAnthropic(404, 'not_found_error', `no model named "${S(ctx.body['model'])}"; see GET /v1/models`);
    return json({ input_tokens: usageOf(parseMessages(ctx.body), 0).prompt_tokens });
  });

  // ----- decisions (`apps/server/src/llm/decide.ts`): typed questions about a state, answered with probabilities -----
  const decide = async (ctx: Ctx): Promise<Response> => {
    const invalid = (message: string): Response => errOpenAI(400, 'invalid_request', message);
    if (!('state' in ctx.body)) return invalid('decisions: missing required field state');
    const state = ctx.body['state'];
    if (typeof state !== 'string' && (typeof state !== 'object' || state === null)) return invalid('decisions.state: a string, object or array');
    const questions = ctx.body['questions'];
    if (typeof questions !== 'object' || questions === null || Array.isArray(questions) || Object.keys(questions).length === 0) return invalid('decisions.questions: a non-empty object of named questions');
    const seed = hashStr(JSON.stringify(state));
    const round = (v: number): number => Math.round(v * 1000) / 1000;
    const spread = (labels: string[], salt: number): Record<string, number> => {
      const raw = labels.map((_, i) => Math.exp(3 * hash01(i, seed + salt)));
      const total = raw.reduce((a, b) => a + b, 0);
      return Object.fromEntries(labels.map((l, i) => [l, round((raw[i] as number) / total)]));
    };
    const answers: Record<string, DecideAnswer> = {};
    let n = 0;
    for (const [name, raw] of Object.entries(questions as Record<string, unknown>)) {
      const q = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
      const fail = (what: string): Response => invalid(`decisions.questions.${name}: ${what}`);
      if (typeof q['instructions'] !== 'string' || q['instructions'].trim() === '') return fail('instructions: required descriptive text');
      const criteria = q['criteria'];
      const salt = hashStr(name) + ++n;
      if (q['type'] === 'choice') {
        if (typeof criteria !== 'object' || criteria === null || Array.isArray(criteria) || Object.keys(criteria).length === 0) return fail('criteria: a map of options to descriptions');
        const probabilities = spread(Object.keys(criteria), salt);
        const [choice, confidence] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0] as [string, number];
        answers[name] = { type: 'choice', choice, probabilities, confidence };
      } else if (q['type'] === 'score') {
        if (!Array.isArray(criteria) || criteria.length < 2 || criteria.length > 10) return fail('criteria: an ordered list of 2 to 10 levels, low to high');
        const probabilities = spread(criteria.map((_, i) => String(i + 1)), salt);
        const [top, confidence] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0] as [string, number];
        answers[name] = { type: 'score', score: Number(top), legend: criteria.map(String), probabilities, confidence };
      } else if (q['type'] === 'noul') answers[name] = { type: 'noul', noul: round(hash01(salt, seed)) };
      else return fail('type: choice, score or noul');
    }
    const def = LLM_DEFS[0] as LlmDef; // decisions always run on the default model
    const slot = admit(def);
    await slot.ready;
    await sleep(160);
    slot.leave();
    const body: DecideResult = { model: def.id, answers, usage: { input_tokens: tokensOf(JSON.stringify(ctx.body)) + 150, output_tokens: 12 * n + 8 } };
    return json(body, 200, queueHeader(slot.position));
  };
  router.post('/v1/decide', decide);
  router.post('/v1/systemone', decide);

  // ----- batches (`BatchSchema`, `BatchResultSchema` of @moonpie/shared) -----
  interface BatchRec {
    batch: Batch;
    ids: (string | null)[];
  }
  const batches: BatchRec[] = [];
  const HOUR = 3600;
  const counts = (total: number, completed: number, failed: number, cancelled = 0): Batch['request_counts'] => ({ total, completed, failed, cancelled, pending: Math.max(0, total - completed - failed - cancelled) });
  if (!flags.empty) {
    const seedBatch = (name: string, total: number, completed: number, failed: number, status: Batch['status'], ageH: number): void => {
      const created_at = mockState.now() - ageH * HOUR;
      const done = status === 'completed' || status === 'cancelled' || status === 'failed';
      batches.push({
        batch: {
          id: `batch_${rng.id(20)}`, object: 'batch', status, endpoint: '/v1/chat/completions', created_at, started_at: created_at + 2, finished_at: done ? created_at + 0.4 * HOUR : null, concurrency: 4,
          request_counts: counts(total, completed, failed, status === 'cancelled' ? total - completed - failed : 0), metadata: { name },
        },
        ids: Array.from({ length: total }, (_, i) => `item-${i + 1}`),
      });
    };
    seedBatch('Nightly changelog summaries', 240, 96, 1, 'running', 0.3);
    seedBatch('Product descriptions (EN to DE)', 1000, 996, 4, 'completed', 26);
    seedBatch('Ticket triage backfill', 420, 133, 0, 'cancelled', 71);
  }
  /** Running batches make progress whenever someone looks. */
  const advance = (): void => {
    for (const b of batches) {
      const c = b.batch.request_counts;
      if (b.batch.status === 'queued') {
        b.batch.status = 'running';
        b.batch.started_at = mockState.now();
      }
      if (b.batch.status === 'cancelling') {
        b.batch.status = 'cancelled';
        b.batch.finished_at = mockState.now();
        b.batch.request_counts = counts(c.total, c.completed, c.failed, c.pending);
      }
      if (b.batch.status !== 'running') continue;
      b.batch.request_counts = counts(c.total, Math.min(c.total - c.failed, c.completed + rng.int(1, 3)), c.failed);
      if (b.batch.request_counts.pending === 0) {
        b.batch.status = 'completed';
        b.batch.finished_at = mockState.now();
      }
    }
  };
  const noBatch = (): Response => errOpenAI(404, 'not_found', 'no such batch', 'not_found_error');
  const findBatch = (id: string | undefined): BatchRec | undefined => batches.find((b) => b.batch.id === id);
  router.get('/v1/batches', () => {
    advance();
    return json({ object: 'list', data: batches.map((b) => b.batch) });
  });
  router.post('/v1/batches', (ctx) => {
    const parsed = BatchCreateSchema.safeParse(ctx.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return errOpenAI(400, 'invalid_request', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`);
    }
    const { requests, concurrency, metadata } = parsed.data;
    if (requests.length > 1000) return errOpenAI(400, 'invalid_request', `a batch may hold at most 1000 requests (got ${requests.length})`);
    const batch: Batch = {
      id: `batch_${rng.id(20)}`, object: 'batch', status: 'queued', endpoint: '/v1/chat/completions', created_at: mockState.now(), started_at: null, finished_at: null,
      concurrency: Math.min(4, concurrency ?? 4), request_counts: counts(requests.length, 0, 0), metadata,
    };
    batches.unshift({ batch, ids: requests.map((r) => r.custom_id ?? null) });
    return json(batch);
  });
  router.get('/v1/batches/:id', (ctx) => {
    advance();
    const b = findBatch(ctx.params['id']);
    return b ? json(b.batch) : noBatch();
  });
  router.get('/v1/batches/:id/results', (ctx) => {
    const b = findBatch(ctx.params['id']);
    if (!b) return noBatch();
    const c = b.batch.request_counts;
    const data: BatchResult[] = b.ids.slice(0, 200).map((custom_id, index) => {
      if (index < c.failed) return { index, custom_id, status: 'failed', response: null, error: { code: 'upstream_error', message: 'the model stopped answering' } };
      if (index < c.failed + c.completed) {
        return { index, custom_id, status: 'completed', response: { status_code: 200, body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Mock batch answer.' }, finish_reason: 'stop' }] } }, error: null };
      }
      return { index, custom_id, status: b.batch.status === 'cancelled' ? 'cancelled' : 'pending', response: null, error: null };
    });
    return json({ object: 'list', data });
  });
  router.post('/v1/batches/:id/cancel', (ctx) => {
    const b = findBatch(ctx.params['id']);
    if (!b) return noBatch();
    if (b.batch.status === 'queued' || b.batch.status === 'running') b.batch.status = 'cancelling';
    return json(b.batch);
  });

  // ----- server-side web tools (`apps/server/src/llm/web-tools.ts`; scope `agents`) -----
  router.post('/v1/tools/web-search', async (ctx) => {
    const query = S(ctx.body['query']).trim();
    if (!query || query.length > 500) return err(400, 'invalid_request', 'query: 1 to 500 characters');
    await sleep(350);
    const n = Math.max(1, Math.min(25, N(ctx.body['max_results'], 8)));
    const slug = encodeURIComponent(query.toLowerCase().replace(/\s+/g, '-').slice(0, 40));
    const body: WebSearchResult = {
      query,
      provider: 'duckduckgo',
      results: Array.from({ length: n }, (_, i) => ({
        title: [`${query}: an overview`, `Guide to ${query}`, `${query} explained with examples`, `Common mistakes with ${query}`, `${query} reference`][i % 5] as string,
        url: `https://example.com/${['docs', 'guide', 'blog', 'wiki', 'reference'][i % 5] as string}/${slug}${i >= 5 ? `-${i}` : ''}`,
        snippet: `Mock search result ${i + 1} for "${query}". The mock server does not reach the internet.`,
      })),
    };
    return json(body);
  });
  router.post('/v1/tools/web-fetch', async (ctx) => {
    const url = S(ctx.body['url']);
    if (!/^https?:\/\//.test(url)) return err(400, 'invalid_request', 'url: an http or https address');
    if (/\/\/(localhost|127\.|10\.|192\.168\.|169\.254\.|\[?::1)/.test(url)) return err(400, 'invalid_request', 'refused: private, loopback and link-local addresses cannot be fetched');
    await sleep(300);
    const body: WebFetchResult = { url, status: 200, content_type: 'text/html', truncated: false, text: `Example page\n\nThis is the mock server's stand-in for the text of ${url}.\n` };
    return json(body);
  });
}

/** The frontier CLIs as the real server lists them for an admin (docs/FRONTIER-CLIS.md). */
const frontierModel = (provider: string, group: string, base: string, context: number, model: string | null, label: string, description?: string): LlmModelInfo => ({
  id: model ? `${base}:${model}` : base, object: 'model', created: 0, owned_by: 'frontier', aliases: [],
  label: model ? `${group} · ${label}` : group, engine: 'frontier-cli', context_length: context, max_context_length: context,
  capabilities: { chat: true, embeddings: false, vision: true },
  frontier: { provider, group, model, model_label: label, ...(description ? { description } : {}), version: '1.0.0', policy: null },
});
const FRONTIER_MODELS: LlmModelInfo[] = [
  frontierModel('claude', 'Claude Code', 'claude-code', 1_000_000, null, 'Its default model'),
  frontierModel('claude', 'Claude Code', 'claude-code', 1_000_000, 'opus', 'Opus 5.5', 'claude-opus-5-5: the most capable Opus for complex work'),
  frontierModel('claude', 'Claude Code', 'claude-code', 1_000_000, 'sonnet', 'Sonnet 5.5', 'claude-sonnet-5-5: fast and capable for everyday work'),
  frontierModel('codex', 'Codex', 'codex', 272_000, null, 'Its default model'),
  frontierModel('codex', 'Codex', 'codex', 272_000, 'gpt-6-luna', 'GPT-6-Luna', 'Fast and affordable model for easier tasks.'),
  frontierModel('gemini', 'Gemini (Antigravity)', 'antigravity', 1_000_000, null, 'Its default model'),
];
