// A scripted OpenAI-compatible model for the file-links end-to-end test (no GPU). Asked about "radon", it writes
// radon.html and run.sh with the write tool, then answers like the session that prompted the feature:
// "Done. Created `radon.html` ... To view it, open the file in a browser." Other requests get a short plain answer.
import { createServer } from 'node:http';

const WRITES = [
  { path: 'radon.html', content: '<!doctype html><title>Radon</title><h1>Radon levels</h1>\n' },
  { path: 'run.sh', content: 'echo should-never-run\n' },
];
export const FINAL = 'Done. Created `radon.html` with the chart, and run.sh to rebuild it. `missing.html` was not needed.\n\nTo view it, open the file in a browser.';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
  return '';
}

function nextMove(messages, tools) {
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && /radon/i.test(textOf(messages[i].content))) {
      start = i;
      break;
    }
  }
  if (start < 0) return { text: 'Hello from the scripted files model.' };
  const done = messages.slice(start + 1).filter((m) => m.role === 'tool').length;
  const write = tools.find((t) => t.function?.name === 'write');
  if (!write || done >= WRITES.length) return { text: FINAL };
  return { call: { name: 'write', args: WRITES[done] } };
}

export async function startFilesLlm(port) {
  const state = { requests: 0, calls: [] };
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/health') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
    if (req.method === 'GET' && path === '/v1/models') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{ id: 'moonpie-dev', object: 'model', owned_by: 'e2e' }] }));
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        /* empty */
      }
      state.requests++;
      const created = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-${state.requests}`;
      const usage = { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 };
      if (path !== '/v1/chat/completions') return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not found"}}');
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (!body.stream && body.tool_choice === 'required' && tools.length) {
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_probe', type: 'function', function: { name: tools[0].function.name, arguments: '{}' } }] } }] }));
      }
      const move = tools.length ? nextMove(messages, tools) : { text: 'Radon chart' };
      if (!body.stream) {
        const message = move.call ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${state.requests}`, type: 'function', function: { name: move.call.name, arguments: JSON.stringify(move.call.args) } }] } : { role: 'assistant', content: move.text };
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: move.call ? 'tool_calls' : 'stop', message }] }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'moonpie-dev', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ role: 'assistant', content: null });
      if (move.call) {
        state.calls.push(move.call);
        send({ tool_calls: [{ index: 0, id: `call_${state.requests}`, type: 'function', function: { name: move.call.name, arguments: '' } }] });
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
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
