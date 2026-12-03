// A scripted OpenAI-compatible model for the media end-to-end test. Asked to make "an image of a moon pie, cut it
// out, turn it into a 3D model and add a crunchy bite sound", it calls the media tools one after the other
// (generate_image → remove_background → image_to_3d → generate_sound), feeding each result's file path into the
// next call, then answers in one sentence. Argument names are read from the tool schemas the harness sends, so the
// script follows the tools as they are. Other requests (titles, summaries) get a short plain answer.
import { createServer } from 'node:http';

const STEPS = ['generate_image', 'remove_background', 'image_to_3d', 'generate_sound'];

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
  return '';
}

/** The first property of a tool's schema whose name matches. */
function prop(tool, re, fallback) {
  const props = Object.keys(tool?.function?.parameters?.properties ?? {});
  return props.find((p) => re.test(p)) ?? fallback;
}

/** The newest workspace media path in a tool result (`media/<kind>/<name>.<ext>`). */
function pathIn(text, ext) {
  const all = [...String(text).matchAll(/media\/[A-Za-z0-9_\-/]+\.([A-Za-z0-9]+)/g)].filter((m) => !ext || ext.test(m[1]));
  return all.length ? all[all.length - 1][0] : null;
}

/** What to do next for this conversation: a tool call, or the closing text. */
export function nextMove(messages, tools) {
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && /moon pie/i.test(textOf(messages[i].content))) {
      start = i;
      break;
    }
  }
  if (start < 0) return { text: 'Hello from the scripted media model.' };
  const after = messages.slice(start + 1);
  const results = after.filter((m) => m.role === 'tool');
  const step = results.length;
  const byName = Object.fromEntries((tools ?? []).map((t) => [t.function?.name, t]));
  if (step >= STEPS.length) return { text: 'Done: the moon pie picture, its cut-out, a 3D model and a crunchy bite sound are in media/.' };
  const name = STEPS[step];
  const tool = byName[name];
  if (!tool) return { text: `The ${name} tool is not available here.` };
  const last = textOf(results[results.length - 1]?.content ?? '');
  const firstImage = pathIn(textOf(results[0]?.content ?? ''), /png|jpe?g|webp/i);
  let args;
  if (name === 'generate_image') args = { [prop(tool, /^prompt$/, 'prompt')]: 'a moon pie on a plate, studio light, plain background' };
  else if (name === 'remove_background') args = { [prop(tool, /image|path|source|file/i, 'image')]: pathIn(last, /png|jpe?g|webp/i) ?? firstImage };
  else if (name === 'image_to_3d') args = { [prop(tool, /image|path|source|file/i, 'image')]: pathIn(last, /png|jpe?g|webp/i) ?? firstImage };
  else args = { [prop(tool, /^prompt$/, 'prompt')]: 'a crunchy bite of a moon pie', ...(tool.function?.parameters?.properties?.seconds ? { seconds: 2 } : {}) };
  return { call: { name, args } };
}

export async function startMediaLlm(port) {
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
      // A tool-support probe.
      if (!body.stream && body.tool_choice === 'required' && tools.length) {
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_probe', type: 'function', function: { name: tools[0].function.name, arguments: '{}' } }] } }] }));
      }
      const move = tools.length ? nextMove(messages, tools) : { text: 'Moon pie media' };
      if (!body.stream) {
        const message = move.call ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${state.requests}`, type: 'function', function: { name: move.call.name, arguments: JSON.stringify(move.call.args) } }] } : { role: 'assistant', content: move.text };
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, object: 'chat.completion', created, model: 'moonpie-dev', usage, choices: [{ index: 0, finish_reason: move.call ? 'tool_calls' : 'stop', message }] }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (delta, finish = null, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'moonpie-dev', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
      send({ role: 'assistant', content: null });
      if (move.call) {
        state.calls.push(move.call);
        const args = JSON.stringify(move.call.args);
        send({ tool_calls: [{ index: 0, id: `call_${state.requests}`, type: 'function', function: { name: move.call.name, arguments: '' } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: args } }] });
        send({}, 'tool_calls');
      } else {
        for (const piece of move.text.match(/.{1,24}/g) ?? ['']) send({ content: piece });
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
