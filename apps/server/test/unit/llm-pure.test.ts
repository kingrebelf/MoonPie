import { describe, expect, it } from 'vitest';
import { ManagedLlmModelSchema } from '@moonpie/shared';
import { ApiError, dialectForPath, errorBody, toApiError } from '../../src/http/errors.js';
import { buildLlamaCommand, reservedExtraArgs, safeExtraArgs } from '../../src/llm/command.js';
import { replicaGpus } from '../../src/llm/replicas.js';
import {
  StructuredOutputError, buildPrompt, buildSchema, checkBudget, checkRequest, parseReply, respond,
} from '../../src/llm/decide.js';
import { StreamInspector, modelRewriter, prepareBody, readJsonUsage, scrubCacheInfo, shapeAnthropicMessage, streamError, stripStrayThinkClose, upstreamError } from '../../src/llm/dialects.js';
import { emptyUsage } from '../../src/llm/usage-extract.js';
import { htmlToText, parseDuckDuckGo } from '../../src/llm/web-tools.js';
import { SseSplitter, parseSseEvent } from '../../src/util/sse.js';
import { resolvePublicTarget } from '../../src/util/ssrf.js';

describe('error dialects', () => {
  const error = new ApiError(429, 'rate_limited', 'slow down', { retryAfterS: 3 });

  it('renders one error in the three shapes', () => {
    expect(errorBody('openai', error)).toEqual({ error: { message: 'slow down', type: 'rate_limit_error', param: null, code: 'rate_limited' } });
    expect(errorBody('anthropic', error)).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } });
    expect(errorBody('moonpie', error)).toEqual({ error: { code: 'rate_limited', message: 'slow down' } });
    expect(errorBody('anthropic', new ApiError(503, 'queue_full', 'x'))).toMatchObject({ error: { type: 'overloaded_error' } });
    expect(errorBody('openai', new ApiError(401, 'unauthorized', 'x'))).toMatchObject({ error: { type: 'authentication_error' } });
    expect(errorBody('openai', new ApiError(429, 'quota_exceeded', 'x'))).toMatchObject({ error: { type: 'insufficient_quota' } });
  });

  it('picks the dialect of unrouted paths and hides internals', () => {
    expect(dialectForPath('/v1/messages/count_tokens')).toBe('anthropic');
    expect(dialectForPath('/v1/chat/completions')).toBe('openai');
    expect(dialectForPath('/api/keys')).toBe('moonpie');
    expect(toApiError(new Error('SQLITE_BUSY: secret path /home/x'))).toMatchObject({ status: 500, message: 'internal server error' });
    expect(toApiError(Object.assign(new Error('too big'), { statusCode: 413 }))).toMatchObject({ status: 413, code: 'payload_too_large' });
  });
});

describe('llama-server command line', () => {
  const model = ManagedLlmModelSchema.parse({
    id: 'qwen3.8-27b', type: 'llama-server', gguf: '/models/q.gguf', mmproj: '/models/mm.gguf', parallel: 4, ctx_per_slot: 32768,
    draft: { model: '/models/mtp.gguf', spec_type: 'draft-mtp', n_max: 5 }, extra_args: ['--reasoning-format', 'deepseek'], binary: '/opt/llama-server',
  });

  it('builds the GPU command: total context = ctx_per_slot x parallel, one visible device', () => {
    const command = buildLlamaCommand(model, { port: 7751, gpu: 2, defaultBinary: 'llama-server' });
    expect(command.cmd).toBe('/opt/llama-server');
    expect(command.env).toEqual({ CUDA_VISIBLE_DEVICES: '2' });
    expect(command.args).toEqual([
      '-m', '/models/q.gguf', '--host', '127.0.0.1', '--port', '7751', '-c', '131072', '-np', '4', '-ngl', '999', '--alias', 'qwen3.8-27b',
      '--jinja', '--no-webui', '--metrics', '--mmproj', '/models/mm.gguf', '--spec-draft-model', '/models/mtp.gguf', '--spec-type', 'draft-mtp',
      '--spec-draft-n-max', '5', '--spec-draft-ngl', '999', '-ctk', 'f16', '-ctv', 'f16', '-ctkd', 'f16', '-ctvd', 'f16', '-fa', 'auto', '--no-kv-unified',
      '--cache-ram', '16384', '--reasoning-format', 'deepseek',
    ]);
  });

  it('leaves out every speculative-decoding flag when the draft is switched off, keeping the entry', () => {
    const off = ManagedLlmModelSchema.parse({ ...model, draft: { ...model.draft, enabled: false } });
    expect(off.draft).toMatchObject({ enabled: false, model: '/models/mtp.gguf', spec_type: 'draft-mtp' });
    const args = buildLlamaCommand(off, { port: 7751, gpu: 2, defaultBinary: 'llama-server' }).args;
    for (const flag of ['--spec-draft-model', '--spec-type', '--spec-draft-n-max', '--spec-draft-ngl', '-ctkd', '-ctvd']) expect(args).not.toContain(flag);
    expect(args).toContain('--mmproj');
    // On by default: an entry without `enabled` keeps speculative decoding.
    expect(model.draft?.enabled).toBe(true);
    expect(buildLlamaCommand(model, { port: 7751, gpu: 2, defaultBinary: 'llama-server' }).args).toContain('--spec-type');
  });

  it('a split_gpus model sees every home GPU, whichever one a caller names', () => {
    const split = ManagedLlmModelSchema.parse({ id: 'ds', type: 'llama-server', gguf: '/ds.gguf', home: [0, 1, 2, 3], split_gpus: true });
    expect(replicaGpus(split, 2)).toEqual([2, 0, 1, 3]);
    expect(replicaGpus(split, [0, 1, 2, 3])).toEqual([0, 1, 2, 3]);
    expect(replicaGpus(split, null)).toEqual([]);
    expect(replicaGpus({ ...split, split_gpus: false }, 2)).toEqual([2]);
    const command = buildLlamaCommand(split, { port: 7753, gpu: [0, 1, 2, 3], defaultBinary: 'llama-server' });
    expect(command.env).toEqual({ CUDA_VISIBLE_DEVICES: '0,1,2,3' });
    expect(command.args).toContain('-ngl');
  });

  it('builds the CPU command: no GPU layers and no visible device', () => {
    const plain = ManagedLlmModelSchema.parse({ id: 'tiny', type: 'llama-server', gguf: '/m.gguf' });
    const command = buildLlamaCommand(plain, { port: 7752, gpu: null, defaultBinary: '/bin/llama-server' });
    expect(command.cmd).toBe('/bin/llama-server');
    expect(command.env).toEqual({ CUDA_VISIBLE_DEVICES: '' });
    expect(command.args.slice(command.args.indexOf('-ngl'), command.args.indexOf('-ngl') + 2)).toEqual(['-ngl', '0']);
    expect(command.args).not.toContain('--mmproj');
    expect(command.args).not.toContain('--embeddings');
  });
});

