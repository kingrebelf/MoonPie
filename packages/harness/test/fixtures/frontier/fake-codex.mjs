#!/usr/bin/env node
// A stand-in for `codex app-server`: thread/start, turn/start with one command approval and one picture.
import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let threadId = 'thread-1';
let turnSeq = 0;
let approvalId = 100;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return out({ id: msg.id, result: { userAgent: 'fake' } });
  if (msg.method === 'initialized') return;
  if (msg.method === 'thread/start') return out({ id: msg.id, result: { thread: { id: threadId }, model: 'gpt-test', policy: msg.params.approvalPolicy, sandbox: msg.params.sandbox, dev: msg.params.developerInstructions } });
  if (msg.method === 'thread/resume') { threadId = msg.params.threadId; return out({ id: msg.id, result: { thread: { id: threadId }, model: 'gpt-test' } }); }
  if (msg.method === 'turn/start') {
    const turnId = `turn-${++turnSeq}`;
    out({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    out({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    out({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'r1', delta: 'thinking', summaryIndex: 0 } });
    out({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-1', command: 'ls', cwd: '/tmp', status: 'inProgress' } } });
    out({ id: approvalId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'cmd-1', command: 'ls', cwd: '/tmp', reason: 'list files' } });
    return;
  }
  if (msg.id === approvalId && msg.result) {
    const accepted = msg.result.decision === 'accept' || msg.result.decision === 'acceptForSession';
    const turnId = `turn-${turnSeq}`;
    out({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'cmd-1', delta: 'a.txt\n' } });
    out({ method: 'item/completed', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-1', command: 'ls', status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'a.txt\n' : '', exitCode: accepted ? 0 : null } } });
    out({ method: 'item/started', params: { threadId, turnId, item: { type: 'imageGeneration', id: 'img-1', status: 'generating' } } });
    out({ method: 'item/completed', params: { threadId, turnId, item: { type: 'imageGeneration', id: 'img-1', status: 'completed', revisedPrompt: 'a cat', result: 'aGVsbG8=' } } });
    out({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm1', delta: `decision=${msg.result.decision}` } });
    out({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 50, outputTokens: 7, cachedInputTokens: 10, reasoningOutputTokens: 2, totalTokens: 59 }, last: {}, modelContextWindow: 400000 } } });
    out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } } });
  }
});
