#!/usr/bin/env node
// A stand-in for `claude --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`:
// answers initialize, streams text, asks to run one Bash command, reports the result.
import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const args = process.argv.slice(2);
const sessionId = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'claude-session-1';
const mode = args[args.indexOf('--permission-mode') + 1];
let pending = null;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [], append: msg.request.appendSystemPrompt ?? null } } });
    return;
  }
  if (msg.type === 'control_request' && msg.request.subtype === 'interrupt') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, usage: {} });
    return;
  }
  if (msg.type === 'user') {
    const text = typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.find((p) => p.type === 'text').text;
    out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-test', tools: ['Bash'] });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }, parent_tool_use_id: null });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `mode=${mode} ` } }, parent_tool_use_id: null });
    if (text.includes('hang')) return; // wait for an interrupt
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `mode=${mode} ` }, { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo hi' } }], usage: { input_tokens: 10, output_tokens: 3 } }, parent_tool_use_id: null });
    pending = 'perm-1';
    out({ type: 'control_request', request_id: pending, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' }, tool_use_id: 'tool-1', permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo:*' }], behavior: 'allow', destination: 'session' }] } });
    return;
  }
  if (msg.type === 'control_response' && msg.response.request_id === pending) {
    const allowed = msg.response.response.behavior === 'allow';
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: allowed ? 'hi' : 'denied: ' + msg.response.response.message, is_error: !allowed } ] }, parent_tool_use_id: null });
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: allowed ? 'done' : 'skipped' } }, parent_tool_use_id: null });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: allowed ? 'done' : 'skipped' }], usage: { input_tokens: 20, output_tokens: 5 } }, parent_tool_use_id: null });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: sessionId, total_cost_usd: 0.01, usage: { input_tokens: 20, output_tokens: 8, cache_read_input_tokens: 5 }, modelUsage: { 'claude-test': { contextWindow: 1000000 } } });
    pending = null;
  }
});