describe('request preparation', () => {
  it('sets the upstream model, asks for usage on streams and remembers to strip it', () => {
    const plain = prepareBody('chat', { model: 'public', stream: true, messages: [], strata_mcp: true }, 'upstream');
    expect(plain.body).toMatchObject({ model: 'upstream', stream_options: { include_usage: true } });
    expect(plain.body.strata_mcp).toBeUndefined();
    expect(plain.stripUsageChunk).toBe(true);
    const asked = prepareBody('chat', { stream: true, stream_options: { include_usage: true } }, 'u');
    expect(asked.stripUsageChunk).toBe(false);
    expect(prepareBody('chat', { messages: [] }, 'u').body.stream_options).toBeUndefined();
  });

  it('fills in the default reply length only where the client set none (settings.llm.default_max_tokens)', () => {
    const dflt = (kind: Parameters<typeof prepareBody>[0], body: Record<string, unknown>, n = 98_304) => prepareBody(kind, body, 'u', undefined, 'ninfer', n).body;
    expect(dflt('chat', { messages: [] }).max_tokens).toBe(98_304);
    expect(dflt('completions', { prompt: 'x' }).max_tokens).toBe(98_304);
    expect(dflt('responses', { input: 'x' }).max_output_tokens).toBe(98_304);
    expect(dflt('responses', { input: 'x' }).max_tokens).toBeUndefined();
    expect(dflt('messages', { messages: [] }).max_tokens).toBe(98_304);
    // What the client asked for wins, in any of the fields that mean the same thing.
    expect(dflt('chat', { max_tokens: 100 }).max_tokens).toBe(100);
    expect(dflt('chat', { max_completion_tokens: 200 })).toMatchObject({ max_completion_tokens: 200 });
    expect(dflt('chat', { max_completion_tokens: 200 }).max_tokens).toBeUndefined();
    expect(dflt('completions', { n_predict: 50 }).max_tokens).toBeUndefined();
    expect(dflt('responses', { max_output_tokens: 300 }).max_output_tokens).toBe(300);
    expect(dflt('messages', { max_tokens: 400 }).max_tokens).toBe(400);
    // 0 leaves it to the engine; embeddings and token counts never get one.
    expect(dflt('chat', { messages: [] }, 0).max_tokens).toBeUndefined();
    expect(dflt('embeddings', { input: 'x' }).max_tokens).toBeUndefined();
    expect(dflt('count_tokens', { messages: [] }).max_tokens).toBeUndefined();
    expect(prepareBody('chat', { messages: [] }, 'u').body.max_tokens).toBeUndefined();
  });

  it('translates thinking switches llama-server does not understand', () => {
    expect(prepareBody('chat', { reasoning_effort: 'off' }, 'u').body.reasoning_effort).toBe('none');
    expect(prepareBody('chat', { reasoning: { effort: 'disabled' } }, 'u').body).toMatchObject({ reasoning_effort: 'none' });
    expect(prepareBody('chat', { reasoning_effort: 'high' }, 'u').body.reasoning_effort).toBe('high');
    expect(prepareBody('messages', { thinking: { type: 'disabled' } }, 'u').body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(prepareBody('messages', { thinking: { type: 'enabled', budget_tokens: 1000 } }, 'u').body.chat_template_kwargs).toBeUndefined();
    expect(prepareBody('messages', { thinking: { type: 'disabled' }, chat_template_kwargs: { enable_thinking: true } }, 'u').body.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it('rewrites only the model field', () => {
    const rewrite = modelRewriter('up.model', 'public-id');
    expect(rewrite('{"id":"x","model":"up.model","content":"model"}')).toBe('{"id":"x","model":"public-id","content":"model"}');
    expect(rewrite('{"model": "up.model"}')).toBe('{"model": "public-id"}');
    // The same text inside a string value is escaped JSON and is left alone.
    const tricky = JSON.stringify({ model: 'up.model', content: 'say "model":"up.model" please' });
    expect(JSON.parse(rewrite(tricky))).toEqual({ model: 'public-id', content: 'say "model":"up.model" please' });
    expect(rewrite('{"model":"upXmodel"}')).toBe('{"model":"upXmodel"}');
    const same = modelRewriter('a', 'a');
    expect(same('{"model":"a"}')).toBe('{"model":"a"}');
  });
});

describe('usage extraction', () => {
  it('reads OpenAI, Anthropic and Responses usage and llama timings', () => {
    const chat = emptyUsage();
    readJsonUsage('chat', { choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 14, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 10 } }, timings: { cache_n: 10, prompt_n: 4, predicted_n: 8, predicted_per_second: 85.2, prompt_ms: 83.6 } }, chat);
    expect(chat).toEqual({ promptTokens: 4, cachedTokens: 10, outputTokens: 8, tokensPerS: 85.2, promptMs: 83.6, finishReason: 'stop' });
    const messages = emptyUsage();
    readJsonUsage('messages', { stop_reason: 'end_turn', usage: { input_tokens: 4, cache_read_input_tokens: 8, output_tokens: 11 } }, messages);
    expect(messages).toMatchObject({ promptTokens: 4, cachedTokens: 8, outputTokens: 11, finishReason: 'end_turn', tokensPerS: null });
    const responses = emptyUsage();
    readJsonUsage('responses', { status: 'completed', usage: { input_tokens: 12, output_tokens: 8, input_tokens_details: { cached_tokens: 8 } } }, responses);
    expect(responses).toMatchObject({ promptTokens: 4, cachedTokens: 8, outputTokens: 8, finishReason: 'completed' });
  });
});

describe('SSE handling', () => {
  it('splits events across arbitrary chunk boundaries without changing bytes', () => {
    const source = 'data: {"a":1}\n\nevent: x\ndata: {"b":2}\n\n: comment\n\ndata: [DONE]\n\n';
    for (const size of [1, 2, 3, 7, 1000]) {
      const splitter = new SseSplitter();
      const events: Buffer[] = [];
      for (let offset = 0; offset < source.length; offset += size) events.push(...splitter.push(Buffer.from(source.slice(offset, offset + size))));
      expect(events.map(String)).toEqual(['data: {"a":1}\n\n', 'event: x\ndata: {"b":2}\n\n', ': comment\n\n', 'data: [DONE]\n\n']);
      expect(splitter.flush()).toBeNull();
    }
    const crlf = new SseSplitter();
    expect(crlf.push(Buffer.from('data: 1\r\n\r\ndata: 2')).map(String)).toEqual(['data: 1\r\n\r\n']);
    expect(crlf.flush()?.toString()).toBe('data: 2');
    expect(parseSseEvent(Buffer.from('event: message_start\ndata: {"x":1}\n\n'))).toEqual({ event: 'message_start', data: '{"x":1}' });
    expect(parseSseEvent(Buffer.from(': queue 3\n\n'))).toEqual({ event: null, data: null });
  });

  const chunk = (delta: object, finish: string | null = null, extra: object = {}): Buffer =>
    Buffer.from(`data: ${JSON.stringify({ choices: [{ finish_reason: finish, index: 0, delta }], model: 'up', object: 'chat.completion.chunk', ...extra })}\n\n`);
  const usageChunk = Buffer.from(`data: ${JSON.stringify({ choices: [], model: 'up', usage: { completion_tokens: 2, prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 } }, timings: { cache_n: 4, prompt_n: 6, predicted_n: 2, predicted_per_second: 50 } })}\n\n`);

  it('passes events through untouched when nothing needs changing', () => {
    const usage = emptyUsage();
    const inspector = new StreamInspector('chat', usage, (text) => text, false, () => 1234);
    // (A usage chunk without prompt-cache figures: those are always taken out, see below.)
    const plainUsage = Buffer.from(`data: ${JSON.stringify({ choices: [], model: 'up', usage: { completion_tokens: 2, prompt_tokens: 10 }, timings: { prompt_n: 10, predicted_n: 2, predicted_per_second: 50 } })}\n\n`);
    const input = [chunk({ role: 'assistant', content: null }), chunk({ content: 'hi' }), chunk({}, 'stop'), plainUsage, Buffer.from('data: [DONE]\n\n')];
    const output = input.flatMap((event) => inspector.process(event));
    output.push(...inspector.flush());
    expect(Buffer.concat(output).equals(Buffer.concat(input))).toBe(true);
    expect(output[1]).toBe(input[1]); // the very same buffer, not a copy
    expect(usage).toMatchObject({ promptTokens: 10, cachedTokens: 0, outputTokens: 2, tokensPerS: 50, finishReason: 'stop' });
    expect(inspector.firstOutputAt).toBe(1234);
  });

  it('removes the usage chunk the client did not ask for and keeps timings on the final chunk', () => {
    const usage = emptyUsage();
    const inspector = new StreamInspector('chat', usage, modelRewriter('up', 'public'), true);
    const input = [chunk({ content: 'hi' }), chunk({}, 'stop'), usageChunk, Buffer.from('data: [DONE]\n\n')];
    const output = input.flatMap((event) => inspector.process(event)).concat(inspector.flush()).map(String);
    expect(output).toHaveLength(3);
    expect(output.join('')).not.toContain('"usage"');
    expect(output.join('')).not.toContain('"model":"up"');
    const final = JSON.parse(output[1]!.slice(6)) as { choices: { finish_reason: string }[]; timings: { predicted_n: number }; model: string };
    expect(final).toMatchObject({ choices: [{ finish_reason: 'stop' }], timings: { predicted_n: 2 }, model: 'public' });
    expect(output[2]).toBe('data: [DONE]\n\n');
    expect(usage.outputTokens).toBe(2); // still captured for accounting
  });

  it('tracks Anthropic and Responses streams', () => {
    const anthropic = emptyUsage();
    const a = new StreamInspector('messages', anthropic, (text) => text, false, () => 7);
    a.process(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":4,"cache_read_input_tokens":8,"output_tokens":0}}}\n\n'));
    expect(a.firstOutputAt).toBeNull();
    a.process(Buffer.from('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n\n'));
    a.process(Buffer.from('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":4}}\n\n'));
    expect(anthropic).toMatchObject({ promptTokens: 4, cachedTokens: 8, outputTokens: 4, finishReason: 'max_tokens' });
    expect(a.firstOutputAt).toBe(7);

    const responses = emptyUsage();
    const r = new StreamInspector('responses', responses, (text) => text, false);
    r.process(Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'));
    r.process(Buffer.from('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":3,"input_tokens_details":{"cached_tokens":8}}},"timings":{"predicted_per_second":71}}\n\n'));
    expect(responses).toMatchObject({ promptTokens: 4, cachedTokens: 8, outputTokens: 3, finishReason: 'completed', tokensPerS: 71 });
    expect(r.firstOutputAt).not.toBeNull();
  });

  it('formats in-stream errors per dialect and maps upstream errors', () => {
    const error = new ApiError(502, 'upstream_error', 'gone');
    expect(streamError('chat', error)).toBe('data: {"error":{"message":"gone","type":"server_error","param":null,"code":"upstream_error"}}\n\ndata: [DONE]\n\n');
    expect(streamError('messages', error)).toBe('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"gone"}}\n\n');
    expect(streamError('responses', error)).toContain('event: error\ndata: {"type":"error","code":"upstream_error"');
    expect(upstreamError(400, '{"error":{"code":400,"message":"Expected \'messages\' to be an array","type":"invalid_request_error"}}')).toMatchObject({ status: 400, code: 'invalid_request', message: "Expected 'messages' to be an array" });
    expect(upstreamError(500, 'plain text')).toMatchObject({ status: 502, code: 'upstream_error', message: 'plain text' });
    expect(upstreamError(501, '{"error":{"message":"no embeddings"}}')).toMatchObject({ status: 501, code: 'not_implemented' });
    expect(upstreamError(503, '{"error":{"message":"Loading model"}}')).toMatchObject({ status: 503, code: 'model_unavailable' });
  });
});

describe('Decisions API (legacy semantics)', () => {
  const request = {
    state: { ticket: 'the printer is on fire' },
    questions: {
      urgency: { type: 'score', instructions: 'How urgent is it?', criteria: ['can wait', 'soon', 'now'] },
      team: { type: 'choice', instructions: 'Who handles it?', criteria: { hardware: 'physical devices', software: null } },
      fire: { type: 'noul', instructions: 'Is something burning?', criteria: { true: 'flames or smoke' } },
    },
  };

  it('checks requests with the legacy messages', () => {
    const { questions } = checkRequest(request);
    expect(questions.map((q) => q.type)).toEqual(['score', 'choice', 'noul']);
    const message = (body: unknown): string => {
      try {
        checkRequest(body);
      } catch (error) {
        return (error as ApiError).message;
      }
      return '';
    };
    expect(message([])).toBe('send a JSON object');
    expect(message({ questions: {} })).toBe('decisions: missing required field state');
    expect(message({ state: 5, questions: {} })).toBe('decisions.state: a string, object or array');
    expect(message({ state: 's', questions: {} })).toBe('decisions.questions: a non-empty object of named questions');
    expect(message({ state: 's', questions: { q: { type: 'maybe', instructions: 'x' } } })).toBe('decisions.questions.q: type: choice, score or noul');
    expect(message({ state: 's', questions: { q: { type: 'score', instructions: 'x', criteria: ['one'] } } })).toBe('decisions.questions.q: criteria: an ordered list of 2 to 10 levels, low to high');
    expect(message({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: {} } } })).toBe('decisions.questions.q: criteria: a map of options to descriptions');
    expect(message({ state: 's', questions: { q: { type: 'noul', instructions: 'x', criteria: { maybe: 'x' } } } })).toBe('decisions.questions.q: criteria: {"true"} and/or {"false"} descriptions');
    expect(message({ state: 's', questions: { q: { type: 'noul', instructions: '  ' } } })).toBe('decisions.questions.q: instructions: required descriptive text');
    const many = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`o${i}`, null]));
    expect(message({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: many } } })).toBe('decisions.questions.q: criteria: at most 255 options');
  });

  it('builds the prompt and the schema', () => {
    const { state, questions } = checkRequest(request);
    expect(buildPrompt(state, questions)).toBe(
      [
        'STATE:', '{"ticket":"the printer is on fire"}', '', 'QUESTIONS:',
        '1. urgency [score] - How urgent is it?', '   level 0: can wait', '   level 1: soon', '   level 2: now',
        '2. team [choice] - Who handles it?', '   option "hardware": physical devices', '   option "software"',
        '3. fire [noul] - Is something burning?', '   outcome "true": flames or smoke',
        '', 'Write only the JSON object: one answer per question, inside "answers".',
      ].join('\n'),
    );
    const schema = buildSchema(questions) as { properties: { answers: { required: string[]; properties: Record<string, { properties: Record<string, unknown> }> } } };
    expect(schema.properties.answers.required).toEqual(['urgency', 'team', 'fire']);
    expect(schema.properties.answers.properties.team!.properties.choice).toEqual({ enum: ['hardware', 'software'] });
    expect(schema.properties.answers.properties.urgency!.properties.probabilities).toMatchObject({ required: ['0', '1', '2'], minProperties: 3, maxProperties: 3 });
  });

  it('normalises answers: probabilities sum to 1, score is the weighted level, confidence the top probability', () => {
    const { questions } = checkRequest(request);
    const response = respond(
      {
        answers: {
          urgency: { type: 'score', probabilities: { 0: 0.1, 1: 0.1, 2: 0.6 } },
          team: { type: 'choice', choice: 'software', probabilities: { hardware: 0.75, software: 0.25 } },
          fire: { type: 'noul', noul: 0.9123456789 },
        },
      },
      questions,
      'm', 120.7, 40,
    ).answers;
    expect(response.urgency).toEqual({ type: 'score', score: 1.625, legend: ['can wait', 'soon', 'now'], probabilities: { 0: 0.125, 1: 0.125, 2: 0.75 }, confidence: 0.75 });
    expect(response.fire).toEqual({ type: 'noul', noul: 0.912346 });
  });

  it('picks the choice from the probabilities, not from what the model claimed, and rejects unusable answers', () => {
    const { questions } = checkRequest({ state: 's', questions: { team: request.questions.team } });
    const ok = respond({ answers: { team: { type: 'choice', choice: 'software', probabilities: { hardware: 0.6, software: 0.2 } } } }, questions, 'm', 1, 1);
    expect(ok).toEqual({ model: 'm', answers: { team: { type: 'choice', choice: 'hardware', probabilities: { hardware: 0.75, software: 0.25 }, confidence: 0.75 } }, usage: { input_tokens: 1, output_tokens: 1 } });
    const bad = (answers: unknown): void => {
      respond({ answers }, questions, 'm', 0, 0);
    };
    expect(() => bad({})).toThrow(StructuredOutputError);
    expect(() => bad({ team: { type: 'score', probabilities: {} } })).toThrow(/answer type/);
    expect(() => bad({ team: { type: 'choice', probabilities: { hardware: 1 } } })).toThrow(/missing probabilities for 'software'/);
    expect(() => bad({ team: { type: 'choice', probabilities: { hardware: 1, software: 0, other: 0 } } })).toThrow(/unexpected probability/);
    expect(() => bad({ team: { type: 'choice', probabilities: { hardware: 2, software: 0 } } })).toThrow(/from 0 to 1/);
    expect(() => bad({ team: { type: 'choice', probabilities: { hardware: 0, software: 0 } } })).toThrow(/positive number/);
    expect(() => respond('nope', questions, 'm', 0, 0)).toThrow(/answers object/);
    expect(parseReply('```json\n{"answers":{}}\n```')).toEqual({ answers: {} });
    expect(() => parseReply('no json here')).toThrow(StructuredOutputError);
    expect(() => parseReply(null)).toThrow(StructuredOutputError);
  });

  it('enforces the two token budgets with the legacy message prefix', async () => {
    const { questions } = checkRequest(request);
    await expect(checkBudget('x'.repeat(200), questions)).resolves.toBeUndefined();
    await expect(checkBudget('x'.repeat(4 * 32_000), questions)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^max_tokens_exceeded: the state plus the longest question is over 32000 tokens/) });
    const counter = async (text: string): Promise<number> => (text.startsWith('STATE') ? 10_000 : 20_000);
    await expect(checkBudget('STATE', questions, counter)).rejects.toMatchObject({ message: expect.stringMatching(/^max_tokens_exceeded: the state and all questions together are over 64000 tokens/) });
  });
});

