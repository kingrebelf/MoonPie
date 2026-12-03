/** UI-F06: what the find bar searches in an agent session and in a chat. */
import { describe, expect, it } from 'vitest';
import { findHits, EMPTY_FILTER } from '@moonpie/ui/transcript-find';
import { agentFindEntries } from '../../src/pages/agents/lib/find';
import type { Block } from '../../src/pages/agents/lib/reduce';

const tool = (id: string, name: string, args: Record<string, unknown>, output: string) => ({
  kind: 'tool', id, name, args, summary: `${name} ${String(args['path'] ?? args['command'] ?? '')}`, risk: null, status: 'ok', outcome: 'ok', output, live: '', durationMs: 5,
  diff: null, exitCode: null, images: 0, decision: null, question: null, subagent: null, ts: null,
});
const blocks = [
  { kind: 'user', id: 'u1', text: 'Fix the oven timer', images: 0, ts: null, steered: false },
  { kind: 'agent', id: 'b1', parts: [
    { kind: 'assistant', id: 'a1', thinking: 'look at timer.ts', text: 'Reading it.', done: true, interrupted: false, ts: null, thinkingMs: null, thinkingFrom: null },
    tool('t1', 'read_file', { path: 'src/oven/timer.ts' }, 'export const TICK = 1000;'),
    tool('t2', 'edit_file', { path: 'src/oven/timer.ts', old: '1000', new: '500' }, 'ok'),
  ] },
  { kind: 'notice', id: 'n1', tone: 'info', title: 'Compacted', text: 'The conversation was compacted.', ts: null },
  { kind: 'agent', id: 'b2', parts: [tool('t3', 'bash', { command: 'npm test' }, '12 passed')] },
] as unknown as Block[];

describe('agent session find', () => {
  const entries = agentFindEntries(blocks);
  it('makes one entry per block with its tools and files', () => {
    expect(entries.map((e) => [e.id, e.role])).toEqual([['u1', 'user'], ['b1', 'assistant'], ['n1', 'notice'], ['b2', 'assistant']]);
    expect(entries[1]).toMatchObject({ tools: ['read_file', 'edit_file'], files: ['src/oven/timer.ts'] });
  });
  it('finds words in answers, thinking, arguments and tool output', () => {
    expect(findHits(entries, { ...EMPTY_FILTER, query: 'TICK' })).toEqual(['b1']);
    expect(findHits(entries, { ...EMPTY_FILTER, query: '12 passed' })).toEqual(['b2']);
    expect(findHits(entries, { ...EMPTY_FILTER, query: 'compacted' })).toEqual(['n1']);
  });
  it('filters by tool and file', () => {
    expect(findHits(entries, { ...EMPTY_FILTER, tool: 'bash' })).toEqual(['b2']);
    expect(findHits(entries, { ...EMPTY_FILTER, file: 'src/oven/timer.ts' })).toEqual(['b1']);
  });
});
