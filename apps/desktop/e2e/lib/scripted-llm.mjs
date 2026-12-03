// A scripted OpenAI-compatible model for the main end-to-end run and the screenshots (no GPU, no real model). It
// understands the exact instructions the specs send and answers them with one tool call, then a short reply:
//   "Use the write tool to create a file named X with the content: Y"   -> write {path, content}
//   "Use the edit tool on X: replace the text "a" with "b"."           -> edit {path, old_string, new_string}
//   "Run this exact command with the bash tool: CMD"                     -> bash {command}
//   "Call the tool T with the argument text set to "V""                 -> T {text}
//   "Remember this word for later: W" / "Which word did I ask ..."       -> OK / W
// Anything else gets a short plain answer. Start it with MOONPIE_E2E_UPSTREAM=scripted (see global-setup.ts).
import { createServer } from 'node:http';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
  return '';
}

const RULES = [
  { re: /Use the write tool to create a file named (\S+) with the content: (.+)/, call: (m) => ({ name: 'write', args: { path: m[1], content: `${m[2].trim()}\n` } }), done: (m) => `Created ${m[1]}.` },
  { re: /Use the edit tool on (\S+?): replace the text "([^"]+)" with "([^"]+)"/, call: (m) => ({ name: 'edit', args: { path: m[1], old_string: m[2], new_string: m[3] } }), done: (m) => `Edited ${m[1]}: "${m[2]}" is now "${m[3]}".` },
  { re: /Run this exact command with the bash tool: (.+)/, call: (m) => ({ name: 'bash', args: { command: m[1].trim() } }), done: (_m, out) => (out ? `The command printed:\n\n\`\`\`\n${out}\n\`\`\`` : 'The command finished.') },
  { re: /Call the tool (\S+) with the argument text set to "([^"]+)"/, call: (m) => ({ name: m[1], args: { text: m[2] } }), done: (_m, out) => `The tool returned: ${out || '(nothing)'}` },
];

function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i;
  return -1;
}

/** What the model does next: { call } or { text }. */
export function nextMove(messages, tools) {
  const at = lastUser(messages);
  const prompt = at >= 0 ? textOf(messages[at].content) : '';
  const results = messages.slice(at + 1).filter((m) => m.role === 'tool');
  for (const rule of RULES) {
    const m = prompt.match(rule.re);
    if (!m) continue;
    const call = rule.call(m);
    if (results.length === 0 && tools.some((t) => t.function?.name === call.name)) return { call };
    const out = results.length ? textOf(results[results.length - 1].content).trim() : '';
    if (/denied|declined|refused|not allowed|rejected/i.test(out)) return { text: 'OK. I left it alone.' };
    return { text: rule.done(m, out.split('\n').slice(0, 6).join('\n').slice(0, 400)) };
  }
  if (/Which word did I ask you to remember/i.test(prompt)) {
    const all = messages.map((x) => (x.role === 'user' ? textOf(x.content) : '')).join('\n');
    const w = all.match(/Remember this word for later: (\w+)/);
    return { text: w ? w[1] : 'I do not know.' };
  }
  const single = prompt.match(/Reply with the single word:? (\w+)/i);
  if (single) return { text: single[1] };
  if (/Remember this word/i.test(prompt)) return { text: 'OK' };
  return { text: 'OK.' };
}

/** A short title for requests without tools (session titles and the like). */
function titleFor(messages) {
  const all = messages.map((m) => textOf(m.content)).join('\n');
  const file = all.match(/file named (\S+)/);
  if (file) return `Create ${file[1]}`;
  const cmd = all.match(/with the bash tool: ([^\n]+)/);
  if (cmd) return `Run ${cmd[1].trim().slice(0, 40)}`;
  if (/Call the tool/.test(all)) return 'Call an MCP tool';
  if (/remember/i.test(all)) return 'A word to remember';
  return 'Quick chat';
}

export async function startScriptedLlm(port = 0) {
  const state = { requests: 0 };
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const json = (code, body) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'GET' && path === '/health') return json(200, { status: 'ok' });
    if (req.method === 'GET' && path === '/v1/models') return json(200, { object: 'list', data: [{ id: 'moonpie-dev', object: 'model', owned_by: 'e2e' }] });
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        /* empty */
      }
      if (path !== '/v1/chat/completions') return json(404, { error: { message: 'not found' } });
      state.requests++;
      const created = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${state.requests}`;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const promptTokens = Math.ceil(JSON.stringify(messages).length / 4);
      const usage = { prompt_tokens: promptTokens, completion_tokens: 24, total_tokens: promptTokens + 24 };
      if (!body.stream && body.tool_choice === 'required' && tools.length) {
        return json(200, { id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_probe', type: 'function', function: { name: tools[0].function.name, arguments: '{}' } }] } }] });
      }
      const move = tools.length ? nextMove(messages, tools) : { text: titleFor(messages) };
      const callId = `call_${state.requests}`;
      if (!body.stream) {
        const message = move.call ? { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: move.call.name, arguments: JSON.stringify(move.call.args) } }] } : { role: 'assistant', content: move.text };
        return json(200, { id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: move.call ? 'tool_calls' : 'stop', message }] });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'moonpie-dev', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ role: 'assistant', content: null });
      if (move.call) {
        send({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: move.call.name, arguments: '' } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(move.call.args) } }] });
        send({}, 'tool_calls');
      } else {
        for (const piece of move.text.match(/[\s\S]{1,24}/g) ?? ['']) send({ content: piece });
        send({}, 'stop');
      }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'moonpie-dev', choices: [], usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const { port: bound } = server.address();
  return { url: `http://127.0.0.1:${bound}`, state, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