describe('web tools helpers', () => {
  it('refuses private, loopback and link-local targets, including by DNS', async () => {
    for (const url of ['http://127.0.0.1/', 'http://localhost:7700/api/keys', 'http://[::1]/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data', 'http://192.168.1.1/', 'http://0.0.0.0/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/']) {
      await expect(resolvePublicTarget(url, async () => ['127.0.0.1']), url).rejects.toThrow(/private|resolve/);
    }
    await expect(resolvePublicTarget('ftp://example.com/')).rejects.toThrow(/only http and https/);
    await expect(resolvePublicTarget('http://user:pw@example.com/')).rejects.toThrow(/credentials/);
    await expect(resolvePublicTarget('not a url')).rejects.toThrow(/valid URL/);
    // A name with one public and one private answer is refused (rebinding).
    await expect(resolvePublicTarget('http://rebind.example/', async () => ['93.184.216.34', '10.0.0.1'])).rejects.toThrow(/private/);
    await expect(resolvePublicTarget('http://ok.example/x', async () => ['93.184.216.34'])).resolves.toMatchObject({ address: '93.184.216.34' });
  });

  it('parses DuckDuckGo HTML results and strips pages to text', () => {
    const html = `
      <div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">First &amp; <b>best</b></a>
      <a class="result__snippet" href="x">A <b>short</b> snippet</a></div>
      <div class="result"><a rel="nofollow" class="result__a" href="https://example.org/b">Second</a><a class="result__snippet">Other</a></div>
      <div class="result"><a class="result__a" href="javascript:alert(1)">Bad</a></div>`;
    expect(parseDuckDuckGo(html, 5)).toEqual([
      { title: 'First & best', url: 'https://example.com/a?x=1', snippet: 'A short snippet' },
      { title: 'Second', url: 'https://example.org/b', snippet: 'Other' },
    ]);
    expect(parseDuckDuckGo(html, 1)).toHaveLength(1);
    expect(htmlToText('<html><head><style>p{}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello &amp; <b>world</b></p><!-- x --></body></html>')).toBe('Title\nHello & world');
  });
});

