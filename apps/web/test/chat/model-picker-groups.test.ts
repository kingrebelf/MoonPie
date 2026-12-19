/** The chat model picker puts the server's own models first, then each frontier CLI under its own heading. */
import { describe, expect, it } from 'vitest';
import type { LlmModelInfo } from '../../src/api/openai';
import { groupModels } from '../../src/pages/chat/ModelPicker';

const model = (id: string, frontier?: LlmModelInfo['frontier']): LlmModelInfo => ({
  id, object: 'model', created: 0, owned_by: 'x', aliases: [], label: id, context_length: 1000, capabilities: { chat: true, embeddings: false, vision: false },
  ...(frontier ? { frontier } : {}),
});

describe('model picker groups', () => {
  it('has no headings without CLIs', () => {
    expect(groupModels([model('qwen'), model('llama')]).map((g) => g.heading)).toEqual([null, null]);
  });

  it('groups each CLI under its own heading, plain entry first', () => {
    const rows = groupModels([
      model('claude-code:opus', { provider: 'claude', group: 'Claude Code', model: 'opus', model_label: 'Opus' }),
      model('qwen'),
      model('claude-code', { provider: 'claude', group: 'Claude Code', model: null }),
      model('codex', { provider: 'codex', group: 'Codex', model: null }),
    ]);
    expect(rows.map((r) => [r.heading, r.model.id])).toEqual([
      ['On this server', 'qwen'],
      ['Claude Code', 'claude-code'],
      [null, 'claude-code:opus'],
      ['Codex', 'codex'],
    ]);
  });
});
