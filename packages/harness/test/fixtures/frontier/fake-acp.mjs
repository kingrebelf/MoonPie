#!/usr/bin/env node
// A stand-in for an ACP agent (`agy acp`): initialize, session/new, session/prompt with a permission request.
import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let promptId = null;
let sessionId = 'acp-session-1';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return out({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: {} } } });
  if (msg.method === 'session/new') return out({ id: msg.id, result: { sessionId, configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [] }], mcp: msg.params.mcpServers } });
  if (msg.method === 'session/load') { sessionId = msg.params.sessionId; out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' } } } }); return out({ id: msg.id, result: {} }); }
  if (msg.method === 'session/set_config_option') return out({ id: msg.id, result: { configOptions: [] } });
  if (msg.method === 'session/cancel') { if (promptId !== null) out({ id: promptId, result: { stopReason: 'cancelled' } }); promptId = null; return; }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    const text = msg.params.prompt[0].text;
    out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' } } } });
    out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Write notes.md', kind: 'edit', status: 'pending', rawInput: { path: 'notes.md' } } } });
    if (text.includes('hang')) return;
    out({ id: 900, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-1', title: 'Write notes.md', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
    return;
  }
  if (msg.id === 900) {
    const picked = msg.result.outcome.optionId ?? 'cancelled';
    out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: picked === 'no' ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text: `picked ${picked}` } }] } } });
    out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `option=${picked}` } } } });
    out({ id: promptId, result: { stopReason: 'end_turn' } });
    promptId = null;
  }
});