// Events and bodies below are what llama-server b10507 answered on /v1/messages (captured from a running model).
describe('Anthropic shape of /v1/messages', () => {
  it('gives a complete message a msg_ id, toolu_ tool ids and both cache counters, and leaves the rest alone', () => {
    const message = {
      id: 'chatcmpl-8SJA4xpKEHHRpzzty1heZ7fA5rsqWV9a', type: 'message', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'ok' }, { type: 'tool_use', id: 'Ylj3BSzVgJgGN427PdQTxUwFncvGpu7X', name: 'get_weather', input: { city: 'Paris' } }],
      model: 'moonpie-dev', stop_reason: 'tool_use', stop_sequence: null, usage: { cache_read_input_tokens: 0, input_tokens: 277, output_tokens: 26 },
    };
    expect(shapeAnthropicMessage(message)).toBe(true);
    expect(message).toEqual({
      id: 'msg_8SJA4xpKEHHRpzzty1heZ7fA5rsqWV9a', type: 'message', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'hm', signature: '' }, { type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_Ylj3BSzVgJgGN427PdQTxUwFncvGpu7X', name: 'get_weather', input: { city: 'Paris' } }],
      model: 'moonpie-dev', stop_reason: 'tool_use', stop_sequence: null, usage: { cache_read_input_tokens: 0, input_tokens: 277, output_tokens: 26, cache_creation_input_tokens: 0 },
    });
    // Already in shape: nothing to do. Not a message (an error body): untouched.
    expect(shapeAnthropicMessage(message)).toBe(false);
    const error = { type: 'error', error: { type: 'api_error', message: 'x' } };
    expect(shapeAnthropicMessage(error)).toBe(false);
    expect(error).toEqual({ type: 'error', error: { type: 'api_error', message: 'x' } });
  });

  it('reshapes message_start and tool / thinking block starts in a stream and passes every other event through untouched', () => {
    const usage = emptyUsage();
    const inspector = new StreamInspector('messages', usage, modelRewriter('moonpie-dev', 'public'), false);
    const event = (name: string, data: unknown): Buffer => Buffer.from(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const start = inspector.process(event('message_start', { type: 'message_start', message: { id: 'chatcmpl-ENajzmzC', type: 'message', role: 'assistant', content: [], model: 'moonpie-dev', stop_reason: null, stop_sequence: null, usage: { cache_read_input_tokens: 10, input_tokens: 4, output_tokens: 0 } } }));
    expect(start.map(String)).toEqual([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ENajzmzC","type":"message","role":"assistant","content":[],"model":"public","stop_reason":null,"stop_sequence":null,"usage":{"cache_read_input_tokens":0,"input_tokens":14,"output_tokens":0,"cache_creation_input_tokens":0}}}\n\n',
    ]);
    expect(String(inspector.process(event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }))[0])).toContain('"content_block":{"type":"thinking","thinking":"","signature":""}');
    expect(String(inspector.process(event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'ZEbgKphoQPDOkRGI', name: 'get_weather' } }))[0])).toContain('"id":"toolu_ZEbgKphoQPDOkRGI"');
    for (const raw of [
      event('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"id":"chatcmpl-not-an-id"' } }),
      event('content_block_stop', { type: 'content_block_stop', index: 1 }),
      event('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 26 } }),
      event('message_stop', { type: 'message_stop' }),
    ]) {
      const out = inspector.process(raw);
      expect(out).toHaveLength(1);
      expect(out[0]).toBe(raw);
    }
    expect(usage).toMatchObject({ promptTokens: 4, cachedTokens: 10, outputTokens: 26, finishReason: 'tool_use' });
  });
});

