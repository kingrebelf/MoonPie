#!/usr/bin/env node
// Tests the NInfer engine through a Moon-Pie test copy (PR kingrebelf/MoonPie#9): several chats at once, tool calls,
// long context. Node 22+, no dependencies.
//
//   MOONPIE_URL=http://127.0.0.1:7799 MOONPIE_KEY=$(cat ~/moonpie-ninfer-test/key) node scripts/ninfer-check.mjs [only...]
//
// Prints one JSON line per check and a summary; never prints the key.
const URL_BASE = process.env.MOONPIE_URL ?? 'http://127.0.0.1:7799';
const KEY = process.env.MOONPIE_KEY ?? '';
const MODEL = process.env.MOONPIE_MODEL ?? 'qwen4-ninfer';
const only = new Set(process.argv.slice(2));
const results = [];

// Moon-Pie answers 503 `model_loading` after `settings.queue.loading_answer_s` while the model loads (so a proxy does
// not cut the request off): send it again, as a client should.
async function call(path, body, options = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await callOnce(path, body, options);
    if (result.status !== 503 || attempt >= 20) return result;
    const loading = result.json?.error?.code === 'model_loading' || /model_loading/.test(result.text ?? '') || (result.events ?? []).some((event) => event?.error?.code === 'model_loading');
    if (!loading) return result;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

async function callOnce(path, body, { stream = false, timeoutMs = 1_800_000 } = {}) {
  const started = performance.now();
  const res = await fetch(`${URL_BASE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!stream) {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep text */ }
    return { status: res.status, json, text: text.slice(0, 2000), ms: performance.now() - started };
  }
  // SSE: collect data lines, note the time of the first content token.
  const events = [];
  let firstMs = null;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        if (data === '[DONE]') continue;
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta;
          if (firstMs === null && (delta?.content || delta?.tool_calls || delta?.reasoning_content || json.delta?.text || json.delta?.partial_json)) firstMs = performance.now() - started;
          events.push(json);
        } catch { /* ignore */ }
      }
    }
  }
  return { status: res.status, events, firstMs, ms: performance.now() - started };
}

function record(name, ok, detail) {
  const row = { check: name, ok, ...detail };
  results.push(row);
  console.log(JSON.stringify(row));
}

const chat = (content, extra = {}) => ({ model: MODEL, messages: [{ role: 'user', content }], chat_template_kwargs: { enable_thinking: false }, temperature: 0.7, top_p: 0.8, ...extra });
const rate = (r) => {
  const out = r.json?.usage?.completion_tokens ?? 0;
  return { completion_tokens: out, seconds: +(r.ms / 1000).toFixed(2), tok_s_wall: +(out / (r.ms / 1000)).toFixed(1) };
};

const WEATHER = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Current weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['c', 'f'] } }, required: ['city'] },
  },
};

const checks = {
  async models() {
    const r = await call('/v1/models');
    record('models', r.status === 200 && JSON.stringify(r.json).includes(MODEL), { status: r.status });
  },

  async load() {
    // The first request loads the model (minutes for 32 GB plus the n-gram table).
    const r = await call('/v1/chat/completions', chat('Say OK.', { max_tokens: 8 }));
    record('load_and_first_answer', r.status === 200, { status: r.status, seconds: +(r.ms / 1000).toFixed(1), answer: r.json?.choices?.[0]?.message?.content ?? r.text });
  },

  async single() {
    const r = await call('/v1/chat/completions', chat('Write a 400-word story about a lighthouse keeper who finds a robot.', { max_tokens: 600 }));
    record('single_chat_prose', r.status === 200, { status: r.status, ...rate(r) });
    const c = await call('/v1/chat/completions', chat('Write a Python function that parses an ISO 8601 date string without libraries, with tests.', { max_tokens: 800 }));
    record('single_chat_code', c.status === 200, { status: c.status, ...rate(c) });
  },

  async concurrent() {
    for (const n of [2, 4]) {
      const started = performance.now();
      const all = await Promise.all(Array.from({ length: n }, (_, i) => call('/v1/chat/completions', chat(`Story ${i}: write 300 words about a city under the sea, chapter ${i + 1}.`, { max_tokens: 500 }))));
      const wall = (performance.now() - started) / 1000;
      const tokens = all.reduce((sum, r) => sum + (r.json?.usage?.completion_tokens ?? 0), 0);
      record(`concurrent_${n}`, all.every((r) => r.status === 200), { statuses: all.map((r) => r.status), total_tokens: tokens, wall_s: +wall.toFixed(2), aggregate_tok_s: +(tokens / wall).toFixed(1), per_chat_tok_s: all.map((r) => rate(r).tok_s_wall) });
    }
  },

  async tools() {
    // OpenAI, non-streaming: the model must call the tool, then use its result.
    const first = await call('/v1/chat/completions', { ...chat('What is the weather in Oslo right now? Use the tool.'), tools: [WEATHER], max_tokens: 300 });
    const callMsg = first.json?.choices?.[0]?.message;
    const toolCall = callMsg?.tool_calls?.[0];
    let args = null;
    try { args = JSON.parse(toolCall?.function?.arguments ?? 'null'); } catch { /* bad JSON */ }
    record('tool_call_openai', first.status === 200 && toolCall?.function?.name === 'get_weather' && typeof args?.city === 'string', { status: first.status, finish: first.json?.choices?.[0]?.finish_reason, call: toolCall?.function ?? first.text });
    if (toolCall) {
      const second = await call('/v1/chat/completions', {
        model: MODEL, chat_template_kwargs: { enable_thinking: false }, tools: [WEATHER], max_tokens: 200,
        messages: [{ role: 'user', content: 'What is the weather in Oslo right now? Use the tool.' }, callMsg, { role: 'tool', tool_call_id: toolCall.id, content: '{"temp_c": -7, "sky": "snow"}' }],
      });
      const text = second.json?.choices?.[0]?.message?.content ?? '';
      record('tool_result_openai', second.status === 200 && /-?7/.test(text), { status: second.status, answer: text.slice(0, 200) });
    }
    // Two tools in parallel.
    const parallel = await call('/v1/chat/completions', { ...chat('Get the weather for both Oslo and Lima. Call the tool once per city, in parallel.'), tools: [WEATHER], parallel_tool_calls: true, max_tokens: 400 });
    const calls = parallel.json?.choices?.[0]?.message?.tool_calls ?? [];
    record('parallel_tool_calls', parallel.status === 200 && calls.length >= 2, { status: parallel.status, calls: calls.map((c) => c.function?.arguments) });
    // Streaming tool call.
    const s = await call('/v1/chat/completions', { ...chat('What is the weather in Tokyo? Use the tool.'), tools: [WEATHER], max_tokens: 300, stream: true }, { stream: true });
    let name = '';
    let argText = '';
    for (const e of s.events) for (const tc of e.choices?.[0]?.delta?.tool_calls ?? []) { name += tc.function?.name ?? ''; argText += tc.function?.arguments ?? ''; }
    let streamedArgs = null;
    try { streamedArgs = JSON.parse(argText); } catch { /* bad */ }
    record('tool_call_openai_stream', s.status === 200 && name === 'get_weather' && typeof streamedArgs?.city === 'string', { status: s.status, name, args: argText.slice(0, 200), first_token_ms: s.firstMs && Math.round(s.firstMs) });
    // Anthropic Messages.
    const a = await call('/v1/messages', {
      model: MODEL, max_tokens: 300, thinking: { type: 'disabled' },
      tools: [{ name: 'get_weather', description: 'Current weather for a city', input_schema: WEATHER.function.parameters }],
      messages: [{ role: 'user', content: 'What is the weather in Paris? Use the tool.' }],
    });
    const use = a.json?.content?.find?.((block) => block.type === 'tool_use');
    record('tool_use_anthropic', a.status === 200 && use?.name === 'get_weather' && typeof use?.input?.city === 'string', { status: a.status, stop: a.json?.stop_reason, tool_use: use ?? a.text });
    // Tool calls while 3 other chats generate (the agent case).
    const busy = Array.from({ length: 3 }, (_, i) => call('/v1/chat/completions', chat(`Write 250 words about mountain ${i}.`, { max_tokens: 400 })));
    const underLoad = await call('/v1/chat/completions', { ...chat('Weather in Cairo? Use the tool.'), tools: [WEATHER], max_tokens: 300 });
    await Promise.all(busy);
    record('tool_call_under_load', underLoad.status === 200 && underLoad.json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === 'get_weather', { status: underLoad.status, seconds: +(underLoad.ms / 1000).toFixed(2) });
  },

  async long() {
    // A needle in numbered filler lines; about 12 tokens per line.
    // Measure tokens per filler line with the model's own tokenizer first, so the sizes are real.
    let perLine = 16;
    const sample = Array.from({ length: 1000 }, (_, i) => `Line ${i}: the ${['red', 'blue', 'green', 'amber'][i % 4]} train left platform ${i % 17} at ${i % 24}:${String(i % 60).padStart(2, '0')}.`).join('\n');
    const counted = await call('/v1/messages/count_tokens', { model: MODEL, messages: [{ role: 'user', content: sample }] });
    if (counted.status === 200 && counted.json?.input_tokens) perLine = counted.json.input_tokens / 1000;
    record('count_tokens', counted.status === 200, { status: counted.status, tokens_per_line: +perLine.toFixed(2) });
    const prompt = (tokens, secret) => {
      const lines = Math.round(tokens / perLine);
      const out = [];
      for (let i = 0; i < lines; i += 1) {
        if (i === Math.floor(lines * 0.37)) out.push(`Note ${i}: the vault code is ${secret}.`);
        else out.push(`Line ${i}: the ${['red', 'blue', 'green', 'amber'][i % 4]} train left platform ${i % 17} at ${i % 24}:${String(i % 60).padStart(2, '0')}.`);
      }
      return `${out.join('\n')}\n\nWhat is the vault code? Answer with the code only.`;
    };
    for (const size of [32_000, 128_000, 240_000]) {
      // 240k leaves room for the answer under the 262,144 per-request limit.
      const secret = String(100000 + Math.floor(Math.random() * 899999));
      const body = chat(prompt(size, secret), { max_tokens: 20, temperature: 0 });
      const r = await call('/v1/chat/completions', body);
      const answer = r.json?.choices?.[0]?.message?.content ?? r.text;
      record(`long_${size / 1000}k`, r.status === 200 && answer.includes(secret), { status: r.status, prompt_tokens: r.json?.usage?.prompt_tokens, seconds: +(r.ms / 1000).toFixed(1), prefill_tok_s: r.json?.usage?.prompt_tokens ? Math.round(r.json.usage.prompt_tokens / (r.ms / 1000)) : null, answer: String(answer).slice(0, 80) });
      if (size === 128_000 && r.status === 200) {
        // Same conversation again with one more turn: the prefix should be reused (fast).
        const again = await call('/v1/chat/completions', { ...body, messages: [...body.messages, { role: 'assistant', content: answer }, { role: 'user', content: 'Repeat the code.' }] });
        record('long_128k_second_turn', again.status === 200, { status: again.status, seconds: +(again.ms / 1000).toFixed(2) });
      }
    }
  },

  async mixed() {
    // Two long chats and two short ones at the same time: the shared pool has to hold them all.
    const secretA = String(Math.floor(Math.random() * 1e6)).padStart(6, '7');
    const secretB = String(Math.floor(Math.random() * 1e6)).padStart(6, '3');
    const filler = (secret, tokens) => Array.from({ length: Math.round(tokens / 14) }, (_, i) => (i === 900 ? `Remember: the password is ${secret}.` : `Entry ${i}: shipment ${i % 97} arrived at dock ${i % 13}.`)).join('\n') + '\n\nWhat is the password? Answer with it only.';
    const started = performance.now();
    const all = await Promise.all([
      call('/v1/chat/completions', chat(filler(secretA, 100_000), { max_tokens: 20, temperature: 0 })),
      call('/v1/chat/completions', chat(filler(secretB, 100_000), { max_tokens: 20, temperature: 0 })),
      call('/v1/chat/completions', chat('Write 200 words about rain.', { max_tokens: 300 })),
      call('/v1/chat/completions', chat('List 10 prime numbers and explain one.', { max_tokens: 300 })),
    ]);
    const answers = all.map((r) => r.json?.choices?.[0]?.message?.content ?? r.text);
    record('mixed_2x100k_plus_2_short', all.every((r) => r.status === 200) && answers[0].includes(secretA) && answers[1].includes(secretB), { statuses: all.map((r) => r.status), wall_s: +((performance.now() - started) / 1000).toFixed(1), seconds_each: all.map((r) => +(r.ms / 1000).toFixed(1)), long_answers: answers.slice(0, 2).map((a) => String(a).slice(0, 40)) });
  },

  async thinking() {
    const r = await call('/v1/chat/completions', { model: MODEL, messages: [{ role: 'user', content: 'A bat and a ball cost 1.10 in total. The bat costs 1.00 more than the ball. How much is the ball?' }], max_tokens: 2000 });
    const msg = r.json?.choices?.[0]?.message ?? {};
    record('thinking_on', r.status === 200 && /0?\.05|5 cents/.test(msg.content ?? ''), { status: r.status, has_reasoning: Boolean(msg.reasoning_content), ...rate(r), answer: (msg.content ?? r.text).slice(0, 120) });
    const off = await call('/v1/chat/completions', { model: MODEL, messages: [{ role: 'user', content: 'Say hi.' }], reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false }, max_tokens: 30 });
    record('thinking_off_both_switches', off.status === 200, { status: off.status, text: off.status === 200 ? undefined : off.text });
  },
};

for (const [name, run] of Object.entries(checks)) {
  if (only.size && !only.has(name)) continue;
  try {
    await run();
  } catch (error) {
    record(name, false, { error: String(error?.message ?? error) });
  }
}
const failed = results.filter((row) => !row.ok);
console.log(JSON.stringify({ summary: `${results.length - failed.length}/${results.length} passed`, failed: failed.map((row) => row.check) }));
