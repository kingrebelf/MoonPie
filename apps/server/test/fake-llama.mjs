#!/usr/bin/env node
/**
 * A fake llama-server for tests. It mimics the wire formats of the real one (build b10507) closely enough for the
 * gateway: chat / completions / messages / responses, streaming and not, with `usage` and `timings`; a fixed number
 * of slots (extra requests wait, as llama-server defers them); a per-token delay; and counters the tests assert on.
 *
 * Use in-process (`startFakeLlama`) or as a child process with llama-server's own flags
 * (`node fake-llama.mjs --port 7760 -np 2 --alias name`), which is how the replica manager is tested.
 */
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

function sse(res, data, event) {
  const text = `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
  res.write(text);
  return text;
}

/** Build a value that satisfies a (simple) JSON schema, so json_schema requests get a valid answer. */
function fromSchema(schema) {
  if (!schema || typeof schema !== 'object') return null;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (schema.type === 'object') {
    const out = {};
    const keys = schema.required ?? Object.keys(schema.properties ?? {});
    for (const key of keys) out[key] = fromSchema(schema.properties?.[key]);
    if (schema.additionalProperties === false && schema.properties) {
      // Probability maps: spread evenly so they sum to 1.
      const numeric = keys.filter((key) => schema.properties[key]?.type === 'number');
      if (numeric.length === keys.length && keys.length > 0) for (const key of keys) out[key] = Number((1 / keys.length).toFixed(6));
    }
    return out;
  }
  if (schema.type === 'number' || schema.type === 'integer') return 0.75;
  if (schema.type === 'string') return 'text';
  if (schema.type === 'boolean') return true;
  if (schema.type === 'array') return [];
  return null;
}

export async function startFakeLlama(options = {}) {
  const config = {
    port: options.port ?? 0,
    slots: options.slots ?? 2,
    delayMs: options.delayMs ?? 5,
    model: options.model ?? 'fake-model',
    tokens: options.tokens ?? 4,
    embeddings: options.embeddings ?? false,
    startupDelayMs: options.startupDelayMs ?? 0,
    /** Like llama-server's `--api-key` / `LLAMA_API_KEY`: every endpoint but /health and the model list needs it. */
    apiKey: options.apiKey ?? null,
    /** Like ninfer-serve (`--config` mode below): only /health is open, and there is no /props, /slots or /tokenize. */
    ninfer: options.ninfer ?? false,
  };
  const state = {
    active: 0,
    maxActive: 0,
    /** Generations the client abandoned before they finished. */
    aborted: 0,
    completed: 0,
    /** Every request body received, in order: `{ path, body, headers }`. */
    requests: [],
    /** The Authorization header of every request (any path), in order. */
    seenAuthorization: [],
    /** Exact bytes of every streamed response, in order. */
    streams: [],
    waiting: [],
    /** Order in which generations started, by the `user` field of the request. */
    startOrder: [],
    /** Texts the next generations answer with (one each, in order) instead of tokens. */
    scripted: [],
    config,
  };
  const startedAt = Date.now();

  function acquire() {
    if (state.active < config.slots) {
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      return Promise.resolve();
    }
    return new Promise((resolve) => state.waiting.push(resolve));
  }
  function release() {
    const next = state.waiting.shift();
    if (next) next();
    else state.active -= 1;
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const timings = (n) => ({ cache_n: 4, prompt_n: 6, prompt_ms: 12.5, prompt_per_token_ms: 2.0833, prompt_per_second: 480.0, predicted_n: n, predicted_ms: n * 10.0, predicted_per_token_ms: 10.0, predicted_per_second: 100.0 });
  const usage = (n) => ({ completion_tokens: n, prompt_tokens: 10, total_tokens: 10 + n, prompt_tokens_details: { cached_tokens: 4 } });

  async function generate(req, res, path, body) {
    await acquire();
    let gone = false;
    const onClose = () => {
      if (!res.writableFinished) gone = true;
    };
    res.on('close', onClose);
    state.startOrder.push(body.user ?? null);
    const stream = body.stream === true;
    const requested = body.max_tokens ?? body.max_output_tokens ?? config.tokens;
    let n = Math.max(1, Math.min(Number(requested) || config.tokens, 10000));
    const perToken = typeof body.fake_delay_ms === 'number' ? body.fake_delay_ms : config.delayMs;
    const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
    const created = Math.floor(Date.now() / 1000);
    let pieces = Array.from({ length: n }, (_, index) => (index === 0 ? 'tok0' : ` tok${index}`));
    const schema = body.response_format?.json_schema?.schema;
    // A scripted or schema-built answer is one piece; report it as four tokens whatever the limit was.
    if (state.scripted.length > 0 || schema) n = 4;
    // (An array is a scripted answer streamed piece by piece.)
    if (state.scripted.length > 0) pieces = [state.scripted.shift()].flat();
    else if (schema) pieces = [JSON.stringify(fromSchema(schema))];
    // ECHO_LORA in the messages: answer with the LoRA scales the request carried (the gateway sets them).
    if (Array.isArray(body.messages) && JSON.stringify(body.messages).includes('ECHO_LORA')) {
      pieces = [JSON.stringify({ lora: body.lora ?? null, extra_params: body.extra_params ?? null })];
      n = 4;
    }
    // ECHO_BODY anywhere in the conversation: answer with the media-bearing parts of the body it got (SEC-01 tests).
    if (JSON.stringify(body.messages ?? body.input ?? '').includes('ECHO_BODY')) {
      pieces = [JSON.stringify({ messages: body.messages ?? null, input: body.input ?? null })];
      n = 4;
    }
    const text = pieces.join('');
    let sent = '';
    const emit = (data, event) => {
      sent += sse(res, data, event);
    };
    try {
      const lastMessage = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : null;
      const marker = typeof lastMessage?.content === 'string' ? lastMessage.content : typeof body.input === 'string' ? body.input : '';
      if (marker.includes('FAIL500')) {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 500, message: 'fake failure', type: 'server_error' } }));
        return;
      }
      // A tool-call probe (tool_choice "required"): answer with a call of the first tool, as a tool-capable template would.
      // With FAKE_NO_TOOLS=1 the fake behaves like a model whose chat template has no tools: it answers in text.
      if (path === '/v1/chat/completions' && !stream && body.tool_choice === 'required' && Array.isArray(body.tools) && body.tools.length > 0 && process.env.FAKE_NO_TOOLS !== '1') {
        const name = body.tools[0]?.function?.name ?? 'tool';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          choices: [{ finish_reason: 'tool_calls', index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_fake', type: 'function', function: { name, arguments: '{"city":"Paris"}' } }] } }],
          created, model: config.model, object: 'chat.completion', usage: usage(4), id, timings: timings(4),
        }));
        return;
      }
      if (stream) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

      if (path === '/v1/chat/completions') {
        const chunk = (delta, finish = null, extra = {}) => ({ choices: [{ finish_reason: finish, index: 0, delta }], created, id, model: config.model, system_fingerprint: 'fake', object: 'chat.completion.chunk', ...extra });
        if (stream) emit(chunk({ role: 'assistant', content: null }));
        for (const piece of pieces) {
          await sleep(perToken);
          if (gone) return;
          if (stream) emit(chunk({ content: piece }));
        }
        if (marker.includes('DIE_MIDSTREAM')) {
          req.socket.destroy();
          return;
        }
        if (stream) {
          if (body.stream_options?.include_usage) {
            emit(chunk({}, 'length'));
            emit({ choices: [], created, id, model: config.model, system_fingerprint: 'fake', object: 'chat.completion.chunk', usage: usage(n), timings: timings(n) });
          } else emit(chunk({}, 'length', { timings: timings(n) }));
          emit('[DONE]');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ choices: [{ finish_reason: 'length', index: 0, message: { role: 'assistant', content: text } }], created, model: config.model, system_fingerprint: 'fake', object: 'chat.completion', usage: usage(n), id, timings: timings(n) }),
          );
        }
      } else if (path === '/v1/completions') {
        for (const piece of pieces) {
          await sleep(perToken);
          if (gone) return;
          if (stream) emit({ choices: [{ text: piece, index: 0, logprobs: null, finish_reason: null }], created, model: config.model, object: 'text_completion', id });
        }
        if (stream) {
          const last = { choices: [{ text: '', index: 0, logprobs: null, finish_reason: 'length' }], created, model: config.model, object: 'text_completion', id, timings: timings(n) };
          if (body.stream_options?.include_usage) last.usage = usage(n);
          emit(last);
          emit('[DONE]');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ choices: [{ text, index: 0, logprobs: null, finish_reason: 'length' }], created, model: config.model, object: 'text_completion', usage: usage(n), id, timings: timings(n) }),
          );
        }
      } else if (path === '/v1/messages') {
        if (stream) {
          emit({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], model: config.model, stop_reason: null, stop_sequence: null, usage: { cache_read_input_tokens: 4, input_tokens: 6, output_tokens: 0 } } }, 'message_start');
          emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start');
        }
        for (const piece of pieces) {
          await sleep(perToken);
          if (gone) return;
          if (stream) emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } }, 'content_block_delta');
        }
        if (stream) {
          emit({ type: 'content_block_stop', index: 0 }, 'content_block_stop');
          emit({ type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: n } }, 'message_delta');
          emit({ type: 'message_stop' }, 'message_stop');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ id, type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: config.model, stop_reason: 'max_tokens', stop_sequence: null, usage: { cache_read_input_tokens: 4, input_tokens: 6, output_tokens: n } }),
          );
        }
      } else {
        const responseId = `resp_${id.slice(9)}`;
        const output = [{ content: [{ type: 'output_text', annotations: [], logprobs: [], text }], id: `msg_${id.slice(9)}`, role: 'assistant', status: 'completed', type: 'message' }];
        const responseUsage = { input_tokens: 10, output_tokens: n, total_tokens: 10 + n, input_tokens_details: { cached_tokens: 4 } };
        if (stream) {
          emit({ type: 'response.created', response: { id: responseId, object: 'response', status: 'in_progress' } }, 'response.created');
          emit({ type: 'response.in_progress', response: { id: responseId, object: 'response', status: 'in_progress' } }, 'response.in_progress');
        }
        for (const piece of pieces) {
          await sleep(perToken);
          if (gone) return;
          if (stream) emit({ type: 'response.output_text.delta', delta: piece, item_id: output[0].id }, 'response.output_text.delta');
        }
        if (stream) {
          emit({ type: 'response.completed', response: { id: responseId, object: 'response', created_at: created, status: 'completed', model: config.model, output, usage: responseUsage }, timings: timings(n) }, 'response.completed');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({ completed_at: created, created_at: created, id: responseId, model: config.model, object: 'response', output, status: 'completed', usage: responseUsage }),
          );
        }
      }
      if (stream) res.end();
      state.completed += 1;
    } finally {
      res.off('close', onClose);
      if (gone) state.aborted += 1;
      if (stream) state.streams.push(Buffer.from(sent));
      release();
    }
  }

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    state.seenAuthorization.push({ path, authorization: req.headers.authorization ?? null });
    const open = config.ninfer ? ['/health'] : ['/health', '/v1/health', '/models', '/v1/models'];
    if (config.apiKey && !open.includes(path) && req.headers.authorization !== `Bearer ${config.apiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 401, message: 'Invalid API Key', type: 'authentication_error' } }));
      return;
    }
    if (config.ninfer && ['/props', '/slots', '/tokenize'].includes(path)) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'not found', type: 'not_found_error' } }));
      return;
    }
    if (req.method === 'GET' && path === '/props') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ total_slots: config.slots, model_alias: config.model }));
      return;
    }
    // A replica started with a key (as the replica manager starts them) also serves the monitor's /metrics and /slots.
    if (config.apiKey && req.method === 'GET' && (path === '/metrics' || path === '/slots')) {
      if (path === '/slots') res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Array.from({ length: config.slots }, (_, id) => ({ id, is_processing: false }))));
      else res.writeHead(200, { 'Content-Type': 'text/plain' }).end('llamacpp:prompt_tokens_total 0\nllamacpp:tokens_predicted_total 0\n');
      return;
    }
    if (req.method === 'GET' && path === '/health') {
      const loading = Date.now() - startedAt < config.startupDelayMs;
      res.writeHead(loading ? 503 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(loading ? { error: { message: 'Loading model', type: 'unavailable_error', code: 503 } } : { status: 'ok' }));
      return;
    }
    if (req.method === 'GET' && path === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{ id: config.model, object: 'model', owned_by: 'llamacpp' }] }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 400, message: 'invalid JSON', type: 'invalid_request_error' } }));
        return;
      }
      state.requests.push({ path, body, headers: req.headers });
      if (path === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ input_tokens: 12 }));
      } else if (path === '/tokenize') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tokens: String(body.content ?? '').split(/\s+/).filter(Boolean).map((_, index) => index) }));
      } else if (path === '/v1/embeddings') {
        if (!config.embeddings) {
          res.writeHead(501, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 501, message: 'This server does not support embeddings. Start it with `--embeddings`', type: 'not_supported_error' } }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ object: 'list', model: config.model, data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }], usage: { prompt_tokens: 3, total_tokens: 3 } }));
        }
      } else if (['/v1/chat/completions', '/v1/completions', '/v1/messages', '/v1/responses'].includes(path)) {
        if (path === '/v1/chat/completions' && !Array.isArray(body.messages)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 400, message: "Expected 'messages' to be an array", type: 'invalid_request_error' } }));
          return;
        }
        generate(req, res, path, body).catch(() => res.destroy());
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 404, message: 'File Not Found', type: 'not_found_error' } }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// Child-process mode: accept llama-server's flags and ignore the ones that do not matter to a fake.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = (...names) => {
    const index = args.findIndex((arg) => names.includes(arg));
    return index >= 0 ? args[index + 1] : undefined;
  };
  // ninfer-serve mode: everything comes from the TOML file Moon-Pie writes (a flat reader is enough for it).
  const configFile = flag('--config');
  if (configFile) {
    const { readFileSync } = await import('node:fs');
    const toml = {};
    let section = '';
    for (const line of readFileSync(configFile, 'utf8').split('\n')) {
      const header = /^\[(.+)\]$/.exec(line.trim());
      if (header) section = header[1];
      const pair = /^([a-z_]+) = (.+)$/.exec(line.trim());
      if (pair) toml[`${section}.${pair[1]}`] = JSON.parse(pair[2]);
    }
    if (toml['model.path'] === '/nonexistent.ninfer') {
      console.error('error: failed to open artifact');
      process.exit(1);
    }
    const fake = await startFakeLlama({ port: toml['server.port'], slots: toml['engine.max_concurrency'], model: toml['server.model_id'], apiKey: toml['server.api_key'] || null, ninfer: true });
    console.log(`fake ninfer-serve listening on ${fake.url} args=${JSON.stringify(args)} max_context=${toml['engine.max_context']} kv=${toml['engine.kv_dtype']} spec=${toml['speculative.backend'] ?? 'none'} CUDA_VISIBLE_DEVICES=${JSON.stringify(process.env.CUDA_VISIBLE_DEVICES)} env_keys=${Object.keys(process.env).sort().join(',')}`);
    process.on('SIGTERM', () => fake.close().then(() => process.exit(0)));
  } else {
  if (flag('-m') === '/nonexistent.gguf') {
    console.error('error: failed to load model');
    process.exit(1);
  }
  const fake = await startFakeLlama({
    port: Number(flag('--port') ?? 0),
    slots: Number(flag('-np', '--parallel') ?? 1),
    model: flag('--alias', '-a') ?? 'fake-model',
    startupDelayMs: Number(process.env.FAKE_STARTUP_DELAY_MS ?? 0),
    apiKey: process.env.LLAMA_API_KEY || null,
  });
  console.log(`fake llama-server listening on ${fake.url} args=${JSON.stringify(args)} CUDA_VISIBLE_DEVICES=${JSON.stringify(process.env.CUDA_VISIBLE_DEVICES)} env_keys=${Object.keys(process.env).sort().join(',')}`);
  process.on('SIGTERM', () => fake.close().then(() => process.exit(0)));
  }
}