describe('per-model thinking switch', () => {
  const inkling = { off: { reasoning_effort: 0.1 } };
  it('sends the model\'s own "off" values instead of enable_thinking', () => {
    const { body } = prepareBody('chat', { messages: [], chat_template_kwargs: { enable_thinking: false, other: 1 } }, 'u', inkling);
    expect(body.chat_template_kwargs).toEqual({ other: 1, reasoning_effort: 0.1 });
  });
  it('treats reasoning_effort "none" and Anthropic thinking disabled as off', () => {
    expect(prepareBody('chat', { messages: [], reasoning_effort: 'none' }, 'u', inkling).body).toMatchObject({ chat_template_kwargs: { reasoning_effort: 0.1 } });
    expect(prepareBody('chat', { messages: [], reasoning_effort: 'none' }, 'u', inkling).body.reasoning_effort).toBeUndefined();
    expect(prepareBody('messages', { messages: [], thinking: { type: 'disabled' } }, 'u', inkling).body.chat_template_kwargs).toEqual({ reasoning_effort: 0.1 });
  });
  it('uses "on" when given, and drops enable_thinking either way', () => {
    expect(prepareBody('chat', { messages: [], chat_template_kwargs: { enable_thinking: true } }, 'u', { off: { e: 0 }, on: { e: 0.9 } }).body.chat_template_kwargs).toEqual({ e: 0.9 });
    expect(prepareBody('chat', { messages: [], chat_template_kwargs: { enable_thinking: true } }, 'u', inkling).body.chat_template_kwargs).toEqual({});
  });
  it('leaves requests alone when the model has no switch or the request says nothing', () => {
    expect(prepareBody('chat', { messages: [], chat_template_kwargs: { enable_thinking: false } }, 'u').body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(prepareBody('chat', { messages: [] }, 'u', inkling).body.chat_template_kwargs).toBeUndefined();
    expect(prepareBody('embeddings', { input: 'x', chat_template_kwargs: { enable_thinking: false } }, 'u', inkling).body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
});

describe('the shared prompt cache stays private to each caller', () => {
  it('drops slot and cache controls from the request: the server decides', () => {
    const { body } = prepareBody('chat', { messages: [], id_slot: 1, slot_id: 2, cache_prompt: false }, 'u');
    expect(body).not.toHaveProperty('id_slot');
    expect(body).not.toHaveProperty('slot_id');
    expect(body).not.toHaveProperty('cache_prompt');
    expect(prepareBody('completions', { prompt: 'x', id_slot: 0, cache_prompt: true }, 'u').body).toEqual({ prompt: 'x', model: 'u' });
  });

  it('folds cache counts into the plain prompt counts of what the caller gets', () => {
    const chat = { usage: { prompt_tokens: 14, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 10 } }, timings: { cache_n: 10, prompt_n: 4, predicted_n: 8 } };
    expect(scrubCacheInfo(chat)).toBe(true);
    expect(chat).toEqual({ usage: { prompt_tokens: 14, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 0 } }, timings: { prompt_n: 14, predicted_n: 8 } });
    const anthropic = { type: 'message_start', message: { usage: { input_tokens: 4, cache_read_input_tokens: 8, cache_creation_input_tokens: 0, output_tokens: 0 } } };
    scrubCacheInfo(anthropic);
    expect(anthropic.message.usage).toEqual({ input_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 });
    const responses = { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 8 } } } };
    scrubCacheInfo(responses);
    expect(responses.response.usage.input_tokens_details.cached_tokens).toBe(0);
    expect(scrubCacheInfo({ choices: [], usage: { prompt_tokens: 3 } })).toBe(false);
  });

  it('streams: the server still measures the cache, the client does not see it', () => {
    const usage = emptyUsage();
    const inspector = new StreamInspector('chat', usage, (text) => text, false);
    const out = inspector.process(Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 4 } }, timings: { cache_n: 4, prompt_n: 6 } })}\n\n`));
    const sent = Buffer.concat([...out, ...inspector.flush()]).toString('utf8');
    expect(sent).not.toContain('cache_n');
    expect(sent).toContain('"cached_tokens":0');
    expect(sent).toContain('"prompt_n":10');
    expect(usage.cachedTokens).toBe(4);
  });
});

describe('llama-server flags extra_args cannot override', () => {
  it('drops --host, --port, --api-key (and their values) from extra_args; the server\'s own stay', () => {
    const model = ManagedLlmModelSchema.parse({
      id: 'm', type: 'llama-server', gguf: '/models/q.gguf', parallel: 1, ctx_per_slot: 4096,
      extra_args: ['--host', '0.0.0.0', '--port=9999', '--api-key', 'mine', '--api-key-file', '/tmp/k', '--path', '/', '--reasoning-format', 'deepseek'],
    });
    const args = buildLlamaCommand(model, { port: 7751, gpu: null, defaultBinary: 'llama-server' }).args;
    expect(args.filter((arg) => arg.startsWith('--host'))).toEqual(['--host']);
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
    expect(args.filter((arg) => arg.startsWith('--port'))).toEqual(['--port']);
    expect(args[args.indexOf('--port') + 1]).toBe('7751');
    for (const gone of ['0.0.0.0', '--port=9999', '--api-key', 'mine', '--api-key-file', '/tmp/k', '--path']) expect(args).not.toContain(gone);
    expect(args.slice(-2)).toEqual(['--reasoning-format', 'deepseek']);
    expect(reservedExtraArgs(model.extra_args)).toEqual(['--host', '--port', '--api-key', '--api-key-file', '--path']);
    expect(safeExtraArgs(['--temp', '0.5'])).toEqual(['--temp', '0.5']);
  });

  it('SEC-13: catches the underscore spellings llama.cpp accepts, and never puts a key in argv', () => {
    const extra = ['--api_key', 'mine', '--api_key=x', '--api_key_file', '/tmp/k', '--ssl_key_file', '/tmp/s', '--ssl_cert_file=/tmp/c', '--HOST_x', '--n_predict', '64', '-c', '1'];
    expect(safeExtraArgs(extra)).toEqual(['--HOST_x', '--n_predict', '64', '-c', '1']);
    expect(reservedExtraArgs(extra)).toEqual(['--api-key', '--api-key-file', '--ssl-key-file', '--ssl-cert-file']);
    const model = ManagedLlmModelSchema.parse({ id: 'm', type: 'llama-server', gguf: '/models/q.gguf', parallel: 1, ctx_per_slot: 4096, extra_args: extra });
    const command = buildLlamaCommand(model, { port: 7751, gpu: null, defaultBinary: 'llama-server' });
    expect(command.args.some((arg) => /api[-_]key|ssl[-_]key/i.test(arg))).toBe(false);
    expect(command.args).not.toContain('mine');
    expect(Object.keys(command.env)).not.toContain('LLAMA_API_KEY');
  });
});

describe('a stray leading </think> is kept when the reply has reasoning', () => {
  it('non-streamed', () => {
    const json = { choices: [{ index: 0, message: { role: 'assistant', reasoning_content: 'hmm', content: '</think>kept' } }] };
    expect(stripStrayThinkClose('chat', json)).toBe(false);
    expect(json.choices[0]!.message.content).toBe('</think>kept');
    const other = { choices: [{ index: 0, message: { role: 'assistant', content: '</think> x' } }] };
    expect(stripStrayThinkClose('messages', other)).toBe(false);
  });

  it('streamed', () => {
    const inspector = new StreamInspector('chat', emptyUsage(), (t) => t, false);
    const ev = (delta: Record<string, unknown>) => Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, delta }] })}\n\n`);
    const out = [ev({ reasoning_content: 'think' }), ev({ content: '</think>' }), ev({ content: 'kept' })].flatMap((e) => inspector.process(e));
    expect(out.map((b) => b.toString('utf8')).join('')).toContain('"content":"</think>"');
  });
});
